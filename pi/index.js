import { samePath } from '../dist/filesystem-path.js';
import { TOOLS } from '../dist/mcp-server.js';
import { resolveBrokerSocketPath } from '../dist/broker.js';
import { callToolViaBroker, checkWorkflowBroker, ensureBroker } from '../dist/broker-client.js';
import { loadState, piConversationId, resolveDataDir } from '../dist/config.js';
import { jobs, reserved } from '../dist/job-store.js';
import { waitForJob } from '../dist/wait-job.js';
import { askUser } from './interaction.js';
import { interactiveMain, pickWorkflow } from './workflow.js';

const receipt = 'codex-orchestrator-result';
const submissions = new Set(['codex_turn', 'codex_review']);
const instructions = 'Use codex_turn or codex_review only for requested delegation. Pi binds this session and workspace. On running, end your turn and wait for the automatic update. Do not poll, run wait-job or resubmit. Only the user handles approvals. For enabled development workflows, register the contract with codex_session first.';

function ownJobs(id) {
  return Object.values(jobs(loadState())).filter(job => job.conversationId === id);
}

function ticket(job) {
  return job.jobId + '/' + (job.attemptId ?? job.createdAt);
}

function toolResult(body) {
  const { waitCommand, interaction, ...visible } = body;
  if (interaction) visible.awaiting = 'Pi is waiting for a human decision.';
  if (waitCommand) visible.next = 'End this turn. Pi will notify this session automatically.';
  return { content: [{ type:'text', text:JSON.stringify(visible) }], details:visible };
}

