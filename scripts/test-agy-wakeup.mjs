import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { startBrokerServer } from '../dist/broker.js';
import { evaluateHook } from '../dist/hook-guard.js';
import { loadState } from '../dist/config.js';

const config = JSON.parse(readFileSync(new URL('../mcp_config.json',import.meta.url))).mcpServers['codex-orchestrator'];
const root = mkdtempSync(join(tmpdir(), 'AGY 唤醒-'));
const cwd = join(root,'workspace');
mkdirSync(cwd);
const conversation_id = 'agy-native';
const slowTurnMs = Number(process.env.AGY_TEST_WAIT_MS ?? 900);
delete process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET;
delete process.env.CODEX_ORCHESTRATOR_AGY_NATIVE;
delete process.env.CODEX_ORCHESTRATOR_EVENT_DIR;
Object.assign(process.env, {
  CODEX_ORCHESTRATOR_DATA_DIR:root, CODEX_APP_SERVER_CMD:process.execPath,
  CODEX_APP_SERVER_ARGS:JSON.stringify([join(import.meta.dirname,'mock-app-server.mjs')]),
  CODEX_ORCH_MOCK_OPTIONS:JSON.stringify({cwd,slowTurnMs}),
});
const broker = await startBrokerServer();
const events = new EventEmitter();
broker.client.onActivity = (job,update) => {
  if (update.status === 'running') events.emit('running',job.jobId);
};
const running = () => once(events,'running',{signal:AbortSignal.timeout(8000)}).then(([job])=>job);
let seq=0;
function connect() {
  const child=spawn(process.execPath,[join(import.meta.dirname,'../dist/mcp-server.js')],{
    cwd,env:{...process.env,...config.env},stdio:['pipe','pipe','inherit'],windowsHide:true,
  });
  const replies=new EventEmitter(), received=[];
  const send=msg=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  createInterface({input:child.stdout}).on('line',line=>{
    const msg=JSON.parse(line);
    received.push(msg.id);
    replies.emit(msg.id,msg);
  });
  async function rpc(method,params={},id='req-'+ ++seq) {
    const reply=once(replies,id,{signal:AbortSignal.timeout(slowTurnMs+8000)});
    send({id,method,params});
    const [msg]=await reply;
    assert.ok(msg.result,JSON.stringify(msg));
    return msg.result;
  }
  async function call(name,args,error) {
    const r=await rpc('tools/call',{name,arguments:{conversation_id,...args}});
    const body=JSON.parse(r.content[0].text);
    assert.equal(r.isError,!!error,JSON.stringify(body));
    if(error) assert.equal(body.code,error);
    assert.ok(!body.waitCommand);
    return body;
  }
  return {call,rpc,send,received,async close(){
    if(child.exitCode!==null) return;
    const exit=once(child,'exit',{signal:AbortSignal.timeout(3500)});
    child.stdin.end();
    try { assert.deepEqual(await exit,[0,null]); } finally { if(child.exitCode===null) child.kill(); }
  }};
}
let mcp=connect();
const turn=(prompt,extra={},err)=>mcp.call('codex_turn',{prompt,cwd,...extra},err);
const watch=(job_id,extra={},err)=>mcp.call('codex_watch',{job_id,...extra},err);
const reply=(pending,response)=>mcp.call('codex_reply',{interaction_id:pending.interaction.interactionId,response});
try {
  await mcp.rpc('initialize',{protocolVersion:'2025-06-18'});
  const {tools}=await mcp.rpc('tools/list');
  assert.equal(config.timeoutSeconds,-1);
  assert.equal(tools.length,9);
  const session=tools.find(t=>t.name==='codex_session');
  assert.ok(!session.inputSchema.properties.action.enum.includes('wait'));
  for(const name of ['codex_turn','codex_review','codex_reply','codex_watch']) {
    assert.deepEqual(config.tools[name],{eager:true,background:'always'});
    const tool=tools.find(t=>t.name===name);
    assert.ok(tool && !('async' in tool.inputSchema.properties) && !('timeout_sec' in tool.inputSchema.properties));
    const direct='mcp_codex-orchestrator_codex-orchestrator_'+name;
    assert.ok(direct.length<=64);
    const hook=toolCall=>evaluateHook('pre-tool-use',{conversationId:conversation_id,toolCall});
    assert.equal(hook({name:direct,args:{conversation_id:'other'}}).overwrite.conversation_id,conversation_id);
    const wrapped={ServerName:'codex-orchestrator_codex-orchestrator',ToolName:name,Arguments:{conversation_id:'other'}};
    assert.equal(hook({name:'call_mcp_tool',args:wrapped}).overwrite.Arguments.conversation_id,conversation_id);
  }
  const start=running();
  const slow=turn('TRIGGER_SLOW_TURN',{request_id:'one',async:true,timeout_sec:0});
  const job=await start;
  assert.deepEqual(await mcp.rpc('ping'),{});
  const status=await mcp.call('codex_session',{action:'status'});
  assert.equal(status.activeJobs[0].job_id,job);
  assert.deepEqual((await mcp.call('codex_session',{action:'status',conversation_id:'other'})).activeJobs,[]);
  await watch(job,{conversation_id:'other'},'JOB_NOT_FOUND');
  await watch(job,{conversation_id:'pi:agy-native'},'INVALID_IDENTITY');
  await watch(job,{conversation_id:'default'},'INVALID_IDENTITY');
  const done=await slow;
  assert.equal(done.status,'completed');
  assert.equal(done.job_id,job);
  assert.equal((await watch(job)).finalMessage,'SLOW_TURN_DONE');
  const settled=await mcp.call('codex_session',{action:'status'});
  assert.deepEqual(settled.activeJobs,[]);
  assert.equal(settled.recentJobs.find(j=>j.request_id==='one').job_id,job);
  assert.equal((await turn('TRIGGER_SLOW_TURN',{request_id:'one'})).job_id,job);
  assert.equal(Object.keys(loadState().jobs.entries).length,1);
  const approval=await turn('TRIGGER_APPROVAL_FLOW');
  assert.equal(approval.status,'awaiting_interaction');
  assert.equal(approval.interaction.kind,'command_approval');
  assert.equal((await reply(approval,'decline')).finalMessage,'HIGH_RISK_DECISION:decline');
  const question=await turn('TRIGGER_USER_INPUT');
  assert.equal((await watch(question.job_id)).interaction.interactionId,question.interaction.interactionId);
  assert.equal((await reply(question,{answers:{plan_choice:'方案 B'}})).finalMessage,'USER_SELECTED:方案 B');
  assert.equal((await turn('TRIGGER_FAILED_TURN')).status,'failed');
  const review=await mcp.call('codex_review',{target_type:'custom',instructions:'Review',cwd});
  assert.equal(review.reviewText,'NATIVE_REVIEW_OUTPUT');
  const start2=running();
  mcp.send({id:'detach',method:'tools/call',params:{name:'codex_turn',arguments:{conversation_id,cwd,prompt:'TRIGGER_SLOW_TURN'}}});
  const active=await start2;
  mcp.send({method:'notifications/cancelled',params:{requestId:'detach'}});
  await mcp.rpc('ping');
  assert.equal(loadState().jobs.entries[active].phase,'running');
  mcp.send({id:'detach-watch',method:'tools/call',params:{name:'codex_watch',arguments:{conversation_id,job_id:active}}});
  await mcp.rpc('ping');
  await mcp.close();
  assert.ok(!mcp.received.includes('detach') && !mcp.received.includes('detach-watch'));
  mcp=connect();
  const recovered=watch(active);
  const interrupted=await mcp.call('codex_session',{action:'interrupt',job_id:active});
  assert.equal(interrupted.status,'interrupted');
  assert.equal((await recovered).status,'interrupted');
  console.log('PASS AGY native MCP background completion, isolation, idempotency, approval, reply, failure, review, cancellation, reattach and interrupt');
} finally {
  await mcp.close();
  await broker.close();
  rmSync(root,{recursive:true,force:true,maxRetries:4});
}
