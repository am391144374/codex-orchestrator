// Optional real Pi CLI integration. Both the Pi model and Codex are local fixtures.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { brokerRequest, callToolViaBroker } from '../dist/broker-client.js';
import { resolveBrokerSocketPath } from '../dist/broker.js';
import { loadState } from '../dist/config.js';

const root = fileURLToPath(new URL('../',import.meta.url));
const dir = mkdtempSync(join(tmpdir(),'Pi 安装测试-'));
const agent = join(dir,'agent');
const env = { PATH:process.env.PATH, HOME:dir, USERPROFILE:dir, PI_CODING_AGENT_DIR:agent, PI_OFFLINE:'1',
  CODEX_ORCHESTRATOR_DATA_DIR:join(dir,'shared'), CODEX_APP_SERVER_CMD:process.execPath,
  CODEX_APP_SERVER_ARGS:JSON.stringify([join(root,'scripts/mock-app-server.mjs')]),
  CODEX_ORCH_MOCK_OPTIONS:JSON.stringify({name:'pi-test',cwd:dir}) };
process.env.CODEX_ORCHESTRATOR_DATA_DIR = env.CODEX_ORCHESTRATOR_DATA_DIR;
delete process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET;
// Node cannot directly execFile an npm .cmd shim. Use the installed Pi entry
// for both the managed Windows installer and global/local npm installations.
function piCommand() {
  const bin = process.env.PI_BIN || 'pi';
  if (/\.[cm]?js$/i.test(bin)) return [process.execPath, resolve(bin)];
  if (process.platform !== 'win32' || /\.exe$/i.test(bin)) return [bin];
  const dirs = isAbsolute(bin) ? [dirname(bin)] : process.env.PATH.split(delimiter)
    .map(p=>p.replace(/^"(.*)"$/, '$1')).filter(p=>isAbsolute(p));
  for (const folder of dirs) {
    const exe = join(folder,'pi.exe');
    if (existsSync(exe)) return [exe];
    if (!existsSync(join(folder,'pi.cmd')) && !existsSync(join(folder,'pi.ps1'))) continue;
    const roots = [join(folder,'node_modules'),join(folder,'..')];
    const install = join(folder,'..','install');
    const current = join(install,'current-version');
    if (existsSync(current)) {
      const version = readFileSync(current,'utf8').trim();
      if (/^\d[\w.+-]*$/.test(version)) roots.unshift(join(install,'releases',version,'node_modules'));
    }
    for (const modules of roots) {
      const pkg = join(modules,'@earendil-works','pi-coding-agent');
      const manifest = join(pkg,'package.json');
      if (!existsSync(manifest)) continue;
      const entry = JSON.parse(readFileSync(manifest,'utf8')).bin;
      return [process.execPath,join(pkg,typeof entry === 'string' ? entry : entry.pi)];
    }
  }
  throw Error('Set PI_BIN to the installed Pi CLI JavaScript entry or pi.exe');
}
const [cli,...prefix] = piCommand();
if (process.platform === 'win32') {
  for (const key of ['SystemRoot','WINDIR','ComSpec','PATHEXT','TEMP','TMP']) {
    if (process.env[key]) env[key]=process.env[key];
  }
  for (const key of ['APPDATA','LOCALAPPDATA']) {
    env[key]=join(dir,key);
    mkdirSync(env[key],{recursive:true});
  }
}
const options = {cwd:dir,env,encoding:'utf8',timeout:15000,windowsHide:true};
let requests=0, announced=false, prompted=false, woke=false, child;
const server=createServer(async(req,res)=>{
  let body='';for await(const part of req) body+=part;
  const {tools,messages}=JSON.parse(body);
  const first=++requests===1;
  announced ||= tools?.some(t=>t.function?.name==='codex_turn');
  if (!first && messages.some(m=>JSON.stringify(m.content)?.includes('通过 codex_result'))) woke=true;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',created:1,model:'test',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  send({role:'assistant'});
  send(first?{tool_calls:[{index:0,id:'pi_rpc_test',type:'function',function:{name:'codex_turn',arguments:JSON.stringify({prompt:'TRIGGER_USER_INPUT'})}}]}:{content:'ok'});
  send({},first?'tool_calls':'stop');res.end('data: [DONE]\n\n');
});
try {
  execFileSync(cli,[...prefix,'install',root],options);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{localtest:{api:'openai-completions',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:'fixture',models:[{id:'test'}]}}}));
  const journal = () => readFileSync(join(dir,'sample.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const receipts = () => journal().filter(e=>e.customType==='codex-orchestrator-result');
  async function runPi(stage) {
    child=spawn(cli,[...prefix,'--mode','rpc','--provider','localtest','--model','test','--session',join(dir,'sample.jsonl')],{cwd:dir,env,windowsHide:true,stdio:['pipe','pipe','inherit']});
    const send=data=>child.stdin.write(JSON.stringify(data)+'\n');
    const timeout=setTimeout(()=>child.kill(),10000);
    let settled=false;
    try {
      if(stage==='submit') send({type:'prompt',message:'Use codex_turn once and return.'});
      else send({type:'get_state'});
      for await(const line of createInterface({input:child.stdout})) {
        const event=JSON.parse(line);
        if(event.type==='extension_error'||event.isError||event.success===false||event.message?.errorMessage) throw Error(JSON.stringify(event).slice(0,1300));
        if(event.type==='extension_ui_request' && event.method==='select') {
          assert.ok(event.options.some(option=>option.includes('方案 B')), 'RPC must only prompt for the pending Codex interaction');
          if(stage==='submit') prompted=true;
          else {
            assert.equal(stage,'resume');
            send({type:'extension_ui_response',id:event.id,value:event.options.find(o=>o.includes('方案 B'))});
          }
        }
        if(event.type==='agent_settled') settled=true;
        if(stage==='submit' && settled && prompted) break;
        if(stage==='reopen' && event.command==='get_state') {
          assert.equal(event.data.isStreaming,false);
          break;
        }
        if(stage!=='submit' && settled) break;
      }
      assert.equal(child.killed,false,'Pi timed out during '+stage);
    } finally {
      clearTimeout(timeout);
      if(child.exitCode===null && !child.killed) {
        const stopped=once(child,'exit');
        child.stdin.end();
        await stopped;
      }
    }
  }
  await runPi('submit');
  assert.ok(announced && prompted && !woke);
  assert.equal(requests,2);
  const [job]=Object.values(loadState().jobs.entries);
  assert.equal(job.phase,'running');
  await runPi('resume');
  assert.ok(woke);
  assert.equal(requests,3);
  const jobs=Object.values(loadState().jobs.entries);
  assert.equal(jobs.length,1);
  assert.equal(receipts().length,1);
  assert.equal(receipts()[0].details.conversationId,job.conversationId);
  assert.equal(receipts()[0].details.ticket,job.jobId+'/'+job.attemptId);
  assert.match(jobs[0].result.finalMessage,/USER_SELECTED:方案 B/);
  await runPi('reopen');
  assert.equal(requests,3);
  assert.equal(receipts().length,1);
  const offline=await callToolViaBroker(resolveBrokerSocketPath(),'codex_turn',{
    conversation_id:job.conversationId,request_id:'offline',cwd:dir,prompt:'offline result',
  },'pi');
  assert.equal(offline.body.status,'completed');
  await runPi('offline');
  assert.equal(requests,4);
  assert.equal(receipts().length,2);
  assert.equal(receipts()[1].details.ticket.split('/')[0],offline.body.job_id);
  console.log('PASS pi install, real Pi RPC tool use, restart during pending interaction, automatic follow-up, deduplication and offline completion');
} finally {
  if(child && child.exitCode===null && !child.killed) {child.stdin.end();child.kill();}
  await brokerRequest(resolveBrokerSocketPath(),'broker/shutdown',{},1500).catch(()=>{});
  server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true,maxRetries:4});
}
