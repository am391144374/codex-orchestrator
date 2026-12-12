// Only human dialog responses cross the approval boundary. Dismissal leaves the job parked.
export async function askUser(ctx, interaction, signal) {
  if (!ctx.hasUI || signal.aborted) return;
  const { kind, payload, summary } = interaction;
  const choose = (title, labels) => ctx.ui.select(title, labels, { signal });
  const prompt = (title) => ctx.ui.input(title, '', { signal });
  const details = summary + '\n' + JSON.stringify(payload, null, 2);
  const later = '稍后处理';
  if (kind === 'user_input') {
    const answers = Object.create(null);
    for (const q of payload.questions) {
      if (signal.aborted || q.isSecret) return;
      const title = [q.header, q.question].filter(Boolean).join(' · ');
      const options = q.options ?? [];
      let answer;
      if (options.length) {
        const labels = options.map((opt,i) => (i + 1) + '. ' + opt.label + (opt.description ? ' — ' + opt.description : ''));
        const selected = await choose(title, q.isOther ? [...labels,'其他回答'] : labels);
        if (selected == null || signal.aborted) return;
        answer = selected === '其他回答' ? await prompt(title) : options[labels.indexOf(selected)]?.label;
      } else answer = await prompt(title);
      if (!answer) return;
      answers[q.id] = answer;
    }
    return { answers };
  }
  if (kind === 'command_approval' || kind === 'file_approval') {
    const decisions = payload.availableDecisions ?? ['accept','acceptForSession','decline','cancel'];
    const labels = { accept:'仅允许本次', acceptForSession:'本会话允许', decline:'拒绝', cancel:'取消任务' };
    const choices = decisions.map((d,i) => (i + 1) + '. ' + (typeof d === 'string' ? labels[d] ?? d : JSON.stringify(d)));
    const index = choices.indexOf(await choose(details, [later,...choices]));
    if (index >= 0) return { decision:decisions[index] };
    return;
  }
  if (kind === 'permissions_approval') {
    const choice = await choose(details, [later, '拒绝', '仅本轮授予上述权限']);
    if (choice === '拒绝') return 'decline';
    if (choice === '仅本轮授予上述权限') return {permissions:payload.permissions, scope:'turn'};
    return;
  }
  if (kind === 'elicitation') {
    const choice = await choose(details,[later,'拒绝','取消','接受']);
    if (choice === '拒绝') return 'decline';
    if (choice === '取消') return 'cancel';
    if (choice !== '接受' || signal.aborted) return;
    if (!payload.requestedSchema) return 'accept';
    const response = await prompt('按上述表单输入 JSON 对象');
    if (response) return {action:'accept', content:JSON.parse(response)};
  }
  if (kind === 'dynamic_handoff') return (await prompt(details)) || undefined;
}
