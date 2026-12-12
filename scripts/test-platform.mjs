// Run on each host. Path-only cases also run for the opposite OS.
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveCodexLaunch } from '../dist/codex-launch.js';
import { resolveBrokerSocketPath, windowsBrokerPipe } from '../dist/broker.js';
import { brokerRequest, callToolViaBroker, ensureBroker } from '../dist/broker-client.js';
import { loadState } from '../dist/config.js';
import { waitEndpoint } from '../dist/wait-socket.js';

const npm = 'C:\\Users\\测试 用户\\AppData\\Roaming\\npm';
const bin = 'D:\\Program Files\\Codex';
const exe = bin + '\\codex.exe';
const shim = npm + '\\codex.cmd';
const entry = npm + '\\node_modules\\@openai\\codex\\bin\\codex.js';
const local = 'D:\\项目\\node_modules\\.bin';
const localEntry = 'D:\\项目\\node_modules\\@openai\\codex\\bin\\codex.js';
const files = new Set([exe,shim,entry,localEntry,local+'\\codex.cmd',npm+'\\codex.ps1','/opt/homebrew/bin/codex']);
const isFile = file => files.has(file);
const windows = (cmd, env = {Path:'"'+npm+'";'+bin}) => resolveCodexLaunch(cmd,{platform:'win32',env,isFile});
for (const name of ['codex','codex.exe','codex.cmd',shim,npm+'\\codex.ps1',entry]) {
  assert.deepEqual(windows(name),{command:process.execPath,prefix:[entry],executable:entry});
}
assert.equal(windows('codex',{PATH:bin+';'+npm}).command,exe);
assert.equal(windows('codex',{PATH:local}).executable,localEntry);
assert.equal(windows('codex',{APPDATA:path.win32.dirname(npm)}).executable,entry);
assert.equal(windows(exe).command,exe);
assert.throws(()=>windows('D:\\missing\\codex.cmd'),/CODEX_BIN/);
assert.equal(resolveCodexLaunch('codex',{platform:'darwin',env:{PATH:'/usr/bin:/bin'},isFile}).command,'/opt/homebrew/bin/codex');
assert.equal(windowsBrokerPipe(npm),windowsBrokerPipe(npm.toUpperCase().replaceAll('\\','/')));
assert.notEqual(windowsBrokerPipe(npm),windowsBrokerPipe(bin));
assert.match(windowsBrokerPipe(npm),/^\\\\\.\\pipe\\codex-orchestrator-broker-[0-9a-f]{32}$/);

const win = process.platform === 'win32';
const root = mkdtempSync(path.join(tmpdir(), '跨平台 测试 (A&B)-'));
const project = path.join(root,'工程 空格');
const data = path.join(root,'持久化数据'.repeat(6));
const alias = path.join(root,'alias');
const mock = path.join(import.meta.dirname,'mock-app-server.mjs');
const ipc = 'CODEX_ORCHESTRATOR_DATA_DIR';
delete process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET;
delete process.env.CODEX_ORCHESTRATOR_EVENT_DIR;
let socket;
try {
  mkdirSync(project);
  mkdirSync(data);
  symlinkSync(data,alias,win ? 'junction' : 'dir');
  const copy = path.join(root,'安装 目录');
  for (const item of ['dist','package.json','monitor']) {
    cpSync(path.join(import.meta.dirname,'..',item),path.join(copy,item),{recursive:true});
  }
  process.env[ipc]=data;
  socket=resolveBrokerSocketPath();
  if (win) assert.ok(socket.startsWith('\\\\.\\pipe\\'));
  else assert.ok(Buffer.byteLength(socket)<104);
  process.env[ipc]=alias;
  assert.equal(resolveBrokerSocketPath(),socket);
  process.env.CODEX_ORCH_MOCK_OPTIONS=JSON.stringify({cwd:project});
  if (win) {
    // Exercise the actual npm shim layout. The .cmd itself must never run.
    const cli=path.join(root,'node_modules','@openai','codex','bin','codex.js');
    mkdirSync(path.dirname(cli),{recursive:true});
    writeFileSync(cli,'import('+JSON.stringify(pathToFileURL(mock).href)+');');
    process.env.CODEX_BIN=path.join(root,'codex.cmd');
    writeFileSync(process.env.CODEX_BIN,'@exit /b 1\r\n');
    delete process.env.CODEX_APP_SERVER_CMD;
    delete process.env.CODEX_APP_SERVER_ARGS;
  } else if (process.platform === 'darwin') {
    // Simulate the minimal PATH inherited from Finder and npm's Node shebang.
    process.env.PATH='/usr/bin:/bin';
    process.env.CODEX_BIN=path.join(root,'codex');
    writeFileSync(process.env.CODEX_BIN,'#!/usr/bin/env node\nimport('+JSON.stringify(pathToFileURL(mock).href)+');\n',{mode:0o700});
    delete process.env.CODEX_APP_SERVER_CMD;
    delete process.env.CODEX_APP_SERVER_ARGS;
  } else {
    process.env.CODEX_APP_SERVER_CMD=process.execPath;
    process.env.CODEX_APP_SERVER_ARGS=JSON.stringify([mock]);
  }
  const options={cwd:project,encoding:'utf8',windowsHide:true,timeout:20000};
  const monitor=execFileSync(process.execPath,[path.join(copy,'dist','monitor-cli.js'),'--url'],options);
  assert.equal(new URL(monitor.trim()).hostname,'127.0.0.1');
  const first=await brokerRequest(socket,'ping');
  process.env[ipc]=data;
  assert.equal((await ensureBroker(resolveBrokerSocketPath())).pid,first.pid);
  const args={conversation_id:'跨平台 session',prompt:'TRIGGER_SLOW_TURN',cwd:project,async:true};
  const {body,isError}=await callToolViaBroker(socket,'codex_turn',args);
  assert.equal(isError,false,JSON.stringify(body));
  assert.equal(body.status,'running');
  const endpoint=waitEndpoint(loadState().jobs.entries[body.job_id].owner.instanceId);
  if (win) assert.ok(endpoint.startsWith('\\\\.\\pipe\\codex-wait-'));
  else assert.ok(Buffer.byteLength(endpoint)<104);
  const result=JSON.parse(execSync(body.waitCommand,options));
  assert.equal(result.job_id,body.job_id);
  assert.equal(result.finalMessage,'SLOW_TURN_DONE');
  assert.equal(result.conversationId,args.conversation_id);
  console.log('PASS '+process.platform+' '+process.arch+' shared Broker, aliases, Unicode paths, packaged CLI and wait command');
} finally {
  if (socket) await brokerRequest(socket,'broker/shutdown',{},1500).catch(()=>{});
  rmSync(root,{recursive:true,force:true,maxRetries:6});
}
