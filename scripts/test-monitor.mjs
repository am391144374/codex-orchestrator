import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brokerRequest, callToolViaBroker, ensureBroker } from "../dist/broker-client.js";
import { codexRuntimeInfo } from "../dist/app-server-transport.js";
import { resolveBrokerSocketPath } from "../dist/broker.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "monitor-"));
const control = path.join(dir, "control");
const workspace = path.join(dir, "project");
mkdirSync(workspace);
writeFileSync(control, "");
delete process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET;
Object.assign(process.env, {
  CODEX_ORCHESTRATOR_DATA_DIR: dir, CODEX_ORCHESTRATOR_EVENT_DIR: path.join(dir, "output"),
  CODEX_APP_SERVER_CMD: process.execPath,
  CODEX_APP_SERVER_ARGS: JSON.stringify([fileURLToPath(new URL("./mock-app-server.mjs", import.meta.url))]),
  CODEX_ORCH_MOCK_OPTIONS: JSON.stringify({ name:"monitor", control, cwd:workspace, faults:{ "turn/start":"hold" } }),
});
const socket = resolveBrokerSocketPath();
const call = async (name, args) => {
  const reply = await callToolViaBroker(socket, name, args);
  assert.equal(reply.isError, false, JSON.stringify(reply.body));
  return reply.body;
};
const controlFrame = obj => appendFileSync(control, JSON.stringify(obj) + "\n");
let reader;
try {
  await Promise.all([ensureBroker(socket), ensureBroker(socket)]);
  const { url } = await brokerRequest(socket, "monitor/open");
  const { origin, hash } = new URL(url);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:/);
  const headers = { Authorization:"Bearer " + hash.slice(1) };
  assert.equal((await fetch(origin + "/events")).status, 401);
  assert.equal((await fetch(origin + "/runtime")).status, 401);
  const runtime = await (await fetch(origin + "/runtime", {headers})).json();
  assert.deepEqual(runtime, {command:process.execPath, version:"0.177.4",protocolVersion:"0.177.4",compatibility:"match"});
  assert.equal(codexRuntimeInfo("codex", "codex-orchestrator/0.177.3 (client 0.177.4)").compatibility, "different");
  assert.equal(codexRuntimeInfo("codex", "codex-orchestrator/0.178.0-alpha.3 (test)").version, "0.178.0-alpha.3");
  assert.equal(codexRuntimeInfo("codex", "unknown (codex-orchestrator; 0.1.1)").compatibility, "unknown");
  assert.equal((await fetch(origin + "/models", { headers:{ ...headers, Origin:"https://other.invalid" } })).status, 403);
  const save = (input, source = origin) => fetch(origin + "/settings", {
    method:"POST", headers:{ ...headers, "Content-Type":"application/json", Origin:source }, body:JSON.stringify(input),
  });
  assert.equal((await save({}, "https://other.invalid")).status, 403);
  assert.equal((await save({ role:"new", model:"anything", effort:"high" })).status, 400);
  assert.equal((await save({ action:"set_auto_approve", auto_approve_non_high_risk:true })).status, 400);
  const events = await fetch(origin + "/events", { headers, signal: AbortSignal.timeout(15000) });
  reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function next(predicate) {
    while (true) {
      const split = buffer.indexOf("\n\n");
      if (split >= 0) {
        const record = buffer.slice(6, split);
        buffer = buffer.slice(split + 2);
        assert.doesNotMatch(record, /sensitive-test|private-argument|danger-full-access/);
        const data = JSON.parse(record);
        if (predicate(data)) return data;
      } else {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        buffer += value;
      }
    }
  }
  const initial = await next(d => d.jobs);
  assert.deepEqual(initial.jobs, []);
  const catalog = await (await fetch(origin + "/models", { headers })).json();
  assert.equal(catalog.length, 2);
  assert.deepEqual(catalog[0].serviceTiers,["priority","ultrafast"]);
  assert.deepEqual(catalog[1].serviceTiers,["priority"]);
  const role = { role:"dev", model:catalog[0].model, effort:"high", serviceTier:"priority", sandbox:"read-only" };
  assert.equal((await save({ ...role, serviceTier:"turbo" })).status, 400);
  assert.equal((await save({ ...role, effort:"persistent" })).status, 400);
  assert.equal((await save({ ...role, effort:null })).status, 200);
  assert.equal(JSON.parse(readFileSync(path.join(dir, "config.json"))).roles.dev.reasoningEffort, null);
  assert.equal((await save({ ...role, effort:"ultra" })).status, 200);
  assert.equal((await save(role)).status, 200);
  const tiers = { simple:{}, normal:{}, complex:{ model:catalog[1].model, reasoningEffort:"high", serviceTier:"default" } };
  assert.equal((await save({adaptive:true, tiers:{...tiers,normal:{model:catalog[0].model,reasoningEffort:"persistent"}}})).status, 400);
  assert.equal((await save({ adaptive:true, tiers })).status, 200);
  const disk = JSON.parse(readFileSync(path.join(dir, "config.json")));
  assert.equal(disk.roles.dev.sandbox, "danger-full-access");
  assert.equal(disk.experimental.adaptiveModelRouting, true);
  const conversation_id = "monitor-fixture";
  const turn = await call("codex_turn", { conversation_id, role:"dev", prompt:"sensitive-test", cwd:workspace, risk_tier:"complex", async:true });
  const running = await next(d => d.job?.status === "running");
  assert.equal(running.job.model, catalog[1].model);
  assert.equal(running.job.routed, true);
  assert.equal(running.job.serviceTier, "default");
  const { threadId, turnId } = turn;
  const frame = (method, detail) => ({ jsonrpc:"2.0", method, params:{ threadId, turnId, ...detail } });
  const item = { id:"cmd-1", type:"commandExecution", command:"git private-argument", status:"completed", exitCode:0 };
  controlFrame({ action:"frames", messages:[
    frame("turn/plan/updated", { plan:[{ step:"sensitive-test", status:"inProgress" }] }),
    frame("item/started", { item }), frame("item/completed", { item }),
  ] });
  const progress = await next(d => d.job?.commands === 1);
  assert.equal(progress.job.plan[0].status, "inProgress");
  controlFrame({ action:"question", threadId, turnId, label:"test-choice", requestId:99 });
  await next(d => d.job?.status === "awaiting_interaction");
  const pending = await call("codex_session", { conversation_id, action:"status" });
  await call("codex_reply", { conversation_id, interaction_id:pending.pendingInteractions[0].interactionId,
    response:{ answers:{ "test-choice":"方案 A" } }, async:true });
  await next(d => d.job?.status === "running");
  controlFrame({ action:"complete", threadId, turnId, text:"sensitive-test" });
  await next(d => d.job?.status === "completed");
  const workflows = initial.settings.workflows;
  assert.equal(workflows.selection, "off");
  assert.equal((await save({ workflows:{ ...workflows, selection:"absent" } })).status, 400);
  assert.equal(workflows.startup.pi.ask,true);
  assert.equal((await save({ workflows:{ ...workflows, startup:{...workflows.startup,agy:{ask:false,selection:'absent'}} } })).status,400);
  workflows.selection = "auto";
  assert.equal((await save({ workflows })).status, 200);
  const registered = await call("codex_session", { conversation_id, action:"set_contract", task_id:"sample", version:1,
    goal:"small docs", acceptance:["documented"], expected_scope:["docs.md"] });
  const managed = await call("codex_turn", { conversation_id, contract_ref:registered.contract_ref, purpose:"implement", prompt:"sensitive-test", async:true });
  const activity = await next(d => d.job?.id === managed.job_id && d.job.status === "running");
  assert.equal(activity.job.workflow.name, "快速交付");
  assert.equal(activity.job.serviceTier, "priority");
  controlFrame({ action:"complete", threadId:managed.threadId, turnId:managed.turnId, text:"sensitive-test" });
  await next(d => d.job?.id === managed.job_id && d.job.status === "completed");
  if (process.env.MONITOR_BROWSER_TEST) {
    const playwright = await import(process.env.MONITOR_BROWSER_TEST);
    const browser = await playwright.chromium.launch({ channel:"chrome", headless:true });
    try {
      const page = await browser.newPage({ viewport:{ width:1160, height:760 } });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.setDefaultTimeout(5000);
      await page.goto(url, { waitUntil:"domcontentloaded" });
      await page.locator("#details .completed").waitFor();
      await page.click("#models");
      await page.click("#catalog");
      await page.getByText("已读取 2 个模型", { exact:false }).waitFor();
      await page.getByText("版本一致").waitFor();
      assert.ok((await page.textContent('#runtime')).includes('Codex 0.177.4'));
      assert.equal(await page.textContent('#executable'),process.execPath);
      assert.equal(await page.locator('#role-dev .effort option[value="persistent"]').count(),0);
      await page.selectOption("#role-review .effort", "persistent");
      await page.selectOption("#role-review-model", catalog[0].model);
      assert.equal(await page.getAttribute('#role-review .effort','aria-invalid'),'true');
      await page.click('#saveModels');
      await page.getByText('请检查带有警告的推理强度').waitFor();
      await page.selectOption("#role-review .effort", "ultra");
      await page.selectOption("#role-dev .effort", "max");
      await page.selectOption("#role-review-speed", "priority");
      assert.equal(await page.locator('#tier-complex-speed option[value="ultrafast"]').count(),0);
      await page.selectOption("#role-dev-speed", "");
      await page.selectOption("#previewTier", "complex");
      assert.ok((await page.textContent("#resolved")).includes(catalog[1].model));
      await page.selectOption("#tier-complex .effort", "persistent");
      assert.match(await page.textContent('#resolved'),/persistent/);
      await page.selectOption("#tier-complex-model", "@custom");
      await page.fill("#tier-complex input", "example/custom-model");
      assert.match(await page.textContent("#resolved"), /example\/custom-model/);
      await page.click("#tier-complex .picker button");
      await page.selectOption("#tier-complex-model", catalog[0].model);
      await page.selectOption("#tier-complex .effort", "ultra");
      await page.selectOption("#tier-complex-speed", "ultrafast");
      assert.match(await page.textContent("#resolved"), /UltraFast/);
      await page.click("#tasks");
      await page.click("#models");
      assert.equal(await page.inputValue("#tier-complex-model"), catalog[0].model);
      await page.click("#saveModels");
      await page.getByText("模型与路由已保存").waitFor();
      await page.reload({ waitUntil:"domcontentloaded" });
      await page.locator("#details .completed").waitFor();
      await page.click("#models");
      assert.equal(await page.inputValue("#role-review-model"), catalog[0].model);
      assert.equal(await page.inputValue("#role-review-speed"), "priority");
      await page.getByText("已读取 2 个模型", { exact:false }).waitFor();
      assert.equal(await page.inputValue('#role-dev .effort'),'max');
      assert.equal(await page.inputValue('#role-review .effort'),'ultra');
      assert.equal(await page.inputValue('#tier-complex .effort'),'ultra');
      assert.equal(await page.inputValue("#role-dev-speed"), "");
      assert.equal(await page.inputValue("#tier-complex-speed"), "ultrafast");
      assert.equal(await page.inputValue("#tier-complex-model"), catalog[0].model);
      for (const width of [1160,760,390]) {
        await page.setViewportSize({ width, height:760 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await page.click("#tasks");
      assert.match(await page.textContent("#details"), /快速交付/);
      await page.click("#workflows");
      assert.equal(await page.inputValue("#selection"), "auto");
      await page.click('#startup summary');
      await page.uncheck('#ask-pi');
      await page.selectOption('#default-pi','standard');
      await page.selectOption('#default-agy','auto');
      await page.uncheck('#showStatus');
      await page.click("#newFlow");
      await page.fill("#flowName", "定制开发");
      await page.check("#researchFirst");
      await page.fill("#maxReviews", "3");
      await page.getByLabel("增加审查轮数").click();
      await page.fill("#maxFixes", "4");
      await page.getByLabel("减少修复轮数").click();
      await page.selectOption("#model-fix", catalog[0].model);
      await page.selectOption("#speed-fix", "ultrafast");
      await page.click("#inherit");
      assert.equal(await page.inputValue("#speed-fix"), "");
      await page.selectOption("#speed-implement", "default");
      assert.equal(await page.inputValue("#model-fix"), "");
      await page.selectOption("#model-fix", "@custom");
      await page.fill("#stageModels .picker input:visible", "team/custom");
      await page.uncheck("#reviewOn");
      assert.ok(await page.isDisabled("#maxReviews"));
      assert.equal(await page.inputValue("#maxReviews"), "");
      await page.check("#reviewOn");
      assert.equal(await page.inputValue("#maxReviews"), "4");
      const id = await page.getAttribute('#profiles [aria-pressed="true"]', "data-id");
      await page.locator("#mapping select").nth(1).selectOption(id);
      await page.click("#copyFlow");
      await page.click("#deleteFlow");
      await Promise.all([page.waitForResponse(r => r.url().endsWith("/settings") && r.status() === 200), page.click("#saveFlows")]);
      await page.reload({ waitUntil:"domcontentloaded" });
      await page.locator("#details .completed").waitFor();
      await page.click("#workflows");
      assert.equal(await page.locator("#mapping select").nth(1).inputValue(), id);
      await page.click('#startup summary');
      assert.equal(await page.isChecked('#ask-pi'),false);
      assert.equal(await page.isChecked('#ask-agy'),true);
      assert.equal(await page.isChecked('#showStatus'),false);
      assert.equal(await page.inputValue('#default-pi'),'standard');
      assert.equal(await page.inputValue('#default-agy'),'auto');
      await page.click('#profiles [data-id="' + id + '"]');
      assert.equal(await page.inputValue("#flowName"), "定制开发");
      assert.equal(await page.inputValue("#maxReviews"), "4");
      assert.equal(await page.inputValue("#maxFixes"), "3");
      assert.equal(await page.inputValue("#model-fix"), "team/custom");
      assert.equal(await page.inputValue("#speed-implement"), "default");
      assert.ok(await page.isChecked("#researchFirst"));
      for (const width of [1160,760,390]) {
        await page.setViewportSize({ width, height:760 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      const peer = await browser.newPage();
      try {
        await peer.goto(url, { waitUntil:"domcontentloaded" });
        await peer.locator("#details .completed").waitFor();
        await peer.click("#workflows");
        await page.fill("#flowName", "本地草稿");
        await peer.selectOption("#selection", "off");
        await peer.click("#saveFlows");
        await peer.getByText("已保存，新任务将使用此流程配置").waitFor();
        assert.equal(await page.inputValue("#flowName"), "本地草稿");
        await page.click("#saveFlows");
        await page.getByText("其他窗口已修改流程", { exact:false }).waitFor();
      } finally { await peer.close(); }
      assert.deepEqual(errors, []);
      console.log("PASS browser navigation, save, preview, reload, responsive widths");
    } finally { await browser.close(); }
  }
  console.log("PASS monitor authentication, settings isolation, shared broker, routed turn, SSE progress, approval, completion");
} finally {
  await reader?.cancel().catch(() => {});
  await brokerRequest(socket, "broker/shutdown", {}, 1500).catch(() => {});
  rmSync(dir, { recursive:true, force:true });
}
