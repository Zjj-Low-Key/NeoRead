import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withResearchACP } from "./acp";

it.skipIf(process.platform === "win32")("does not approve tool permissions and only returns the selected ACP session's response", async () => {
  const root = await mkdtemp(join(tmpdir(), "neoread-acp-test-"));
  const path = join(root, "agy");
  await writeFile(path, `#!/usr/bin/env node
const readline = require('node:readline');
const write = value => console.log(JSON.stringify({jsonrpc:'2.0', ...value}));
let authenticated = false, prompt;
readline.createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params, result} = JSON.parse(line);
  if (method === 'initialize') write({id, result:{protocolVersion:1, authMethods:[{id:'oauth-personal'}]}});
  if (method === 'authenticate' && params.methodId === 'oauth-personal') { authenticated = true; write({id,result:{}}); }
  if (method === 'session/new') write(authenticated ? {id,result:{sessionId:'daily'}} : {id,error:{code:-32000,message:'Authentication required'}});
  if (method === 'session/prompt') { prompt=id; write({id:'permission',method:'session/request_permission',params:{sessionId:'daily'}}); }
  if (id === 'permission') {
    if (result?.outcome?.outcome !== 'cancelled') process.exit(2);
    for (const [sessionId,text] of [['unrelated','not this report'],['daily','the report']]) write({method:'session/update',params:{sessionId, update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    write({id:prompt,result:{stopReason:'end_turn'}});
  }
});
`, { mode: 0o755 });
  try {
    await expect(withResearchACP("antigravity", path, AbortSignal.timeout(4_000), false, agent => agent.startSession())).rejects.toMatchObject({ kind: "login" });
    await expect(withResearchACP("antigravity", path, AbortSignal.timeout(4_000), true, async agent => agent.prompt((await agent.startSession()).id, "Write a report"))).resolves.toBe("the report");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform === "win32")("uses the model's live thought options for every ACP session and preserves legacy combined models", async () => {
  const root = await mkdtemp(join(tmpdir(), "neoread-acp-test-"));
  const path = join(root, "agy");
  await writeFile(path, `#!/usr/bin/env node
const send = msg => console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
const sessions = new Map();
const options = ({model, thought}) => [
  {id:'active-model',category:'model',type:'select',currentValue:model,
   options:[{group:'available',name:'Available',options:[{value:'quick',name:'Quick'},{value:'deep',name:'Deep'}]}]},
  {id:'effort',category:'thought_level',type:'select',currentValue:thought,
   options:(model==='quick'?['low','medium']:['high','extra']).map(value=>({value,name:value}))},
  {id:'mode',category:'mode',type:'select',currentValue:'default',options:[{value:'auto',name:'Auto'}]},
];
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  if (method==='initialize') return send({id,result:{protocolVersion:1}});
  if (method==='session/new') {
    const sessionId=String(sessions.size+1);
    const state={model:'quick',thought:'medium'};
    sessions.set(sessionId,state);
    return send({id,result:sessionId==='4'
      ? {sessionId,models:{currentModelId:'old-normal',availableModels:[{modelId:'old-normal',name:'Old'},{modelId:'old-high',name:'Old (High)'}]}}
      : {sessionId,configOptions:options(state)}});
  }
  const state=sessions.get(params.sessionId);
  if (method==='session/set_config_option' && params.configId==='active-model') {
    state.model=params.value; state.thought='high';
    return send({id,result:{configOptions:options(state)}});
  }
  if (method==='session/set_config_option' && params.configId==='effort' &&
      options(state)[1].options.some(option=>option.value===params.value)) {
    state.thought=params.value;
    return send({id,result:{configOptions:options(state)}});
  }
  if (method==='session/set_model' && params.sessionId==='4') {
    state.model=params.modelId; state.thought='combined';
    return send({id,result:{}});
  }
  if (method==='session/prompt') {
    send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',
      content:{type:'text',text:params.prompt[0].text==='Account check'?'⚠ Verification Required':state.model+':'+state.thought}}}});
    return send({id,result:{stopReason:'end_turn'}});
  }
  send({id,error:{code:-32601,message:'Unexpected request'}});
});
`, { mode: 0o755 });
  try {
    await withResearchACP("antigravity", path, AbortSignal.timeout(4_000), false, async agent => {
      const incompatible = await agent.startSession({ model: "deep", thought: "medium" });
      expect(incompatible.configuration.warning).toContain("思考强度不可用");
      expect(incompatible.configuration.model?.choices).toEqual([{ value: "quick", name: "Quick" }, { value: "deep", name: "Deep" }]);
      expect(incompatible.configuration.thought?.choices.map(choice => choice.value)).toEqual(["high", "extra"]);
      const selection = { model: "deep", thought: "extra" };
      for (let i = 0; i < 2; i++) {
        const session = await agent.startSession(selection);
        expect(session.configuration.warning).toBeUndefined();
        await expect(agent.prompt(session.id, "Daily draft")).resolves.toBe("deep:extra");
      }
      const legacy = await agent.startSession({ model: "old-high", thought: "" });
      const stream: string[] = [];
      await expect(agent.prompt(legacy.id, "Account check", text => stream.push(text))).rejects.toMatchObject({ kind: "login" });
      expect(stream).toEqual([]);
      expect(legacy.configuration.thought).toBeUndefined();
      await expect(agent.prompt(legacy.id, "Daily draft")).resolves.toBe("old-high:combined");
      await expect(agent.prompt(legacy.id, "Inspect", undefined, ["aW1hZ2U="])).rejects.toThrow("未提供图片输入能力");
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
