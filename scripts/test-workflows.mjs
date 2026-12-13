import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBrokerServer } from "../dist/broker.js";
import { callToolViaBroker } from "../dist/broker-client.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "flow-"));
const cwd = path.join(dir, "工程 1");
mkdirSync(cwd);
const transcript = path.join(dir, 'trace.jsonl');
const requests = method => readFileSync(transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(r => r.direction === 'in' && r.message.method === method).map(r => r.message.params);
delete process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET;
Object.assign(process.env, {
  CODEX_ORCHESTRATOR_DATA_DIR:dir, CODEX_APP_SERVER_CMD:process.execPath,
  CODEX_APP_SERVER_ARGS:JSON.stringify([fileURLToPath(new URL("mock-app-server.mjs", import.meta.url))]),
  CODEX_ORCH_MOCK_OPTIONS:JSON.stringify({ cwd, transcript, commandEvidence:"npm test", reviewText:"## Verdict\nNO_VERIFIED_BLOCKERS" }),
});
let broker = await startBrokerServer();
const call = async (name, args, error) => {
  const reply = await callToolViaBroker(broker.socketPath, name, { conversation_id:"workflow", ...args });
  assert.equal(reply.isError, !!error, JSON.stringify(reply.body));
  if (error) assert.equal(reply.body.code, error, JSON.stringify(reply.body));
  return reply.body;
};
const session = (action, args, error) => call("codex_session", { action, ...args }, error);
const save = (workflows, error) => call("codex_config", { action:"set_workflows", workflows }, error);
const register = (task_id, args, error) => session("set_contract", { task_id, version:1, cwd, goal:"开发", acceptance:["tests"], ...args }, error);
const turn = (ref, purpose, extra, error) => call("codex_turn", { contract_ref:ref, purpose, role:purpose === "research" ? "research" : "dev",
  prompt:JSON.stringify({ task_version:ref.task_id + " v" + ref.version, outcome:"COMPLETED", verification:[{ criterion:"tests", status:"passed", command:"npm test" }] }), ...extra }, error);
const review = (ref, request_id, error) => call("codex_review", { contract_ref:ref, request_id, target_type:"custom", instructions:"Check" }, error);
const complete = async (dev, rev, error) => {
  const scope = await session("verify_scope", { mark_verified:true });
  return session("update_task", { phase:"completed", implementation_job_id:dev.job_id, review_job_id:rev?.job_id, target_fingerprint:scope.currentFingerprint }, error);
};
const status = async () => (await session("status")).managed.workflow;
try {
  const setSpeed = (role,service_tier,error) => call('codex_config',{action:'set_role', role, service_tier},error);
  const plain = () => call('codex_turn',{conversation_id:'standalone',cwd,prompt:'test'});
  const plainReview = error => call('codex_review',{conversation_id:'standalone',cwd,target_type:'custom',instructions:'test'},error);
  await call('codex_config',{action:'set_role', role:'dev', reasoning_effort:'persistent'});
  await call('codex_turn',{conversation_id:'unsupported',cwd,prompt:'test'},'UNSUPPORTED_REASONING_EFFORT');
  assert.equal(requests('thread/start').length,0);
  await call('codex_config',{action:'set_role', role:'dev', reasoning_effort:'ultra'});
  await setSpeed('dev','turbo','INVALID_ARGUMENT');
  await setSpeed('dev','priority');
  const fast = await plain();
  assert.equal(fast.serviceTier,'priority');
  assert.equal(requests('turn/start')[0].effort,'ultra');
  await call('codex_config',{action:'set_role', role:'dev', reasoning_effort:'xhigh'});
  await setSpeed('dev','default');
  assert.equal((await plain()).threadId,fast.threadId);
  await setSpeed('dev','inherit');
  assert.equal((await plain()).threadId,fast.threadId);
  assert.deepEqual(requests('turn/start').map(p => p.serviceTierForTurn),['priority','default',undefined]);
  assert.ok(requests('turn/start').every(p => !('serviceTier' in p)));
  assert.ok(!('serviceTierForTurn' in requests('turn/start').at(-1)));
  assert.ok(!('serviceTier' in requests('thread/start')[0]));
  await setSpeed('review','ultrafast');
  await plainReview('UNSUPPORTED_SERVICE_TIER');
  assert.equal(requests('review/start').length,0);
  await setSpeed('review','priority');
  const fastReview = await plainReview();
  assert.equal(requests('thread/start').at(-1).serviceTier,'priority');
  assert.equal((await plainReview()).threadId,fastReview.threadId);
  await broker.close();
  broker = await startBrokerServer();
  assert.equal((await plainReview()).threadId,fastReview.threadId);
  assert.equal(requests('thread/resume').at(-1).serviceTier,'priority');
  await setSpeed('review','default');
  assert.notEqual((await plainReview()).threadId,fastReview.threadId);
  assert.equal(requests('thread/start').at(-1).serviceTier,'default');
  await setSpeed('review','inherit');
  await plainReview();
  assert.ok(!('serviceTier' in requests('thread/start').at(-1)));
  assert.ok(requests('review/start').every(p => !('serviceTierForTurn' in p) && !('serviceTier' in p)));
  await setSpeed('dev','default');
  await call('codex_config',{action:'set_experimental',adaptive_model_routing:true,routing_tiers:{complex:{serviceTier:'priority'}}});
  const flows = (await session("status")).workflows;
  assert.equal(flows.selection, "off");
  const custom = { id:"custom", name:"双审查", researchFirst:true, maxReviews:2, maxFixes:1,
    models:{ research:"gpt-6.2-astra", implement:"gpt-6.2-sol", fix:"gpt-6.2-astra", review:"gpt-6.2-astra" },
    serviceTiers:{ implement:'ultrafast', review:'default' } };
  flows.selection = "auto";
  flows.profiles.push(custom);
  flows.byTier.complex = custom.id;
  for (const invalid of [{ ...flows, selection:"missing" }, { ...flows, profiles:[...flows.profiles, custom] },
    { ...flows, byTier:{ ...flows.byTier, normal:"gone" } }, { ...flows, sandbox:"read-only" }]) await save(invalid, "INVALID_ARGUMENT");
  for (const bad of [{ maxReviews:-1 }, { maxFixes:1.5 }, { serviceTiers:{review:'turbo'} }, { serviceTiers:{other:'default'} }, { models:{ fix:"bad id" } }, { models:{ sandbox:"x" } }]) {
    await save({ ...flows, profiles:flows.profiles.map(p => p === custom ? { ...p, ...bad } : p) }, "INVALID_ARGUMENT");
  }
  await save(flows);
  await call("codex_turn", { prompt:"no contract", cwd }, "CONTRACT_REQUIRED");
  await register("conflict", { review_required:false }, "INVALID_ARGUMENT");
  const simple = await register("small", { expected_scope:["README.md"] });
  assert.equal(simple.workflow.id, "quick");
  const dev = await turn(simple.contract_ref, "implement");
  await review(simple.contract_ref, "skip", "WORKFLOW_REVIEW_LIMIT");
  assert.equal((await complete(dev)).phase, "completed");
  assert.equal((await register("medium")).workflow.id, "standard");
  const args = { goal:"处理并发更新" };
  const heavy = await register("heavy", args);
  const ref = heavy.contract_ref;
  assert.equal(heavy.workflow.source, "estimated");
  assert.equal(heavy.workflow.next, "research");
  flows.profiles.pop();
  flows.byTier.complex = "careful";
  flows.selection = "quick";
  await save(flows);
  assert.deepEqual((await register("heavy", args)).contract_ref, ref);
  await session("update_task", { risk_tier:"simple" }, "CONTRACT_VERSION_CONFLICT");
  await turn(ref, "implement", {}, "WORKFLOW_STAGE_INVALID");
  assert.equal((await turn(ref, "research")).model, custom.models.research);
  assert.equal((await status()).next, "implement");
  const impl = await turn(ref, "implement");
  assert.equal(impl.model, custom.models.implement);
  assert.equal(requests('turn/start').at(-1).serviceTierForTurn,'ultrafast');
  assert.equal((await status()).next, "review");
  await complete(impl, undefined, "EVIDENCE_REQUIRED");
  const rev = await review(ref, "rev1");
  assert.equal(rev.model, custom.models.review);
  assert.equal(requests('thread/start').at(-1).serviceTier,'default');
  assert.equal((await review(ref, "rev1")).job_id, rev.job_id);
  const afterReview = await status();
  assert.equal(afterReview.reviews, 1);
  await session("set_workflow", { workflow_id:"off", confirm_workflow:true });
  assert.deepEqual(await status(), afterReview);
  const adjudicate = closed => session("adjudicate", { contract_version:1, findings:[{ finding_id:"F1", decision:"ACCEPT", rationale:"verified", evidence_ref:"npm test passed", source_job_id:rev.job_id, closed }] });
  await adjudicate(false);
  assert.equal((await status()).next, "confirm_fix");
  await turn(ref, undefined, {}, "WORKFLOW_STAGE_INVALID");
  await turn(ref, "fix", { accepted_finding_ids:["missing"] }, "INVALID_FINDING_ADJUDICATION");
  const fix = await turn(ref, "fix", { accepted_finding_ids:["F1"] });
  assert.equal(fix.model, custom.models.fix);
  assert.equal(requests('turn/start').at(-1).serviceTierForTurn,'priority');
  assert.notEqual(impl.threadId, fix.threadId);
  const afterFix = await status();
  assert.equal(afterFix.fixes, 1);
  await session("set_workflow", { workflow_id:"quick", confirm_workflow:true });
  assert.deepEqual(await status(), afterFix);
  await turn(ref, "fix", { accepted_finding_ids:["F1"] }, "WORKFLOW_FIX_LIMIT");
  await adjudicate(true);
  await complete(fix, rev, "EVIDENCE_REQUIRED");
  const final = await review(ref, "rev2");
  assert.equal(final.threadId, rev.threadId);
  await review(ref, "rev3", "WORKFLOW_REVIEW_LIMIT");
  assert.equal((await status()).next, "verify_scope");
  assert.equal((await complete(fix, final)).phase, "completed");
  const newer = await register("heavy", { ...args, version:2, supersedes_version:1, supersedes_note:"New scope" });
  assert.equal(newer.workflow.id, "quick");
  assert.equal(newer.workflow.reviews, 0);
  await session("set_workflow", { workflow_id:"auto", confirm_workflow:true });
  assert.equal((await register("explicit", { workflow_id:"auto", risk_tier:"complex" })).workflow.id, "careful");
  console.log("PASS workflow selection, stage gates, models, immutable contracts, idempotency, review/fix limits and completion");
} finally {
  await broker.close();
  rmSync(dir, { recursive:true, force:true });
}
