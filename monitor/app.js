"use strict";
const $ = id => document.getElementById(id);
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const paths = {
  pulse:'M2 12h5l3-9 4 18 3-9h5', layers:'M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5',
  branch:'M6 3a2.5 2.5 0 1 0 .01 0M6 16a2.5 2.5 0 1 0 .01 0M18 3a2.5 2.5 0 1 0 .01 0M6 8v8M6 16c0-6 12-1 12-8',
  search:'M10 3a7 7 0 1 0 .01 0M15 15l6 6', check:'m5 12 4 4L19 6', plus:'M5 12h14M12 5v14',
  edit:'m4 16 12-12q1-1 2 0l2 2q1 1 0 2L8 20l-5 1zM14 6l4 4', copy:'M9 9h11v12H9zM5 15H3V3h11v2',
  trash:'M3 6h18M6 6l1 15h10l1-15M9 6V3h6v3M10 10v7M14 10v7', refresh:'M20 10a8 8 0 0 0-14-3L3 10m0-6v6h6M4 14a8 8 0 0 0 14 3l3-3m0 6v-6h-6',
  dev:'m7 7-5 5 5 5m10-10 5 5-5 5m-3-14-4 18', review:'m12 2 8 3v6q0 7-8 11-8-4-8-11V5zM8 11l3 3 5-5',
  terminal:'m4 6 6 6-6 6m9 0h7', time:'M12 2a10 10 0 1 0 .01 0M12 6v6l4 2',
  file:'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4', fix:'M14 4a6 6 0 0 0-7 8l-5 5 4 4 6-6a6 6 0 0 0 8-7l-4 4-5-5z',
  verify:'M20 11v9H4V4h11M9 11l3 3 9-10', simple:'M5 18v-4', normal:'M5 18v-4M12 18V9', complex:'M5 18v-4M12 18V9M19 18V4',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[name] || paths.layers);
  svg.append(path);
  return svg;
}
for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));
function glyph(name) {
  const span = el('span', null, 'glyph ' + (Object.hasOwn(paths,name) || name === 'research' ? name : 'layers'));
  span.append(icon(name === 'research' ? 'search' : name));
  return span;
}
function group(cls, ...children) {
  const box = el('div', null, cls);
  box.append(...children);
  return box;
}
const session = location.hash.slice(1) || sessionStorage.getItem("session");
if (session) sessionStorage.setItem("session", session);
history.replaceState(null, "", "/");
const states = { preparing:"准备中", running:"执行中", cancelling:"中断中", awaiting_interaction:"等待交互", completed:"已完成", failed:"失败", unknown:"需要核对", rejected:"派发失败", interrupted:"已中断" };
const live = j => ["preparing", "running", "cancelling", "awaiting_interaction"].includes(j.status);
const attention = j => ["awaiting_interaction", "failed", "unknown", "rejected"].includes(j.status);
const roleNames = { dev:"开发", review:"审查", research:"调研" };
const tiers = { simple:"简单", normal:"常规", complex:"复杂" };
const speeds = { default:'标准', priority:'Fast', ultrafast:'UltraFast' };
const stages = { research:"调研", implement:"开发", review:"审查", fix:"修复" };
const rows = new Map();
let selected, config, filter = "all", toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 3500);
}
function time(s) { return new Date(s).toLocaleTimeString("zh-CN", { hour12:false }); }
function badge(j) { return el("span", states[j.status] || j.status, "badge " + j.status); }
function empty(title, description) {
  const box = el("div", null, "empty");
  box.append(el("strong", title), el("p", description));
  return box;
}
function render() {
  const query = $("query").value.trim().toLowerCase();
  const jobs = [...rows.values()].sort((a,b) => Number(live(b)) - Number(live(a)) || b.created.localeCompare(a.created));
  jobs.slice(100).filter(j => !live(j)).forEach(j => rows.delete(j.id));
  const visible = jobs.filter(j => (filter === 'all' || (filter === 'live' ? live(j) : attention(j))) &&
    [j.project, j.role, roleNames[j.role], j.id, j.workflow?.name].some(v => v?.toLowerCase().includes(query)));
  $('total').textContent = jobs.filter(live).length + ' 个进行中';
  if (!visible.some(j => j.id === selected)) selected = visible[0]?.id;
  $('list').replaceChildren(...visible.map(j => {
    const button = el('button', null, selected === j.id ? 'selected' : '');
    button.append(glyph(j.role), group('job', group('line', el('strong', j.project), el('time', time(j.created))),
      group('line', el('small', (roleNames[j.role] || j.role) + ' · ' + j.id.slice(4,10)), badge(j))));
    button.onclick = () => { selected = j.id; render(); $('details').scrollTop = 0; };
    return button;
  }));
  const detail = $('details'), j = rows.get(selected);
  if (!j) {
    detail.replaceChildren(jobs.length ? empty('没有匹配的任务', '试试其他关键词或筛选条件。') :
      empty('等待任务', '通过共享 Broker 派发后，任务动态会自动显示在这里。'));
    return;
  }
  const title = group('title', el('h1',j.project), badge(j));
  const summary = group('summary', el('code', j.id), el('span',new Date(j.created).toLocaleString('zh-CN')));
  const metrics = group('metrics panel');
  for (const [symbol, label, value] of [['terminal','执行命令',j.commands], ['layers','输入 / 输出 Token',j.usage ? j.usage.inputTokens.toLocaleString() + ' / ' + j.usage.outputTokens.toLocaleString() : '—'], ['time','最后动态',j.updated ? time(j.updated) : '—']]) {
    metrics.append(group('metric',glyph(symbol),group('',el('small',label),el('strong',value))));
  }
  const route = group('fact',el('small','执行路由'),el('b',roleNames[j.role] || j.role),el('span',j.model || '待绑定','model'),el('code',j.effort || '默认强度','tag'));
  const speed = el('span',speeds[j.serviceTier] || '继承线程','tag speed');
  speed.title = '请求速度，实际处理速度取决于服务商';
  route.append(speed);
  if (j.tier) route.append(el('span',tiers[j.tier],'tag ' + j.tier));
  route.title = j.reused === undefined ? '历史记录' : (j.reused ? '复用线程' : '新建线程') + ' · ' + (j.workflow?.modelOverride ? '阶段指定模型' : j.routed ? '分级路由' : '角色默认值');
  route.append(el('small',route.title,'origin'));
  const facts = group('facts panel',route);
  if (j.workflow) {
    const f = j.workflow;
    facts.append(group('fact',el('small','开发流程'),el('b',f.name),el('span',stages[f.stage],'tag current'),
      el('span',f.maxReviews ? '审查 ' + f.reviews + ' / ' + f.maxReviews : '免审查'),el('span','修复 ' + f.fixes + ' / ' + f.maxFixes)));
  }
  if (j.plan.length) {
    const plan = group('segments');
    for (const step of j.plan) {
      const part = el('span',null,step.status);
      part.title = step.step + ' · ' + ({completed:'已完成',inProgress:'进行中',pending:'等待中'}[step.status]);
      plan.append(part);
    }
    facts.append(group('fact',el('small','执行计划'),plan,el('small',j.plan.filter(p=>p.status==='completed').length + ' / ' + j.plan.length + ' 已完成')));
  }
  const log = group('timeline',el('h2','执行动态'));
  if (!j.log.length) log.append(el('p',j.updated ? '等待新的动态' : '历史任务仅保留结果摘要。'));
  for (const item of [...j.log].reverse()) log.append(group('event',el('time',time(item.time)),el('span',item.label)));
  const activity = group('activity',log);
  if (j.files.length) {
    const files = group('files',el('h2','最近变更'));
    for (const file of j.files) files.append(group('file',icon('file'),el('code',file)));
    activity.append(files);
  }
  detail.replaceChildren(title,summary,metrics,facts,activity);
}
async function api(path, body) {
  const headers = { Authorization:"Bearer " + session };
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { headers, method:body ? "POST" : "GET", body:body && JSON.stringify(body) });
  if (!response.ok) throw new Error(String(response.status));
  return response;
}
function option(text, value) { return new Option(text, value); }
let catalog = new Map(), catalogRequested = false, modelBaseline, modelsEdited = false;
$('preferences').addEventListener('input', event => {
  if (event.target.closest('#roles,#routing')) modelsEdited = true;
});
const modelValues = () => [...new Set([...catalog.keys(), ...Object.values(config.roles).map(r => r.model),
  ...Object.values(config.tiers).map(t => t.model), ...config.workflows.profiles.flatMap(p => Object.values(p.models))].filter(Boolean))];
