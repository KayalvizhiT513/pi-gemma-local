import { homedir } from "node:os";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, renameSync, constants } from "node:fs";
const dir = homedir()+"/.pi/agent";
const id = "google/gemma-4-12b-qat";
const contextWindow = Number(process.argv[2] ?? 31488);
if (!Number.isSafeInteger(contextWindow) || contextWindow < 16384)
  throw Error("This preset expects at least 16384 tokens per slot.");
const version = readFileSync(dir+"/install/current-version","utf8").trim();
console.log("Managed Pi",version);
function read(name){
  return existsSync(dir+"/"+name) ? JSON.parse(readFileSync(dir+"/"+name,"utf8")) : {};
}
const models = read("models.json"), settings = read("settings.json");
models.providers ??= {};
const provider = models.providers.lmstudio ??= {
  baseUrl:"http://127.0.0.1:1234/v1", api:"openai-completions", apiKey:"lm-studio",
  models:[], compat:{supportsDeveloperRole:false,supportsReasoningEffort:false,
    supportsStore:false,maxTokensField:"max_tokens",supportsUsageInStreaming:false}
};
if(provider.baseUrl !== "http://127.0.0.1:1234/v1" || provider.api !== "openai-completions")
  throw Error("Existing LM Studio endpoint differs. Review models.json before merging.");
let model = provider.models.find(m=>m.id===id);
if (!model) {
  model={id,name:"Gemma 4 12B QAT",reasoning:true,input:["text"],
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  provider.models.push(model);
}
Object.assign(model,{contextWindow,maxTokens:4096});
const compaction = settings.compaction ??= {};
const overrides = compaction.modelOverrides ??= {};
const key = "gemma-local/"+id;
overrides[key]={...overrides[key],reserveTokens:8192,keepRecentTokens:8192};
if(compaction.enabled===false) console.warn("Global auto-compaction is disabled. Existing preference preserved.");
const backup=dir+"/gemma-backup-"+Date.now();
mkdirSync(backup,{mode:0o700});
mkdirSync(dir+"/extensions",{recursive:true});
const files = new Map([
  ["models.json",JSON.stringify(models,null,2)+"\n"],
  ["settings.json",JSON.stringify(settings,null,2)+"\n"],
  ["extensions/gemma-tool-normalizer.ts",readFileSync(new URL("gemma-tool-normalizer.ts",import.meta.url))]
]);
for(const name of files.keys()) if(existsSync(dir+"/"+name))
  copyFileSync(dir+"/"+name,backup+"/"+name.split("/").pop(),constants.COPYFILE_EXCL);
console.log("Previous files saved in",backup);
for(const [name,data] of files){
  const path=dir+"/"+name, tmp=path+".tmp-"+process.pid;
  writeFileSync(tmp,data,{mode:0o600,flag:"wx"});
  renameSync(tmp,path);
}
console.log("Installed gemma-local with",contextWindow,"context tokens.");