// The Pi session owns only its subscriptions. The detached Broker owns the jobs.
function createSession(pi, ctx) {
  const id = piConversationId(ctx.sessionManager.getSessionId());
  const controller = new AbortController();
  const { signal } = controller;
  const watches = new Map();
  const delivered = new Set(ctx.sessionManager.getBranch()
    .filter(e => e.customType === receipt && (e.type === 'custom_message' || e.type === 'custom'))
    .map(e => e.type === 'custom' ? e.data : e.details)
    .filter(data => data?.conversationId === id)
    .map(data => data.ticket));
  const alive = () => !signal.aborted && id === piConversationId(ctx.sessionManager.getSessionId());
  const notify = (text, level = 'info') => { if (alive() && ctx.hasUI) ctx.ui.notify(text, level); };
  async function call(name, args, toolSignal) {
    signal.throwIfAborted();
    const socket = resolveBrokerSocketPath();
    const info = await ensureBroker(socket);
    if (!info?.hosts?.includes('pi')) {
      throw new Error('当前 Broker 不支持 Pi。请在任务结束后停止旧版 Broker，再用新版启动。');
    }
    // A socket override must not send jobs to a different store than the wait client reads.
    if (!samePath(info.dataDir, resolveDataDir())) {
      throw new Error('Broker 与 Pi 的数据目录不同，请检查 CODEX_ORCHESTRATOR_DATA_DIR');
    }
    signal.throwIfAborted();
    toolSignal?.throwIfAborted();
    checkWorkflowBroker(info,name,args);
    const result = await callToolViaBroker(socket,name,{...args,conversation_id:id},'pi');
    if (result.isError) throw new Error(JSON.stringify(result.body));
    return result.body;
  }

  function emit(job, status) {
    // A transient failure or deferred question must not suppress a later terminal receipt.
    const terminal = ['completed','failed','interrupted'].includes(status);
    const key = ticket(job) + (terminal ? '' : '/' + status);
    if (!alive() || delivered.has(key)) return;
    const content = 'Codex · ' + job.jobId + ' · ' + status +
      (status === 'awaiting_interaction' ? '。请用户在交互式 Pi 中恢复会话并运行 /codex-reply。' :
        status === 'DISPATCH_UNKNOWN' ? '。派发状态待核对，禁止自动重派。' : '。通过 codex_result 读取结果。');
    pi.sendMessage({customType:receipt, display:true, content, details:{conversationId:id, ticket:key, status}},
      {deliverAs:'followUp', triggerTurn:true});
    delivered.add(key);
  }

  async function listen(job, watch) {
    let outcome = await waitForJob(job.jobId, id, signal);
    while (alive()) {
      const result = outcome.payload;
      if (outcome.exitCode) return emit(job, result.code ?? 'failed');
      if (result.status !== 'awaiting_interaction') return emit(job, result.status);
      const interaction = result.interaction;
      // An interrupt or completion can arrive while the dialog is open, even after dismissal.
      const dialog = new AbortController();
      const dialogSignal = AbortSignal.any([signal, dialog.signal]);
      try {
        const changed = waitForJob(job.jobId, id, dialogSignal, interaction.interactionId);
        const decision = askUser(ctx, interaction, dialogSignal).then(answer => ({answer}));
        const event = await Promise.race([changed, decision]);
        if (!alive()) return;
        if ('answer' in event) {
          if (event.answer === undefined) {
            const reopen = new Promise(resolve => { watch.reopen = resolve; });
            if (!ctx.hasUI) emit(job,'awaiting_interaction');
            else notify('Codex 等待人工处理。运行 /codex-reply 继续。','warning');
            outcome = await Promise.race([changed, reopen]);
            if (!outcome && alive()) outcome = await waitForJob(job.jobId, id, signal);
          } else {
            await call('codex_reply', {interaction_id:interaction.interactionId, response:event.answer, async:true});
            outcome = await changed;
          }
        } else outcome = event;
      } finally {
        watch.reopen = undefined;
        dialog.abort();
      }
    }
  }

  function watch(job) {
    if (!alive() || delivered.has(ticket(job)) || watches.has(job.jobId)) return;
    const subscription = {};
    watches.set(job.jobId,subscription);
    void listen(job,subscription).catch(error => {
      if (alive()) notify('Codex 等待失败，运行 /codex-jobs 核对。' + error.message,'error');
    }).finally(() => watches.delete(job.jobId));
  }

  function recover(manual = false) {
    const records = ownJobs(id);
    for (const job of records) {
      if (job.phase === 'rejected') continue;
      if (manual && reserved(job)) {
        delivered.delete(ticket(job));
        watches.get(job.jobId)?.reopen?.();
      }
      watch(job);
    }
    if (manual) {
      const lines = records.sort((a,b) => b.createdAt.localeCompare(a.createdAt)).slice(0,8).map(j => [j.jobId, j.role, j.result?.status ?? j.phase].join(' · '));
      notify(['Codex · ' + id + ' · ' + records.filter(reserved).length + ' 个未结束任务', ...lines, resolveDataDir()].join('\n'));
    }
  }

  let choice;
  async function selectFlow(manual, resume = false) {
    try {
      const info = await call('codex_session',{action:manual ? 'workflow_options' : 'prepare_workflow', cwd:ctx.cwd, resume});
      if (!alive()) return;
      choice = info;
      if (manual || (info.pending && !info.active)) {
        const picked = await pickWorkflow(ctx, info, signal);
        if (!alive()) return;
        if (picked) {
          choice = await call('codex_session',{action:'set_workflow',cwd:ctx.cwd,confirm_workflow:true,...picked});
          notify('新任务将使用「' + choice.name + '」');
        } else if (info.pending) notify('已暂缓选择。派发前请运行 /codex-flow。','warning');
      }
      if (alive()) ctx.ui.setStatus('codex-flow',choice.showStatus ? 'Codex · ' + (choice.pending ? '待选择' : choice.name) : undefined);
    } catch (error) {
      notify('无法选择 Codex 流程，请检查 Broker 后运行 /codex-flow。' + error.message,'error');
    }
  }

  function flowPrompt() {
    if (!choice) return;
    if (choice.pending) return 'Codex workflow selection is pending. Ask the user to run /codex-flow before new delegation.';
    if (choice.selection === 'off') return;
    return 'For delegated development, check codex_session status. Continue existing contracts unchanged. For new tasks use set_contract without workflow_id and follow managed.workflow.next. The current session selection is ' + choice.selection + '.';
  }

  async function run(name, input, callId, toolSignal) {
    toolSignal?.throwIfAborted();
    const args = {...input};
    if (name === 'codex_config' && args.action !== 'get') throw new Error('请在监控面板中修改共享配置');
    if (name === 'codex_session' && ['prepare_workflow','set_workflow'].includes(args.action)) throw new Error('请用户通过 /codex-flow 选择流程');
    if (name === 'codex_session' && args.action === 'wait') throw new Error('Pi 已自动监听任务，请勿轮询');
    if (submissions.has(name)) {
      args.async = true;
      args.request_id ||= callId;
    }
    if (submissions.has(name) || name === 'codex_session') args.cwd = ctx.cwd;
    const result = await call(name,args,toolSignal);
    if (alive() && result.job_id) {
      const job = ownJobs(id).find(j => j.jobId === result.job_id);
      if (job && reserved(job)) watch(job);
      else if (job && submissions.has(name)) {
        if (['running','cancelling','awaiting_interaction'].includes(result.status)) watch(job);
        else if (!delivered.has(ticket(job))) {
          delivered.add(ticket(job));
          pi.appendEntry(receipt,{conversationId:id, ticket:ticket(job), status:result.status});
        }
      }
    }
    return toolResult(result);
  }
  return { id, run, recover, selectFlow, flowPrompt, close:() => {
    controller.abort();
    if (ctx.hasUI) ctx.ui.setStatus?.('codex-flow',undefined);
  } };
}

