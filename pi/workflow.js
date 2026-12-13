const tiers = {simple:'简单', normal:'常规', complex:'复杂'};
const stages = {research:'调研', implement:'开发', review:'审查', fix:'修复'};
const speeds = {default:'标准', priority:'Fast', ultrafast:'UltraFast', inherit:'继承'};
const approvals = {never:'不申请审批', 'on-request':'按需审批', untrusted:'非信任命令需审批'};
const clean = value => value.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ');

function preview(flow, options, tier) {
  const selected = flow.byTier ? options.find(p => p.id === flow.byTier[tier]) : flow;
  const lines = [clean(selected.name) + '  ·  ' + selected.summary];
  for (const step of selected.routes?.[tier] ?? []) {
    lines.push([stages[step.stage] + ' / ' + step.role, step.model || '未配置', step.effort || '模型默认', speeds[step.speed], approvals[step.approvalPolicy]].join('  ·  '));
  }
  return lines.join('\n');
}

export async function pickWorkflow(ctx, info, signal) {
  const { options, selection, rememberProjects, project } = info;
  const choose = (title, items) => ctx.ui.select(title, items, {signal});
  const labels = options.map((p,i) => (i+1) + '. ' + clean(p.name) + '  ·  ' + p.summary + (selection === p.id ? '  ✓' : ''));
  while (!signal.aborted) {
    const label = await choose('Codex · 选择本次会话的开发流程', labels);
    const flow = options[labels.indexOf(label)];
    if (!flow || signal.aborted) return;
    let tier = 'normal';
    while (!signal.aborted) {
      const actions = new Map([['仅本次会话', 'session']]);
      if (rememberProjects) actions.set('记住此项目，Pi 下次不再询问', 'project');
      if (project) actions.set('仅本次使用，并清除此项目偏好', 'forget');
      const views = new Map(Object.entries(tiers).filter(([key]) => key !== tier).map(([key,title]) => ['预览' + title + '任务',key]));
      const title = flow.id === 'off' ? flow.summary : '新任务预览 · ' + tiers[tier] + '难度（已有任务保持原流程）\n' + preview(flow,options,tier);
      const action = await choose(title,[...actions.keys(),...(flow.id === 'off' ? [] : views.keys()),'返回选择']);
      if (signal.aborted || !action) return;
      if (actions.has(action)) return { workflow_id:flow.id, workflow_scope:actions.get(action) };
      if (!views.has(action)) break;
      tier = views.get(action);
    }
  }
}

export function interactiveMain(ctx) {
  return ctx.mode === 'tui' && ctx.hasUI && process.env.PI_SUBAGENT_CHILD !== '1' && !process.env.PI_SUBAGENT_RUN_DIR &&
    process.env.CODEX_ORCHESTRATOR_SKIP_PICKER !== '1';
}
