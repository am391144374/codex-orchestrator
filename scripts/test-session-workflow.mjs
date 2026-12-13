import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import extension from '../pi/index.js';
import { startBrokerServer } from '../dist/broker.js';
import { brokerRequest, callToolViaBroker, checkWorkflowBroker } from '../dist/broker-client.js';
import { DEFAULT_STARTUP, DEFAULT_WORKFLOWS } from '../dist/workflow.js';
import { loadConfig, loadState } from '../dist/config.js';

const dir=mkdtempSync(join(tmpdir(),'编排 选择-'));
const cwd=join(dir,'project');
const other=join(dir,'other');
mkdirSync(cwd); mkdirSync(other);
for (const key of ['CODEX_ORCHESTRATOR_BROKER_SOCKET','CODEX_ORCHESTRATOR_SKIP_PICKER','PI_SUBAGENT_CHILD','PI_SUBAGENT_RUN_DIR']) delete process.env[key];
Object.assign(process.env,{
  CODEX_ORCHESTRATOR_DATA_DIR:dir, CODEX_APP_SERVER_CMD:process.execPath,
  CODEX_APP_SERVER_ARGS:JSON.stringify([join(import.meta.dirname,'mock-app-server.mjs')]),
  CODEX_ORCH_MOCK_OPTIONS:JSON.stringify({cwd}),
});
const hook=(id,extra={},stage='session-start')=>JSON.parse(execFileSync(process.execPath,[join(import.meta.dirname,'../dist/hook-guard.js'),stage],{
  input:JSON.stringify({conversationId:id,cwd,...extra}), encoding:'utf8',timeout:5000,
}));
const broker=await startBrokerServer();
const call=async (id,name,args,error)=>{
  const {isError,body}=await callToolViaBroker(broker.socketPath,name,{conversation_id:id,cwd,...args},id.startsWith('pi:')?'pi':'agy');
  assert.equal(isError,!!error,JSON.stringify(body));
  if(error) assert.equal(body.code,error);
  return body;
};
const session=(id,action,args={},error)=>call(id,'codex_session',{action,...args},error);
const choose=(id,workflow_id,extra={},error)=>session(id,'set_workflow',{workflow_id,confirm_workflow:true,...extra},error);
const status=async id=>(await session(id,'status')).workflowChoice;
const contract=(id,task_id,extra={},error)=>session(id,'set_contract',{task_id,version:1,goal:'开发',acceptance:['通过测试'],...extra},error);
const config=structuredClone(DEFAULT_WORKFLOWS);
config.startup=structuredClone(DEFAULT_STARTUP);
config.profiles.push({...config.profiles[1],id:'custom',name:'定制交付',models:{implement:'gpt-6.2-sol'},serviceTiers:{implement:'priority'}});
const save=()=>call('admin','codex_config',{action:'set_workflows',workflows:config});
const hooks={},commands={},tools={},dialogs=[],messages=[],statuses=[];
let ctx,answers=[];
extension({on:(name,handler)=>hooks[name]=handler,registerCommand:(name,def)=>commands[name]=def.handler,
  registerTool:def=>tools[def.name]=def});