function modelPicker(id, label, value, inherit, changed) {
  const select = el('select'), input = el('input'), back = el('button','×');
  select.id = id;
  select.setAttribute('aria-label', label + '模型');
  input.setAttribute('aria-label', label + '自定义模型 ID');
  input.placeholder = '模型 ID';
  input.maxLength = 128;
  input.hidden = back.hidden = true;
  back.title = '返回模型列表';
  back.setAttribute('aria-label',back.title);
  const picker = group('picker',select,input,back);
  const refresh = () => {
    const current = select.value || value || '';
    const models = new Set(modelValues());
    if (current) models.add(current);
    select.replaceChildren(...[...models].map(m => option(m,m)));
    if (inherit) select.prepend(option('自动继承',''));
    select.add(option('自定义模型…','@custom'));
    select.value = current;
  };
  refresh();
  picker.refresh = refresh;
  picker.read = () => select.hidden ? input.value.trim() : select.value;
  select.onchange = () => {
    if (select.value === '@custom') {
      select.value = value || '';
      select.hidden = true;
      input.hidden = back.hidden = false;
      input.value = value || '';
      input.select();
    } else {
      value = select.value;
      changed(value);
    }
  };
  input.oninput = () => changed(input.value.trim());
  back.onclick = () => {
    select.hidden = false;
    input.hidden = back.hidden = true;
    changed(select.value);
    select.focus();
  };
  return picker;
}
function speedPicker(id, title, model, value, changed) {
  const select = el('select',null,'speedPicker');
  select.id = id;
  select.setAttribute('aria-label',title + '速度');
  select.refresh = () => {
    const modelId = model.read();
    const supported = modelId ? catalog.get(modelId) || [] : [...catalog.values()].flat();
    select.replaceChildren(option('继承',''),option('标准','default'));
    for (const speed of ['priority','ultrafast']) {
      if (supported.includes(speed)) select.add(option(speeds[speed],speed));
    }
    const unsupported = value && value !== 'default' && !supported.includes(value);
    if (unsupported) select.add(option(speeds[value] + ' ⚠',value));
    select.value = value || '';
    select.title = unsupported ? '模型目录未确认此速度，请重新读取模型或选择其他档位' : '标准会关闭加速，继承使用上一级设置';
    select.setAttribute('aria-invalid',String(!!unsupported && catalog.size > 0));
  };
  select.onchange = () => {
    value = select.value;
    select.refresh();
    changed(value);
  };
  select.refresh();
  return select;
}
const legacyEfforts = ['none','minimal','low','medium','high','xhigh'];
const effortCatalog = new Map();
function effortPicker(title, model, initial, tier) {
  const select = el('select',null,'effort');
  select.setAttribute('aria-label',title + '推理强度');
  let value = initial === null ? 'default' : initial ?? (tier ? '' : 'default');
  select.refresh = () => {
    const id = model.read();
    const levels = id ? effortCatalog.get(id) : [...new Set([...effortCatalog.values()].flat())];
    const supported = !id && !levels.length ? legacyEfforts : levels ?? legacyEfforts;
    select.replaceChildren();
    if (tier) select.add(option('继承角色',''));
    select.add(option('模型默认','default'));
    for (const level of supported) select.add(option(level,level));
    const invalid = value && value !== 'default' && !supported.includes(value);
    if (invalid) {
      const previous = option(value + ' ⚠',value);
      previous.disabled = true;
      select.add(previous);
    }
    select.value = value;
    select.setAttribute('aria-invalid',String(!!invalid));
    select.title = invalid ? '模型目录未确认此强度，请重新读取模型或选择其他强度' :
      !id ? '继承模型时，实际可用强度取决于角色和流程阶段' :
      !levels ? '缺少模型能力信息，显示常用强度' : '使用模型目录公布的强度';
  };
  select.onchange = () => { value = select.value; select.refresh(); preview(); };
  select.refresh();
  return select;
}
function fields(name, title, data, tier) {
  const id = (tier ? 'tier-' : 'role-') + name;
  const model = modelPicker(id + '-model',title,data.model,tier,() => { speed.refresh(); effort.refresh(); preview(); });
  const speed = speedPicker(id + '-speed',title,model,data.serviceTier,preview);
  const effort = effortPicker(title,model,data.reasoningEffort,tier);
  const row = group('row',group('rowName',glyph(name),el('strong',title)),model,effort,speed);
  row.id = id;
  return row;
}
function modelSettings(data) {
  return JSON.stringify([data.roles,data.adaptive,data.tiers]);
}
function fill(data) {
  modelsEdited = false;
  modelBaseline = modelSettings(data);
  const labels = () => group('labels',el('span'),el('span','模型'),el('span','推理强度'),el('span','速度'));
  $('roles').replaceChildren(labels(),...Object.entries(data.roles).map(([r, value]) => fields(r, roleNames[r] || r, value, false)));
  $('tiers').replaceChildren(labels(),...Object.entries(tiers).map(([t, label]) => fields(t, label, data.tiers[t] || {}, true)));
  $('adaptive').checked = data.adaptive;
  $('previewRole').replaceChildren(...Object.keys(data.roles).map(r => option(roleNames[r] || r,r)));
  $('previewTier').replaceChildren(option('未分级',''),...Object.entries(tiers).map(([id, title]) => option(title,id)));
  preview();
}
function readFields(id) {
  const row = $(id), effort = row.querySelector('.effort').value;
  return { model:row.querySelector('.picker').read() || undefined, serviceTier:$(id + '-speed').value || undefined,
    reasoningEffort:effort === 'default' ? null : effort || undefined };
}
function preview() {
  if (!$('previewRole').value) return;
  const r = readFields('role-' + $('previewRole').value);
  const t = $('adaptive').checked && $('previewTier').value ? readFields('tier-' + $('previewTier').value) : {};
  const effort = t.reasoningEffort === undefined ? r.reasoningEffort : t.reasoningEffort;
  const model = t.model || r.model;
  const speed = t.serviceTier || r.serviceTier;
  const invalid = speed && speed !== 'default' && catalog.size && !catalog.get(model)?.includes(speed);
  const unsupported = effort && effortCatalog.has(model) && !effortCatalog.get(model).includes(effort);
  $('resolved').textContent = [model || '未选择模型',effort || '模型默认',speeds[speed] || '继承线程'].join(' · ') +
    (unsupported ? '（模型不支持此推理强度）' : '') + (invalid ? '（模型未声明支持此速度）' : '');
}
for (const id of ['previewRole','previewTier','adaptive']) $(id).onchange = preview;
const validModel = id => /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(id);
const save = async changes => { config = await (await api('/settings',changes)).json(); };
$('saveModels').onclick = async () => {
  if (modelBaseline !== modelSettings(config)) return toast('其他窗口已修改配置，请刷新后重试');
  if ($('preferences').querySelector('.effort[aria-invalid=true]')) return toast('请检查带有警告的推理强度');
  if ($('preferences').querySelector('.speedPicker[aria-invalid=true]')) return toast('请检查带有警告的模型速度');
  const changes = [];
  for (const [role, previous] of Object.entries(config.roles)) {
    const {model, reasoningEffort:effort, serviceTier} = readFields('role-' + role);
    if (model === previous.model && effort === (previous.reasoningEffort ?? null) && serviceTier === previous.serviceTier) continue;
    if (!model || !validModel(model) || effort === undefined) return toast('请检查' + (roleNames[role] || role) + '的模型与推理强度');
    changes.push({ role,model,effort,serviceTier:serviceTier || 'inherit' });
  }
  const routing = Object.fromEntries(Object.keys(tiers).map(t => [t,readFields('tier-' + t)]));
  if (Object.values(routing).some(t => t.model && !validModel(t.model))) return toast('请检查分级模型 ID');
  const adaptive = $('adaptive').checked;
  if (adaptive !== config.adaptive || Object.entries(routing).some(([t,v]) => v.model !== config.tiers[t]?.model || v.serviceTier !== config.tiers[t]?.serviceTier || v.reasoningEffort !== config.tiers[t]?.reasoningEffort)) {
    changes.push({adaptive, tiers:routing});
  }
  if (!changes.length) {
    modelsEdited = false;
    return toast('配置没有变化');
  }
  let count = 0;
  $('preferences').inert = true;
  try {
    for (const change of changes) {
      await save(change);
      modelBaseline = modelSettings(config);
      count++;
    }
    const role = $('previewRole').value, tier = $('previewTier').value;
    fill(config);
    $('previewRole').value = role;
    $('previewTier').value = tier;
    preview();
    toast('模型与路由已保存');
  } catch { toast('已保存 ' + count + ' / ' + changes.length + ' 项，请检查连接后重试'); }
  finally { $('preferences').inert = false; }
};
async function loadRuntime() {
  let runtime;
  try { runtime = await (await api('/runtime')).json(); } catch { /* Keep model selection usable offline. */ }
  $('runtimeVersion').textContent = runtime ? 'Codex ' + (runtime.version || '版本未知') : '无法连接 Codex';
  $('protocolVersion').textContent = runtime ? '插件协议 ' + runtime.protocolVersion : '';
  $('executable').textContent = runtime?.command || '';
  const status = runtime?.compatibility;
  $('compatibility').dataset.status = status || 'unknown';
  $('compatibility').textContent = ({match:'版本一致',different:'版本不同 · 已连接',unknown:'版本未识别'})[status] || '';
}
async function loadCatalog(event) {
  void loadRuntime();
  const fromWorkflow = event?.currentTarget === $('flowCatalog');
  catalogRequested = true;
  $('catalog').disabled = $('flowCatalog').disabled = true;
  try {
    const models = await (await api('/models')).json();
    catalog = new Map(models.map(m => [m.model,m.serviceTiers || []]));
    effortCatalog.clear();
    for (const m of models) if (Array.isArray(m.efforts)) effortCatalog.set(m.model,m.efforts);
    for (const picker of document.querySelectorAll('.picker,.speedPicker,.effort')) picker.refresh();
    preview();
    $('catalogStatus').textContent = '已读取 ' + catalog.size + ' 个模型。标准关闭加速，继承沿用上一级速度。';
    if (fromWorkflow) toast('已读取 ' + catalog.size + ' 个模型');
  } catch { toast('无法读取模型目录，请检查 Codex 连接后点击读取模型'); }
  finally { $('catalog').disabled = $('flowCatalog').disabled = false; }
}
$('flowCatalog').onclick = $('catalog').onclick = loadCatalog;
$("query").oninput = render;
for (const button of document.querySelectorAll("[data-filter]")) button.onclick = () => {
  filter = button.dataset.filter;
  for (const other of document.querySelectorAll("[data-filter]")) other.classList.toggle("selected", other === button);
  render();
};
let draft, profile, originalFlows;
function flowOptions() {
  return draft.profiles.map(p => option(p.name || '未命名', p.id));
}
function markChanges() {
  $('dirty').hidden = JSON.stringify(draft) === originalFlows;
}
function drawStartup() {
  const prefs = draft.startup;
  const summary = [];
  for (const host of ['pi','agy']) {
    const pref = prefs[host];
    const ask = $('ask-' + host), select = $('default-' + host);
    ask.checked = pref.ask;
    select.replaceChildren(option('跟随全局',''),option('关闭流程','off'),option('按难度自动选择','auto'),...flowOptions());
    select.value = pref.selection ?? '';
    summary.push((host === 'pi' ? 'Pi' : 'AGY') + ' · ' + (pref.ask ? '新会话询问' : select.selectedOptions[0]?.textContent));
    ask.onchange = () => { pref.ask = ask.checked; drawStartup(); markChanges(); };
    select.onchange = () => {
      if (select.value) pref.selection = select.value;
      else delete pref.selection;
      drawStartup(); markChanges();
    };
  }
  $('startupSummary').textContent = summary.join('　/　');
  for (const key of ['restore','rememberProjects','showStatus']) {
    $(key).checked = prefs[key];
    $(key).onchange = () => { prefs[key] = $(key).checked; markChanges(); };
  }
}
function drawSelection() {
  drawStartup();
  $('selection').replaceChildren(option('关闭流程','off'),option('按难度自动选择','auto'),...draft.profiles.map(p=>option('固定 · ' + p.name,p.id)));
  $('selection').value = draft.selection;
  $('mapping').hidden = draft.selection !== 'auto';
  $('mapping').replaceChildren(...Object.entries(tiers).map(([tier, title]) => {
    const label = el('label',title,tier), select = el('select');
    select.replaceChildren(...flowOptions());
    select.value = draft.byTier[tier];
    select.onchange = () => {
      draft.byTier[tier] = select.value;
      editProfile(draft.profiles.find(p=>p.id === select.value));
    };
    label.append(select);
    return label;
  }));
  $('selectionNote').hidden = draft.selection === 'auto';
  $('selectionNote').textContent = draft.selection === 'off' ? '当前沿用原委派方式。选择自动或固定模式后保存即可启用。' : '新任务将使用固定模式，不区分难度。';
  $('profiles').replaceChildren(...draft.profiles.map(p => {
    const button = el('button');
    button.dataset.id = p.id;
    button.setAttribute('aria-pressed',String(p === profile));
    const summary = [p.researchFirst && '调研',p.maxReviews ? p.maxReviews + ' 轮审查' : '免审查',p.maxFixes && p.maxFixes + ' 轮修复'].filter(Boolean);
    button.append(el('strong',p.name || '未命名'),el('small',summary.join(' · ')));
    button.title = '模式 ID · ' + p.id;
    button.onclick = () => editProfile(p);
    return button;
  }));
  markChanges();
}
function flowPreview() {
  const review = $('reviewOn').checked;
  $('maxReviews').disabled = !review;
  $('maxReviews').placeholder = '—';
  if (!review) $('maxReviews').value = '';
  for (const button of document.querySelectorAll('[data-step]')) {
    const input = button.parentElement.querySelector('input');
    button.disabled = input.disabled || (button.dataset.step === '-1' && input.valueAsNumber <= Number(input.min));
  }
  for (const [stage, active] of [['review',review],['research',profile.researchFirst],['fix',profile.maxFixes]]) {
    const picker = $('model-' + stage).parentElement;
    for (const control of picker.children) control.disabled = !active;
    $('speed-' + stage).disabled = !active;
  }
  const steps = [profile.researchFirst && ['search','调研'],['dev','开发'],['verify','验证'],review && ['review','审查'],
    profile.maxFixes && ['fix','按需修复'],review && profile.maxFixes && ['refresh','复审'],['check','验收']].filter(Boolean);
  $('flowPreview').replaceChildren(...steps.map(([symbol,title])=>group('node',icon(symbol),el('span',title))));
  const warn = review && profile.maxFixes >= profile.maxReviews;
  $('flowHint').classList.toggle('warn',warn);
  $('flowHint').textContent = warn ? '修复后需要复审。建议将审查上限设为至少 ' + (profile.maxFixes + 1) + ' 轮。' :
    review ? '审查次数包含复审。没有阻断项即可验收。' : '跳过独立审查，仍需验证验收结果。';
}
function editProfile(p) {
  profile = p;
  drawSelection();
  $('flowName').value = p.name;
  $('deleteFlow').disabled = draft.profiles.length === 1;
  $('researchFirst').checked = p.researchFirst;
  $('reviewOn').checked = p.maxReviews > 0;
  $('maxReviews').value = p.maxReviews || '';
  $('maxReviews').dataset.previous = p.maxReviews || '';
  $('maxFixes').value = p.maxFixes;
  $('stageModels').replaceChildren(...Object.entries(stages).map(([stage,title]) => {
    const picker = modelPicker('model-' + stage,title,p.models[stage],true,value => {
      if (value) p.models[stage] = value;
      else delete p.models[stage];
      speed.refresh();
      markChanges();
    });
    const speed = speedPicker('speed-' + stage,title,picker,p.serviceTiers?.[stage],value => {
      if (value) (p.serviceTiers ??= {})[stage] = value;
      else if (p.serviceTiers) {
        delete p.serviceTiers[stage];
        if (!Object.keys(p.serviceTiers).length) delete p.serviceTiers;
      }
      markChanges();
    });
    return group('stage',el('small',title),picker,speed);
  }));
  flowPreview();
}
$('selection').onchange = () => {
  draft.selection = $('selection').value;
  editProfile(draft.profiles.find(p=>p.id === draft.selection) || profile);
};
$('inherit').onclick = () => { profile.models = {}; delete profile.serviceTiers; editProfile(profile); };
$('flowName').oninput = () => { profile.name = $('flowName').value.trim(); drawSelection(); };
for (const button of document.querySelectorAll('[data-step]')) button.onclick = () => {
  const input = button.parentElement.querySelector('input');
  input.stepUp(Number(button.dataset.step));
  input.dispatchEvent(new Event('input'));
};
for (const key of ['researchFirst','reviewOn','maxReviews','maxFixes']) $(key).oninput = () => {
  const count = $('maxReviews');
  if (key === 'reviewOn') {
    if ($('reviewOn').checked) count.value = count.dataset.previous || Math.max(1,profile.maxFixes + 1);
    else count.dataset.previous = count.value;
  }
  profile.researchFirst = $('researchFirst').checked;
  profile.maxReviews = $('reviewOn').checked ? $('maxReviews').valueAsNumber : 0;
  profile.maxFixes = $('maxFixes').valueAsNumber;
  drawSelection();
  flowPreview();
};
for (const key of ['maxReviews','maxFixes']) $(key).onchange = () => {
  if (!$(key).validity.valid || !$(key).value) {
    $(key).value = $(key).min;
    $(key).dispatchEvent(new Event('input'));
  }
};
$("newFlow").onclick = $("copyFlow").onclick = event => {
  const p = event.currentTarget === $("copyFlow") ? { ...structuredClone(profile), name:(profile.name.slice(0,60) + " 副本") } :
    { name:"新模式", researchFirst:false, maxReviews:2, maxFixes:1, models:{} };
  p.id = crypto.randomUUID();
  draft.profiles.push(p);
  editProfile(p);
  $("flowName").select();
};
$("deleteFlow").onclick = () => {
  if ([draft.selection,draft.startup.pi.selection,draft.startup.agy.selection,...Object.values(draft.byTier)].includes(profile.id)) return toast("该模式仍被引用，请先调整默认流程或难度映射");
  draft.profiles = draft.profiles.filter(p => p !== profile);
  editProfile(draft.profiles[0]);
};
$("saveFlows").onclick = async () => {
  if (originalFlows !== JSON.stringify(config.workflows)) return toast("其他窗口已修改流程，请刷新页面后重试");
  for (const p of draft.profiles) {
    for (const [stage,speed] of Object.entries(p.serviceTiers || {})) {
      if (catalog.size && p.models[stage] && speed !== 'default' && !catalog.get(p.models[stage])?.includes(speed)) {
        editProfile(p);
        return toast('请检查' + stages[stage] + '阶段的速度');
      }
    }
    if (!p.name || ![p.maxReviews, p.maxFixes].every(n => Number.isSafeInteger(n) && n >= 0) ||
        (p === profile && $("reviewOn").checked && !p.maxReviews)) return toast("请检查模式名称与轮数，启用审查时至少 1 轮");
  }
  $('flows').inert = true;
  try {
    await save({ workflows:draft });
    originalFlows = JSON.stringify(config.workflows);
    markChanges();
    toast('已保存，新任务将使用此流程配置');
  } catch { toast('保存失败，请检查模型 ID、轮数和 Broker 连接'); }
  finally { $('flows').inert = false; }
};
const panels = { tasks:"workspace", models:"preferences", workflows:"flows" };
for (const id of Object.keys(panels)) $(id).onclick = () => {
  if (id !== "tasks" && !config) return toast("正在等待 Broker 配置");
  for (const [tab, panel] of Object.entries(panels)) {
    $(tab).classList.toggle("selected", tab === id);
    $(panel).hidden = tab !== id;
  }
  if (id !== "tasks" && !catalogRequested) void loadCatalog();
  if (id === "models" && !modelBaseline) fill(config);
  if (id === "tasks") render();
  if (id === "workflows" && (!draft || JSON.stringify(draft) === originalFlows)) {
    draft = structuredClone(config.workflows);
    originalFlows = JSON.stringify(draft);
    editProfile(draft.profiles.find(p => p.id === (profile?.id || draft.selection)) || draft.profiles[0]);
  }
};
function update(data) {
  if (data.settings) {
    config = data.settings;
    if (modelBaseline && !modelsEdited && modelBaseline !== modelSettings(config)) fill(config);
    if (draft && !$('flows').hidden && JSON.stringify(draft) === originalFlows && originalFlows !== JSON.stringify(config.workflows)) {
      draft = structuredClone(config.workflows);
      originalFlows = JSON.stringify(draft);
      editProfile(draft.profiles.find(p => p.id === profile.id) || draft.profiles[0]);
    }
  }
  if (data.jobs) {
    rows.clear();
    for (const j of data.jobs) rows.set(j.id, j);
  }
  if (data.job) rows.set(data.job.id, data.job);
  if (data.jobs || data.job) render();
}
async function connect() {
  try {
    const response = await api("/events");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    $("link").textContent = "Broker 在线";
    $("link").className = "badge online";
    $("notice").hidden = true;
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const frames = buffer.split("\n\n");
      buffer = frames.pop();
      for (const frame of frames) if (frame.startsWith("data: ")) update(JSON.parse(frame.slice(6)));
    }
  } catch { /* Retain the last snapshot and offer explicit reconnect. */ }
  $("link").textContent = "连接已断开";
  $("link").className = "badge offline";
  const retry = el("button", "重新连接");
  retry.onclick = () => { retry.disabled = true; connect(); };
  $("notice").replaceChildren("当前为上次快照。Broker 重启后请重新打开面板。 ", retry);
  $("notice").hidden = false;
}
connect();
