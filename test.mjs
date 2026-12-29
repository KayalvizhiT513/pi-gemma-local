import assert from "node:assert/strict";
import register, {parseCalls} from "./gemma-tool-normalizer.ts";
import {readFileSync} from "node:fs";
const tools = [{name:"bash",description:"test",parameters:{type:"object",required:["command"],properties:{command:{type:"string"}, extra:{type:"array"}}}}];
const raw = '<|tool_call>call:bash{command:<|"|>pwd<|"|>}<tool_call|>';
for(const bad of [raw.slice(0,-1),raw.replace("bash","foo"),raw.replace("command","other"),raw.replace('<|"|>pwd<|"|>',"42"),raw.replace("command:", "x:1,command:")])
  assert.throws(()=>parseCalls(bad,tools));
assert.deepEqual(parseCalls(raw.replace("}"," ,extra:[{a:true},null,-1.2]}"),tools)[0].arguments.extra,[{a:true},null,-1.2]);
let config;
const hooks = {};
register({on(name,fn){hooks[name]=fn},registerProvider(name,c){config=c}});
const model = {...config.models[0],api:config.api,provider:"gemma-local",baseUrl:"http://localhost:1234/v1",compat:config.compat};
const context = {messages:[{role:"system",content:[],toolsAdded:tools,timestamp:1},{role:"user",content:[{type:"text",text:"test"}],timestamp:2}]};
async function run(text,native=false) {
  const deltas = [{reasoning_content:"thinking"}, ...Array.from(text,content=>({content}))];
  if(native) deltas.push({tool_calls:[{index:0,id:"native",type:"function",function:{name:"bash",arguments:'{"command":"pwd"}'}}]});
  const data = [...deltas,{}].map((delta,i)=>"data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:i===deltas.length?(native?"tool_calls":"stop"):null}]})+"\n\n").join("")+"data: [DONE]\n\n";
  const stream=config.streamSimple(model,context,{apiKey:"test",fetch:async()=>new Response(data,{headers:{"content-type":"text/event-stream"}})});
  const events=await Array.fromAsync(stream);
  const msg=await stream.result();
  assert.notEqual(msg.stopReason,"error",msg.errorMessage);
  assert.equal(msg.content[0].thinking,"thinking");
  assert.equal(events.filter(e=>e.type==="toolcall_end").length,msg.content.filter(c=>c.type==="toolCall").length);
  assert.equal(events.filter(e=>e.type==="text_delta").map(e=>e.delta).join(""),msg.content.filter(c=>c.type==="text").map(c=>c.text).join(""));
  assert.deepEqual(events.filter(e=>e.type==="text_end" || e.type==="toolcall_end").map(e=>[e.contentIndex,e.content ?? e.toolCall.name]),msg.content.flatMap((c,i)=>c.type==="thinking"?[]:[[i,c.text ?? c.name]]));
  return msg;
}
assert.equal((await run(raw)).content[1].arguments.command,"pwd");
assert.equal((await run(raw+raw)).content.length,3);
for(const text of ["hi","Example: "+raw,"```\n"+raw+"\n```",raw+" is an example"]) assert.equal((await run(text)).content[1].text,text);
for(const text of ["",raw]) assert.deepEqual((await run(text,true)).content.map(c=>c.id),[undefined,"native"]);
console.log("Passed");
const intro = "I will start by listing the files in the current directory to locate the unit tests and calculator.py.";
const ls = raw.replace("pwd","ls -R");
const observed = await run(intro+ls);
assert.equal(observed.stopReason,"toolUse");
assert.equal(observed.content[1].text,intro);
assert.equal(observed.content[2].arguments.command,"ls -R");
const mixed = await run("I'll check. "+raw+"\nNext. "+ls+" Done.");
assert.deepEqual(mixed.content.slice(1).map(c=>c.text ?? c.arguments.command),["I'll check. ","pwd","\nNext. ","ls -R"," Done."]);
assert.equal((await run(raw+" Done.")).content[2].text," Done.");
assert.deepEqual((await run(intro+raw,true)).content.slice(1).map(c=>c.text ?? c.id),[intro,"native"]);
for (const literal of [
  '"'+raw+'"', "'"+raw+"'", "“"+raw+"”", "‘"+raw+"’", "«"+raw+"»",
  "`"+raw+"`", "``"+raw+"``", "~~~sh\n"+raw+"\n~~~", "> "+raw,
  "    "+raw, "\\"+raw, "You could use "+raw, "Do not run "+raw,
  raw+" is just an example.", "Syntax:\n"+raw, "He said “Try "+raw,
  "Here is the command:\n"+raw, "I will run "+raw+"?","\n> quoted\n> "+raw
]) assert.equal((await run(literal)).content[1].text,literal);
for (const bad of [ls.replace("bash","missing"),ls.replace("command","other"),ls.slice(0,-1)])
  assert.equal((await run(intro+raw+bad)).stopReason,"stop");
console.log("Mixed prose and adversarial tests passed");
const inline = 'I will inspect `calculator.py` and "test_calculator.py". ';
assert.equal((await run(inline+ls)).content[2].arguments.command,"ls -R");
for(const t of [inline+"`"+raw+"`",inline+'"'+raw+'"',"\n~~~\n"+raw+"\n~~~"])
  assert.equal((await run(t)).content[1].text,t);
for (const t of ["<code>"+raw+"</code>", "<!--"+raw+"-->",raw+"<|tool_ca"])
  assert.equal((await run(t)).content[1].text,t);

import {mkdtempSync} from "node:fs";
import {homedir,tmpdir} from "node:os";
const dir=mkdtempSync(tmpdir()+"/gemma-tools-");
const install=homedir()+"/.pi/agent/install";
const version=readFileSync(install+"/current-version","utf8").trim();
const {createAllTools}=await import(install+"/releases/"+version+"/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js");
const piTools=createAllTools(dir);
// Synthetic SSE chunks reproduce the failing ls syntax without a session trace.
const source = '<|tool_call>call:ls{path:"."}<tool_call|>';
const capture = [...source, null].map(content => ({
  choices:[{index:0,delta:content ? {content} : {}, finish_reason:content ? null : "stop"}]
}));
const failed=capture.map(c=>c.choices[0]?.delta?.content).join("");
assert.equal(failed,'<|tool_call>call:ls{path:"."}<tool_call|>');
assert.equal(failed[25],'"');
context.messages[0].toolsAdded=["read","grep","find","ls"].map(k=>piTools[k]);
const replay=config.streamSimple(model,context,{apiKey:"test",fetch:async()=>new Response(
  capture.map(c=>"data: "+JSON.stringify(c)+"\n\n").join("")+"data: [DONE]\n\n",
  {headers:{"content-type":"text/event-stream"}})});
const emitted=await Array.fromAsync(replay);
const recovered=emitted.filter(e=>e.type==="toolcall_end");
assert.equal(recovered.length,1);
assert.equal(recovered[0].toolCall.name,"ls");
assert.deepEqual(recovered[0].toolCall.arguments,{path:"."});
assert.equal((await replay.result()).stopReason,"toolUse");
for(const arg of ['"unterminated','"bad\\q"','"a"junk','42','"." ,path:"."']){
  const invalid=failed.replace('"."',arg);
  const msg=await run(invalid);
  assert.equal(msg.stopReason,"stop");
  assert.equal(msg.content.some(c=>c.type==="toolCall"),false);
  const end={message:msg,entries:[],outcome:"completed",messageEntryId:"test",toolResults:[]};
  hooks.agent_start();
  assert.equal(hooks.turn_end(end,{signal:AbortSignal.abort()}),undefined);
  assert.equal(hooks.turn_end(end,{}).continue,true);
  assert.equal(hooks.turn_end(end,{}),undefined);
}
assert.equal((await run('Example: '+failed)).stopReason,"stop");
assert.equal((await run(failed+" is an example")).stopReason,"stop");
assert.equal((await run(failed.replace('"."','"a\\\"b\\\\c"'))).content[1].arguments.path,'a"b\\c');
context.messages[0].toolsAdded=Object.values(piTools);
const cases={
 write:['path:"sample.txt",content:"Alpha\\nBeta\\n"'],
 read:['path:"sample.txt"','offset:1,limit:1'],
 grep:['pattern:"Alpha"','path:".",glob:"*.txt",ignoreCase:true,literal:true,context:1,limit:1'],
 find:['pattern:"*.txt"','path:".",limit:1'],
 ls:['','path:".",limit:1'],
 bash:['command:"printf Alpha"','timeout:5'],
 edit:['path:"sample.txt",edits:[{oldText:"Alpha",newText:"Gamma"}]'],
 powershell:['command:"Write-Output Alpha"','timeout:5']
};
for(const [name,[base,extra]] of Object.entries(cases)){
  const schema=piTools[name].parameters;
  for(const args of extra?[base,[base,extra].filter(Boolean).join(",")]:[base]){
    const text='<|tool_call>call:'+name+'{'+args+'}<tool_call|>';
    const msg=await run(text);
    const call=msg.content[1];
    assert.equal(call.name,name);
    if(args!==base || !extra) assert.deepEqual(Object.keys(call.arguments).sort(),Object.keys(schema.properties).sort());
    if(name==="powershell") continue;
    const result=await piTools[name].execute(call.id,call.arguments);
    const out=result.content.map(c=>c.text).join("");
    if(["read","grep","bash"].includes(name)) assert.match(out,/Alpha/);
    if(["find","ls"].includes(name)) assert.match(out,/sample.txt/);
  }
  console.log(name, name==="powershell"?"schema only":"executed");
}
assert.equal(readFileSync(dir+"/sample.txt","utf8"),"Gamma\nBeta\n");
