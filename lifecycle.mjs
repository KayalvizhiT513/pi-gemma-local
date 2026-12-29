// Exercise Pi's real turn boundary with a deterministic in-process transport.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, statSync} from "node:fs";
import {tmpdir,homedir} from "node:os";
import {fileURLToPath} from "node:url";
const home=mkdtempSync(tmpdir()+"/gemma-lifecycle-");
const agent=home+"/.pi/agent";
mkdirSync(agent,{recursive:true});
symlinkSync(homedir()+"/.pi/agent/install",agent+"/install");
const {providers:{lmstudio}}=JSON.parse(readFileSync(homedir()+"/.pi/agent/models.json","utf8"));
writeFileSync(agent+"/models.json", JSON.stringify({providers:{lmstudio:{
  models:lmstudio.models, api:"openai-completions", apiKey:"test", baseUrl:"http://127.0.0.1:1/v1"
}}}));
const invalid='<|tool_call>call:ls{path:"bad\\q"}<tool_call|>';
const path=fileURLToPath(new URL("gemma-tool-normalizer.ts",import.meta.url));
writeFileSync(home+"/fixture.ts",`
import register from ${JSON.stringify(path)};
export default function(pi){
  register({
    on:pi.on.bind(pi),
    registerProvider(name,config){
      const stream=config.streamSimple;
      config.streamSimple=(model,context,options)=>stream(model,context,{...options,fetch:async()=>{
        const data=[{content:${JSON.stringify(invalid)}},{}].map((delta,i)=>
          "data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:i?"stop":null}]})+"\\n\\n").join("");
        return new Response(data+"data: [DONE]\\n\\n",{headers:{"content-type":"text/event-stream"}});
      }});
      pi.registerProvider(name,config);
    }
  });
}`);
const output=execFileSync("pi",["--no-session","-e",home+"/fixture.ts","--provider","gemma-local",
  "--model","google/gemma-4-12b-qat","--mode","json","--tools","ls","-p","List files."],
  {cwd:home,timeout:15000,encoding:"utf8",env:{...process.env,HOME:home,PI_CODING_AGENT_DIR:agent,PI_GEMMA_DEBUG:"1"}});
const events=output.trim().split("\n").map(line=>JSON.parse(line));
assert.equal(events.filter(e=>e.type==="tool_execution_start").length,0);
assert.equal(events.filter(e=>e.type==="message_end" && e.message.role==="assistant").length,2);
assert.equal(events.at(-1).type,"agent_settled");
const log=agent+"/gemma-errors.jsonl";
assert.equal(statSync(log).mode & 0o777,0o600);
const records=readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
assert.equal(records.length,2);
for(const entry of records){
  assert.equal(entry.raw,invalid);
  assert.equal(entry.offset,25);
  assert.match(entry.reason,/Invalid JSON string/);
  assert.equal(entry.expectedSchema.properties.path.type,"string");
}
console.log("Pi settled after one retry, no tool execution, private debug log verified");