export default function codexOrchestrator(pi) {
  let session;
  function current(ctx) {
    if (!session || session.id !== piConversationId(ctx.sessionManager.getSessionId())) throw new Error('Pi 会话已切换');
    return session;
  }
  pi.on('session_start', async (event, ctx) => {
    session?.close();
    const active = session = createSession(pi,ctx);
    if (interactiveMain(ctx)) {
      const resumed = event.reason === 'resume' || (event.reason === 'startup' && ctx.sessionManager.getBranch().length > 0);
      await active.selectFlow(false,resumed);
    }
    if (active === session) active.recover();
  });
  pi.on('before_agent_start', (event,ctx) => {
    const prompt = current(ctx).flowPrompt();
    if (prompt) return {systemPrompt:event.systemPrompt + '\n\n' + prompt};
  });
  pi.registerCommand('codex-flow',{description:'选择或切换当前会话后续任务的开发流程',handler:async (_args,ctx) => {
    if (!ctx.hasUI) throw new Error('请在交互式 Pi 中选择流程');
    await current(ctx).selectFlow(true);
  }});
  pi.on('session_shutdown', () => { session?.close(); session = undefined; });
  pi.on('tool_call', (event,ctx) => {
    if (event.toolName.startsWith('mcp__codex_orchestrator__')) {
      return {block:true,reason:'请使用原生 codex_* 工具，避免重复派发。'};
    }
    if (event.toolName !== 'write' && event.toolName !== 'edit') return;
    if (ownJobs(current(ctx).id).some(job => job.writeCapable && reserved(job))) {
      return {block:true,reason:'当前 Pi 会话的 Codex 写任务尚未结束。请等待完成后再编辑。'};
    }
  });
  for (const [command,description] of [['codex-jobs','查看当前会话并恢复 Codex 等待'],['codex-reply','重新打开当前会话的 Codex 审批或问题']]) {
    pi.registerCommand(command,{description,handler:async (_args,ctx) => current(ctx).recover(true)});
  }
  // Reuse the wire schemas without exposing host identity, background shell instructions or model-authored approvals.
  for (const {name,description,inputSchema} of TOOLS) {
    if (name === 'codex_reply') continue;
    const schema = structuredClone(inputSchema);
    for (const key of ['conversation_id','async','timeout_sec','cwd']) delete schema.properties[key];
    schema.required = schema.required?.filter(key => key !== 'conversation_id') ?? [];
    schema.additionalProperties = false;
    if (name === 'codex_session') {
      schema.properties.action.enum = schema.properties.action.enum.filter(action => !['wait','set_workflow'].includes(action));
      delete schema.properties.workflow_scope;
      delete schema.properties.confirm_workflow;
    }
    if (name === 'codex_config') {
      schema.properties = {action:{type:'string',enum:['get']}};
    }
    pi.registerTool({
      name, label:name, parameters:schema,
      description:name === 'codex_config' ? 'Read shared Codex configuration.' :
        name === 'codex_turn' ? 'Delegate asynchronously to a persistent Codex role thread. End this turn on running. Pi will wake you.' : description,
      ...(name === 'codex_turn' && {promptGuidelines:[instructions]}),
      async execute(callId,args,signal,_onUpdate,ctx) { return current(ctx).run(name,args,callId,signal); },
    });
  }
}
