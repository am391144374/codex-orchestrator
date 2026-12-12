// Offline, copy-only migration. Source files remain the rollback snapshot.
import { copyFileSync, chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { dataLocations, loadConfig, loadState } from '../dist/config.js';
import { JobStore, jobs, reserved } from '../dist/job-store.js';
import { resolveBrokerSocketPath } from '../dist/broker.js';

function requireOffline(socket) {
  return new Promise((resolve,reject) => {
    const probe = net.createConnection(socket);
    probe.once('error', e => e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? resolve() : reject(e));
    const busy = () => { probe.destroy(); reject(new Error('Broker 仍在运行或无法确认状态，请先退出所有宿主并停止 Broker')); };
    probe.once('connect',busy);
    probe.setTimeout(2000,busy);
  });
}

const {values} = parseArgs({ options:{from:{type:'string',default:'agy'},apply:{type:'boolean'}} });
if (!['agy','legacy'].includes(values.from)) throw new Error('使用 --from agy 或 --from legacy');
if (process.env.CODEX_ORCHESTRATOR_DATA_DIR || process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET) {
  throw new Error('请先取消自定义数据目录和 Socket 覆盖');
}
const dirs = dataLocations();
const source = dirs[values.from], target = dirs.shared;
const files = ['config.json','state.json'].filter(name => existsSync(join(source,name)));
if (!files.length || !lstatSync(source).isDirectory()) throw new Error('没有可迁移的旧目录');
if (lstatSync(target,{throwIfNoEntry:false})) throw new Error('目标目录已存在，拒绝合并或覆盖');
console.log(source,'→',target,files.join(', '));
if (!values.apply) {
  console.log('预览模式。请在所有旧客户端与 Broker 停止后加 --apply 执行。');
} else {
  process.env.CODEX_ORCHESTRATOR_DATA_DIR = source;
  await requireOffline(resolveBrokerSocketPath());
  await new JobStore().locked(() => {
    const state = loadState();
    loadConfig();
    if (Object.values(jobs(state)).some(reserved) || Object.keys(state.jobs?.bindingChanges ?? {}).length ||
        Object.values(state.conversations).some(c => c.pendingInteractions.length)) throw new Error('存在活跃任务、待答复或未完成绑定，请先核对');
    const temp = mkdtempSync(target + '.migrating-');
    try {
      for (const name of files) {
        const src = join(source,name), dest = join(temp,name);
        if (!lstatSync(src).isFile()) throw new Error('只迁移普通文件');
        copyFileSync(src,dest);
        chmodSync(dest,0o600);
        if (!readFileSync(src).equals(readFileSync(dest))) throw new Error('迁移校验失败');
      }
      if (lstatSync(target,{throwIfNoEntry:false})) throw new Error('目标目录已存在');
      renameSync(temp,target);
    } finally { rmSync(temp,{recursive:true,force:true}); }
  });
  console.log('迁移完成，旧数据保留在原位置。');
}