async function open(id,choices=[],options={}) {
  if (ctx) hooks.session_shutdown({},ctx);
  answers=choices.slice();
  ctx={cwd,mode:'tui',hasUI:true,sessionManager:{getSessionId:()=>id,getBranch:()=>[]},ui:{
    select:async (title,items)=>{
      dialogs.push(title);
      const answer=answers.shift();
      if(answer===null) return;
      const item=items.find(v=>v.includes(answer));
      assert.ok(item,JSON.stringify({answer,title,items}));
      return item;
    },
    setStatus:(_name,text)=>statuses.push(text),notify:(text,level)=>messages.push({text,level}),
  },...options};
  await hooks.session_start({reason:options.reason??'new'},ctx);
  assert.deepEqual(answers,[]);
  assert.deepEqual(messages.filter(m=>m.level==='error'),[]);
}
try {
  const capabilities=await brokerRequest(broker.socketPath,'ping');
  assert.equal(capabilities.sessionWorkflows,true);
  const old={...capabilities,sessionWorkflows:undefined};
  assert.throws(()=>checkWorkflowBroker(old,'codex_turn',{}),{code:'BROKER_UPGRADE_REQUIRED'});
  assert.throws(()=>checkWorkflowBroker(old,'codex_session',{action:'set_contract'}),{code:'BROKER_UPGRADE_REQUIRED'});
  checkWorkflowBroker(old,'codex_result',{});
  checkWorkflowBroker(old,'codex_reply',{});
  await save();
  const initial=hook('same');
  assert.match(JSON.stringify(initial),/ask_question.*定制交付/);
  assert.match(JSON.stringify(hook('same',{},'pre-invocation')),/choice pending/);
  assert.equal((await status('same')).pending,true);
  await call('same','codex_turn',{prompt:'blocked'},'WORKFLOW_SELECTION_REQUIRED');
  await call('same','codex_review',{target_type:'custom',instructions:'blocked'},'WORKFLOW_SELECTION_REQUIRED');
  await contract('same','premature',{workflow_id:'quick'},'WORKFLOW_SELECTION_REQUIRED');
  await choose('same','standard',{confirm_workflow:false},'USER_CONFIRMATION_REQUIRED');
  await choose('same','missing',{},'INVALID_ARGUMENT');
  await choose('same','quick',{cwd:other},'WORKSPACE_MISMATCH');
  assert.equal((await status('same')).pending,true);
  assert.equal(Object.keys(loadState().jobs?.entries??{}).length,0);
  await open('same',['智能编排','预览复杂任务','仅本次会话']);
  assert.match(dialogs.at(-1),/调研.*research/s);
  assert.match(statuses.at(-1),/智能编排/);
  assert.match(dialogs.at(-1),/审批/);
  assert.equal((await status('pi:same')).selection,'auto');
  assert.equal((await status('same')).pending,true);
  assert.match(hooks.before_agent_start({systemPrompt:'base'},ctx).systemPrompt,/set_contract/);
  await assert.rejects(tools.codex_session.execute('id',{action:'set_workflow',workflow_id:'off'},null,null,ctx),/codex-flow/);
  assert.ok(!tools.codex_session.parameters.properties.action.enum.includes('set_workflow'));
  await choose('same','quick',{workflow_scope:'project'});
  assert.doesNotMatch(JSON.stringify(hook('same')),/ask_question/);
  await call('same','codex_turn',{prompt:'unmanaged'},'CONTRACT_REQUIRED');
  await contract('same','conflict',{workflow_id:'careful'},'WORKFLOW_SELECTION_CONFLICT');
  const original=await contract('same','first');
  assert.equal(original.workflow.id,'quick');
  await choose('same','careful');
  assert.deepEqual((await contract('same','first')).contract_ref,original.contract_ref);
  assert.equal((await session('same','status')).managed.workflow.id,'quick');
  assert.equal((await contract('same','second')).workflow.id,'careful');
  hook('agy-project');
  assert.equal((await status('agy-project')).selection,'quick');
  assert.equal((await status('agy-project')).pending,false);
  hook('agy-other',{cwd:other});
  assert.equal((await status('agy-other')).pending,true);
  await open('same',[],{reason:'resume'});
  answers=['定制交付','记住此项目'];
  await commands['codex-flow']('',ctx);
  assert.match(dialogs.at(-1),/gpt-6.2-sol.*Fast/);
  assert.equal((await status('pi:same')).selection,'custom');
  assert.equal((await status('same')).selection,'careful');
  await open('remembered');
  assert.equal((await status('pi:remembered')).selection,'custom');
  answers=['快速交付','清除此项目'];
  await commands['codex-flow']('',ctx);
  assert.equal((await status('pi:remembered')).project,undefined);
  await open('dismiss',[null]);
  assert.match(statuses.at(-1),/待选择/);
  await call('pi:dismiss','codex_turn',{prompt:'blocked'},'WORKFLOW_SELECTION_REQUIRED');
  answers=['关闭流程','仅本次'];
  await commands['codex-flow']('',ctx);
  assert.equal((await status('pi:dismiss')).selection,'off');
  assert.equal(loadConfig().workflows.selection,'off');
  config.profiles.pop();
  config.selection='standard';
  await save();
  assert.equal((await status('pi:same')).pending,true);
  assert.equal((await call('pi:dismiss','codex_turn',{prompt:'off'})).status,'completed');
  await open('same',['快速交付','仅本次'],{reason:'resume'});
  config.startup.restore=false;
  await save();
  await open('same',['标准开发','仅本次'],{reason:'resume'});
  assert.equal((await status('pi:same')).selection,'standard');
  config.startup.pi={ask:false,selection:'careful'};
  config.startup.agy={ask:false,selection:'auto'};
  config.startup.rememberProjects=false;
  config.startup.showStatus=false;
  await save();
  await open('default-pi');
  assert.equal(statuses.at(-1),undefined);
  assert.equal((await contract('pi:default-pi','a')).workflow.id,'careful');
  assert.doesNotMatch(JSON.stringify(hook('default-agy')),/ask_question/);
  assert.equal((await contract('default-agy','b',{risk_tier:'simple'})).workflow.id,'quick');
  await choose('default-agy','off',{workflow_scope:'project'},'INVALID_ARGUMENT');
  config.startup=structuredClone(DEFAULT_STARTUP);
  await save();
  for(const mode of ['rpc','print','json']) await open(mode,[],{mode});
  process.env.PI_SUBAGENT_CHILD='1';
  await open('child');
  delete process.env.PI_SUBAGENT_CHILD;
  hook('child',{parentConversationId:'parent'});
  hook('print',{isInteractive:false});
  process.env.CODEX_ORCHESTRATOR_SKIP_PICKER='1';
  hook('automation');
  await open('automation');
  for(const id of ['child','print','automation','pi:child','pi:automation','pi:print','pi:rpc','pi:json']) {
    assert.equal(loadState().conversations[id],undefined);
  }
  console.log('PASS Pi and AGY workflow picker, human choice, session isolation, project and host defaults, pending gate, recovery, immutable snapshots and unattended modes');
} finally {
  if(ctx) hooks.session_shutdown({},ctx);
  await broker.close();
  rmSync(dir,{recursive:true,force:true,maxRetries:4});
}
