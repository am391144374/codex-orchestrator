import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once, EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import extension from '../pi/index.js';
import { askUser } from '../pi/interaction.js';
import { dataLocations, defaultDataDir, loadState } from '../dist/config.js';
import { brokerRequest, callToolViaBroker } from '../dist/broker-client.js';
import { startBrokerServer } from '../dist/broker.js';
import { waitForJob } from '../dist/wait-job.js';

const home = mkdtempSync(path.join(tmpdir(),'多宿主 空格-'));
const dirs = dataLocations(home);
const ws = path.join(home,'project');
mkdirSync(ws);
const transcript = path.join(home,'trace.jsonl');
const env = { ...process.env, HOME:home, USERPROFILE:home };
for (const key of ['PLUGIN_DATA','CODEX_ORCHESTRATOR_BROKER_SOCKET','CODEX_ORCHESTRATOR_DATA_DIR']) {
  delete env[key]; delete process.env[key];
}
const migrate = (...args) => spawnSync(process.execPath,[fileURLToPath(new URL('./migrate-data.mjs',import.meta.url)),...args],{env,encoding:'utf8'});
const events = new EventEmitter(), hooks={}, commands={}, tools={}, history=new Map();
const messages=[];
let ctx, server;
const pi = {
  on:(name,cb)=>hooks[name]=cb,
  registerCommand:(name,def)=>commands[name]=def.handler,
  registerTool:def=>tools[def.name]=def,
  appendEntry(customType,data) { ctx.sessionManager.getBranch().push({type:'custom', customType, data}); },
  sendMessage(message,options) {
    assert.deepEqual(options,{deliverAs:'followUp',triggerTurn:true});
    assert.equal(message.details.conversationId,'pi:'+ctx.sessionManager.getSessionId());
    ctx.sessionManager.getBranch().push({...message,type:'custom_message'});
    messages.push(message);
    events.emit('wake',message);
  },
};
const next = name => once(events,name,{signal:AbortSignal.timeout(6000)}).then(([value])=>value);
function open(id, select) {
  if (ctx) hooks.session_shutdown({reason:'new'},ctx);
  if (!history.has(id)) history.set(id,[]);
  ctx={cwd:ws,hasUI:true,sessionManager:{getSessionId:()=>id,getBranch:()=>history.get(id)},
    ui:{notify:(t,kind)=>events.emit('notice',{t,kind}),select}};
  hooks.session_start({reason:'resume'},ctx);
}
const invoke = async(name,args,request='pi-call') => (await tools[name].execute(request,args,undefined,undefined,ctx)).details;
const turn = (prompt,id) => invoke('codex_turn',{prompt,conversation_id:'same',cwd:home,async:false},id);
const result = job => invoke('codex_result',{job_id:job.job_id});
try {
  assert.equal(defaultDataDir(home,{}),dirs.shared);
  assert.equal(defaultDataDir(home,{PLUGIN_DATA:dirs.agy}),dirs.shared);
  assert.equal(defaultDataDir(home,{PLUGIN_DATA:ws}),ws);
  assert.equal(defaultDataDir(home,{PLUGIN_DATA:dirs.agy,CODEX_ORCHESTRATOR_DATA_DIR:ws}),ws);
  mkdirSync(dirs.agy,{recursive:true});
  const config='\uFEFF'+JSON.stringify({autoApproveNonHighRisk:true});
  writeFileSync(path.join(dirs.agy,'config.json'),config);
  writeFileSync(path.join(dirs.agy,'state.json'),JSON.stringify({conversations:{}}));
  assert.equal(defaultDataDir(home,{}),dirs.agy);
  assert.equal(migrate().status,0);
  assert.equal(existsSync(dirs.shared),false);
  Object.assign(process.env,{CODEX_ORCHESTRATOR_DATA_DIR:dirs.agy,CODEX_APP_SERVER_CMD:process.execPath,
    CODEX_APP_SERVER_ARGS:JSON.stringify([fileURLToPath(new URL('./mock-app-server.mjs',import.meta.url))]),
    CODEX_ORCH_MOCK_OPTIONS:JSON.stringify({cwd:ws,transcript,name:'pi-host'})});
  server=await startBrokerServer();
  assert.notEqual(migrate('--apply').status,0);
  await server.close();server=null;
  const copy=migrate('--apply');assert.equal(copy.status,0,copy.stderr);
  assert.equal(migrate('--apply').status,1);
  assert.equal(defaultDataDir(home,{PLUGIN_DATA:dirs.agy}),dirs.shared);
  for (const d of [dirs.agy,dirs.shared]) assert.equal(readFileSync(path.join(d,'config.json'),'utf8'),config);
  process.env.CODEX_ORCHESTRATOR_DATA_DIR=dirs.shared;
  server=await startBrokerServer();
  const socket=server.socketPath;
  const agy=(name,args)=>callToolViaBroker(socket,name,{conversation_id:'same',...args});
  const a=await agy('codex_turn',{cwd:ws,request_id:'first',prompt:'hello'});
  assert.equal(a.body.status,'completed');
  extension(pi);
  assert.equal(Object.keys(tools).length,7);
  assert.ok(!tools.codex_reply && !tools.codex_turn.parameters.properties.conversation_id);
  open('same');
  assert.equal((await invoke('codex_session',{action:'status'})).host,'pi');
  assert.equal((await agy('codex_session',{action:'status'})).body.host,'agy');
  assert.equal((await agy('codex_session',{action:'status',conversation_id:'pi:same'})).body.code,'INVALID_IDENTITY');
  await assert.rejects(result(a.body),/JOB_NOT_FOUND/);
  await assert.rejects(invoke('codex_session',{action:'attach',thread_id:a.body.threadId,role:'dev'}),/THREAD_ALREADY_BOUND/);
  await assert.rejects(invoke('codex_config',{action:'set_role'}),/共享配置/);
  const pending=next('wake');
  const first=await turn('TRIGGER_SLOW_TURN','first');
  assert.equal(first.status,'running');assert.equal(first.conversationId,'pi:same');assert.ok(!first.waitCommand);
  assert.notEqual(first.threadId,a.body.threadId);
  assert.equal((await turn('TRIGGER_SLOW_TURN','first')).job_id,first.job_id);
  assert.equal(hooks.tool_call({toolName:'edit'},ctx).block,true);
  assert.equal(hooks.tool_call({toolName:'mcp__codex_orchestrator__codex_turn'},ctx).block,true);
  assert.equal((await agy('codex_result',{job_id:first.job_id})).body.code,'JOB_NOT_FOUND');
  assert.equal((await pending).details.status,'completed');
  assert.equal((await result(first)).finalMessage,'SLOW_TURN_DONE');
  assert.equal(hooks.tool_call({toolName:'edit'},ctx),undefined);
  const state=loadState();assert.equal(state.jobs.entries[first.job_id].host,'pi');
  assert.equal(state.jobs.entries[a.body.job_id].host,'agy');
  assert.equal(state.jobs.entries[first.job_id].canonicalCwd,realpathSync.native(ws));
  open('same',async()=>undefined);
  const notice=next('notice');
  const question=await turn('TRIGGER_USER_INPUT','choice');
  assert.match((await notice).t,/codex-reply/);
  const waiting=await invoke('codex_session',{action:'status'});
  assert.equal(waiting.pendingInteractions.length,1);
  const crossReply=await agy('codex_reply',{interaction_id:waiting.pendingInteractions[0].interactionId,response:{answers:{plan_choice:'方案 A'}},async:true});
  assert.equal(crossReply.body.code,'STALE_INTERACTION');
  const resumed=next('wake');
  ctx.ui.select=async(_q,options)=>options.find(x=>x.includes('方案 B'));
  await commands['codex-reply']('',ctx);
  await resumed;
  assert.match((await result(question)).finalMessage,/USER_SELECTED:方案 B/);
  const decisions=[];
  open('same',async(title,options)=>{
    decisions.push(title);
    return options.find(x=>x.includes(decisions.length===1?'仅允许本次':'拒绝'));
  });
  const approved=next('wake');
  const approval=await turn('TRIGGER_APPROVAL_FLOW','approval');
  await approved;
  assert.equal(decisions.length,2);
  assert.match((await result(approval)).finalMessage,/HIGH_RISK_DECISION:decline/);
  const late=await turn('TRIGGER_SLOW_TURN','away');
  open('other');
  await assert.rejects(result(late),/JOB_NOT_FOUND/);
  const finished=await waitForJob(late.job_id,'pi:same',new AbortController().signal);
  assert.equal(finished.payload.status,'completed');
  assert.equal(messages.length,3);
  const restored=next('wake');open('same');
  assert.match((await restored).content,new RegExp(late.job_id));
  open('same');await delay(30);assert.equal(messages.length,4);
  const reviewWake=next('wake');
  const review=await invoke('codex_review',{target_type:'custom',instructions:'review'},'review');
  await reviewWake;assert.equal((await result(review)).status,'completed');
  assert.equal((await brokerRequest(socket,'ping')).pid,process.pid);
  const failure=next('wake');
  const failed=await turn('TRIGGER_FAILED_TURN','fail');
  assert.equal((await failure).details.status,'failed');
  assert.equal((await result(failed)).status,'failed');
  const permissions={network:{enabled:true}};
  ctx.ui.select=async(_q,options)=>options.at(-1);
  assert.deepEqual(await askUser(ctx,{kind:'permissions_approval',payload:{permissions}},new AbortController().signal),{scope:'turn',permissions});
  assert.equal(await askUser({...ctx,hasUI:false},{kind:'file_approval'},new AbortController().signal),undefined);
  const trace=readFileSync(transcript,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(trace.filter(x=>x.direction==='in' && x.message.method==='turn/start').length,6);
  await server.close();
  server=await startBrokerServer();
  open('paused',async()=>undefined);
  const deferred=next('notice');
  const paused=await turn('TRIGGER_USER_INPUT','pause');
  assert.match((await deferred).t,/codex-reply/);
  const interrupted=next('wake');
  await invoke('codex_session',{action:'interrupt',job_id:paused.job_id});
  assert.equal((await interrupted).details.status,'interrupted');
  assert.equal((await result(paused)).status,'interrupted');
  console.log('PASS shared store, offline migration, Pi/AGY isolation, zero-polling wake, interactive review, session switch, recovery and deferred interrupt');
} finally {
  if (ctx) hooks.session_shutdown({},ctx);
  await server?.close();rmSync(home,{recursive:true,force:true,maxRetries:4});
}
