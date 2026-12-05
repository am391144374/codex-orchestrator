import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { CodexAppServerClient } from "../dist/app-server-client.js";
import { AppServerTransport, OrchestratorError } from "../dist/app-server-transport.js";
import { loadConfig, loadState } from "../dist/config.js";
import { isPathWithinRoot } from "../dist/filesystem-path.js";
import { evaluateHook } from "../dist/hook-guard.js";
import { JobStore, payloadHash } from "../dist/job-store.js";
import { handleToolCall } from "../dist/mcp-server.js";

const conversationId = "offline-recovery";
const threadId = "verified-thread";
const sourceUuid = "01900000-0000-7000-8000-000000000abc";
const forkedThreadId = "01900000-0000-7000-8000-000000000abd";
const attachedThreadId = "verified-attach";
const turnId = "verified-turn";
const requestId = "same-submission";
const storageFault = () => new OrchestratorError("STORAGE_UNAVAILABLE", "Injected snapshot write failure", true);
const ioFault = () => Object.assign(new Error("Injected filesystem acknowledgement failure"), { code: "EIO" });
const terminal = (status = "completed") => ({
  id: turnId, status, error: null, items: [{ id: "final", type: "agentMessage", text: "Verified terminal text" }],
});
const rejected = (promise, code, check = () => true) => assert.rejects(promise, (error) => error.code === code && check(error));

function replaceFs(name, replacement) {
  const original = fs[name];
  fs[name] = replacement(original);
  syncBuiltinESMExports();
  return () => {
    fs[name] = original;
    syncBuiltinESMExports();
  };
}

function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

async function until(check, label) {
  const deadline = performance.now() + 1500;
  do {
    const value = check();
    if (value) return value;
    await nextTick();
  } while (performance.now() < deadline);
  assert.fail("Timed out waiting for " + label);
}

async function fixture(run) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "codex-orch-storage-fault-")));
  const data = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  const prior = process.env.CODEX_ORCHESTRATOR_DATA_DIR;
  fs.mkdirSync(data);
  fs.mkdirSync(workspace);
  process.env.CODEX_ORCHESTRATOR_DATA_DIR = data;
  const client = new CodexAppServerClient();
  const calls = [];
  const replies = [];
  const plan = { response: terminal(), onSteer: undefined, rejectReply: false };
  const removeFaults = [];
  const pendingCalls = [];
  const deliver = (message) => client.handleMessage(transport, message);
  const close = () => client.connectionLost(transport.generation, new OrchestratorError("TRANSPORT_LOST", "Injected disconnect"));
  const complete = (status) => deliver({ method: "turn/completed", params: { threadId, turn: terminal(status) } });
  const bindingResponse = (id, params) => ({
    cwd: params.cwd ?? workspace, model: params.model ?? "gpt-6.2-sol", approvalPolicy: params.approvalPolicy ?? "untrusted",
    sandbox: { type: "dangerFullAccess" }, reasoningEffort: "xhigh", runtimeWorkspaceRoots: [],
    thread: { id, cwd: params.cwd ?? workspace, status: { type: "idle" } },
  });
  const transport = {
    generation: 1,
    async request(method, params, options) {
      calls.push(method);
      if (plan.beforeRequest) await plan.beforeRequest(method, params);
      if (method === "thread/start") {
        const response = bindingResponse(plan.newThreadId ?? threadId, params);
        return plan.onThreadStart ? plan.onThreadStart(response) : response;
      }
      if (method === "thread/fork") return plan.onFork ? plan.onFork(method, params, options) :
        { ...bindingResponse(forkedThreadId, params), ...plan.forkMetadata };
      if (method === "thread/read" || method === "thread/resume") {
        const response = bindingResponse(params.threadId, params);
        return plan.onThreadMetadata ? plan.onThreadMetadata(response, method) : response;
      }
      if (method === "turn/start") return plan.onTurn ? plan.onTurn(method, params, options) : { turn: plan.response };
      if (method === "review/start") return plan.onReview(method, params, options);
      if (method === "turn/interrupt") { complete("interrupted"); return {}; }
      if (method === "turn/steer") return plan.onSteer(method, params, options);
      assert.fail("Unexpected App Server request " + method);
    },
    async send(message, _deadline, canWrite) {
      assert.ok(!canWrite || canWrite());
      if (plan.rejectReply) throw new OrchestratorError("RPC_TIMEOUT", "Unsent reply", true).beforeWrite();
      replies.push(message);
      complete("completed");
    },
    async close() { close(); },
  };
  client.transport = transport;
  client.startup = Promise.resolve(transport);
  const state = () => loadState(); // Inspect visible snapshots without asking the owner to drain a lock failure.
  const jobIn = (snapshot) => Object.values(snapshot.jobs?.entries ?? {})[0];
  const job = () => jobIn(state());
  const questions = (snapshot = state()) => snapshot.conversations[conversationId]?.pendingInteractions ?? [];
  const count = (method) => calls.filter((name) => name === method).length;
  const drain = async () => {
    while (client.stateWrites.size) await Promise.allSettled([...client.stateWrites]);
  };
  const submit = (id = requestId) => client.runTurn({ conversationId, cwd: workspace, role: "dev", prompt: "Fixture", requestId: id, timeoutSec: 1 });
  const activate = async () => {
    plan.response = { id: turnId, status: "inProgress", items: [], error: null };
    const request = submit();
    pendingCalls.push(request);
    void request.catch(() => {});
    await until(() => client.trackers.size, "routed active turn");
    return job().jobId;
  };
  const question = async () => {
    deliver({ id: 19, method: "item/tool/requestUserInput", params: { threadId, turnId, questions: [
      { id: "choice", header: "Choose", question: "Pick one", isOther: false, options: [{ label: "Yes" }] },
    ] } });
    await drain();
    return [...client.interactions.values()][0].summary.interactionId;
  };
  const resolveQuestion = () => deliver({ method: "serverRequest/resolved", params: { threadId, requestId: 19 } });
  const wait = (id) => client.waitOrInterrupt({ conversationId, jobId: id, action: "wait", timeoutSec: 1 });
  const interrupt = (id) => client.waitOrInterrupt({ conversationId, jobId: id, action: "interrupt", timeoutSec: 1 });
  const result = (id) => client.result(conversationId, id);
  const answer = (id) => client.replyInteraction({ conversationId, interactionId: id,
    response: { answers: { choice: "Yes" } }, timeoutSec: 1 });
  const mutationsFail = (predicate, target = client) => {
    const original = target.store.mutate.bind(target.store);
    target.store.mutate = (change, shouldSave) => original((snapshot) => {
      const outcome = change(snapshot);
      if (predicate(snapshot)) throw storageFault();
      return outcome;
    }, shouldSave);
    removeFaults.push(() => { target.store.mutate = original; });
  };
  const directorySyncFails = (predicate, useStoreHook = process.platform === "win32") => {
    let failures = 0;
    if (useStoreHook) {
      // Windows skips actual directory fsync. Fault the acknowledgement and the explicit retry barrier instead.
      const failSync = () => {
        if (predicate(state())) { failures++; throw storageFault(); }
      };
      const syncDir = JobStore.prototype.syncDir;
      const locked = client.store.locked;
      const files = ["state.json", "config.json"].map((name) => path.join(data, name));
      const inodes = () => files.map((file) => fs.statSync(file, { bigint: true, throwIfNoEntry: false })?.ino);
      JobStore.prototype.syncDir = function () { failSync(); syncDir.call(this); };
      client.store.locked = (change, options) => locked.call(client.store, () => {
        const before = inodes();
        const result = change();
        if (inodes().some((inode, index) => inode !== before[index])) failSync();
        return result;
      }, options);
      removeFaults.push(() => { JobStore.prototype.syncDir = syncDir; client.store.locked = locked; });
      return () => failures;
    }
    removeFaults.push(replaceFs("fsyncSync", (original) => (fd) => {
      if (fs.fstatSync(fd).isDirectory() && predicate(state())) {
        failures++;
        throw ioFault();
      }
      return original(fd);
    }));
    return () => failures;
  };
  try {
    await run({ client, workspace, data, plan, jobIn, job, state, questions, count, drain, submit, activate, question,
      complete, deliver, wait, interrupt, result, answer, replies, close, resolveQuestion, mutationsFail, directorySyncFails, removeFaults,
      session: (action, args = {}) => handleToolCall("codex_session", { conversation_id: conversationId, action, ...args }, client) });
  } finally {
    for (const restore of removeFaults.reverse()) restore();
    try {
      await client.shutdown();
      await Promise.allSettled(pendingCalls);
    } finally {
      if (prior === undefined) delete process.env.CODEX_ORCHESTRATOR_DATA_DIR;
      else process.env.CODEX_ORCHESTRATOR_DATA_DIR = prior;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

function wireTransport() {
  const wire = [];
  const transport = Object.create(AppServerTransport.prototype);
  const stream = { removeAllListeners() {}, destroy() {} };
  Object.assign(transport, {
    generation: 1, outstanding: new Set(), pending: new Map(), queue: [], queuedBytes: 0, nextId: 1,
    chunks: [], lineBytes: 0, blocked: false, closed: false,
    child: { stdin: { ...stream, write(data) { wire.push(JSON.parse(data)); return true; } }, stdout: stream, stderr: stream },
    onLoss() {},
  });
  return { transport, wire };
}

function peerClient() {
  const peer = new CodexAppServerClient();
  peer.ensureStarted = () => assert.fail("This peer must not start another App Server RPC");
  return peer;
}

function fixturePeer(f) {
  const peer = new CodexAppServerClient();
  peer.transport = f.client.transport;
  peer.startup = Promise.resolve(peer.transport);
  return peer;
}

function siblingWorkspace(f, name) {
  const cwd = path.join(path.dirname(f.workspace), name);
  fs.mkdirSync(cwd);
  return fs.realpathSync.native(cwd);
}

function idleForkResponse(f) {
  return { cwd: f.workspace, runtimeWorkspaceRoots: [], model: "gpt-6.2-sol", approvalPolicy: "untrusted",
    sandbox: { type: "dangerFullAccess" }, reasoningEffort: "xhigh",
    thread: { id: forkedThreadId, cwd: f.workspace, status: { type: "idle" } } };
}

async function parkTurn(f, client, id, cwd) {
  f.plan.response = { id: turnId, status: "inProgress", items: [], error: null };
  const pending = client.runTurn({ conversationId: id, cwd, role: "dev", prompt: "Hold the workspace", timeoutSec: 1 });
  void pending.catch(() => {});
  await Promise.race([until(() => client.trackers.size, "active turn for " + id), pending]);
  const tracker = [...client.trackers.values()][0];
  assert.ok(tracker);
  const finish = async () => {
    client.handleMessage(client.transport, { method: "turn/completed", params: { threadId: tracker.slot.threadId, turn: terminal() } });
    const result = await pending;
    if (result.status !== "completed") return client.waitOrInterrupt({ conversationId: id, jobId: tracker.job.jobId, action: "wait", timeoutSec: 1 });
    return result;
  };
  return { tracker, finish };
}

function peerSession(peer, action, args = {}) {
  return handleToolCall("codex_session", { conversation_id: conversationId, action, ...args }, peer);
}

function peerWithoutWaitBudget() {
  const peer = peerClient();
  const wait = peer.waitForBinding;
  peer.waitForBinding = function (recovery, opId) { return wait.call(this, recovery, opId, performance.now()); };
  return peer;
}

async function loseForkCommitAck(f, args = {}) {
  await f.submit();
  let broken = true;
  const failures = f.directorySyncFails((state) => broken && Object.keys(state.jobs?.bindingOutcomes ?? {}).length === 1);
  await rejected(f.session("fork", args), "STORAGE_UNAVAILABLE");
  const snapshot = f.state();
  const [opId, outcome] = Object.entries(snapshot.jobs.bindingOutcomes)[0];
  assert.equal(outcome.opId, opId);
  assert.equal(outcome.action, "fork");
  assert.equal(outcome.requestId, args.request_id);
  assert.equal(outcome.result.threadId, forkedThreadId);
  assert.deepEqual(snapshot.jobs.bindingChanges, {});
  assert.equal(f.count("thread/fork"), 1);
  return { outcome, failures, setBroken: (value) => { broken = value; } };
}

const tests = [
  ...["directory sync", "lock removal"].map((boundary) => ["post-rename reservation failure at " + boundary, async (f) => {
    let broken = true;
    if (boundary === "directory sync") f.directorySyncFails((state) => broken && f.jobIn(state)?.phase === "preparing");
    else f.removeFaults.push(replaceFs("rmdirSync", (original) => (name, ...args) => {
      if (broken && name === path.join(f.data, "state.lock") && f.job()?.phase === "preparing") throw ioFault();
      return original(name, ...args);
    }));
    let id;
    await rejected(f.submit(), "STORAGE_UNAVAILABLE", (error) => (id = error.job_id) && !error.requires_reconcile);
    assert.equal(f.job().phase, "preparing");
    assert.ok(f.job().attemptId);
    assert.equal(f.count("thread/start"), 0);
    assert.equal(f.count("turn/start"), 0);
    const attempt = f.job().attemptId;
    broken = false;
    if (boundary === "directory sync") {
      await rejected(f.result(id), "STORAGE_UNAVAILABLE", (error) => !error.requires_reconcile);
      assert.equal(f.job().phase, "rejected");
    }
    const replay = await f.submit();
    assert.equal(replay.job_id, id);
    assert.notEqual(f.job().attemptId, attempt);
    assert.equal(replay.status, "completed");
    assert.equal(f.count("thread/start"), 1);
    assert.equal(f.count("turn/start"), 1);
  }]),
  ["post-rename interrupt claim remains recoverable before any wire interrupt", async (f) => {
    const id = await f.activate();
    const question = await f.question();
    let broken = true;
    f.directorySyncFails((state) => broken && f.jobIn(state)?.phase === "cancelling");
    await rejected(f.interrupt(id), "STORAGE_UNAVAILABLE", (error) => error.job_id === id && !error.requires_reconcile);
    assert.equal(f.job().phase, "cancelling");
    assert.equal(f.count("turn/interrupt"), 0);
    broken = false;
    await rejected(f.result(id), "RESULT_NOT_READY");
    assert.equal(f.job().phase, "running");
    assert.equal(f.questions()[0].interactionId, question);
    assert.equal((await f.interrupt(id)).status, "interrupted");
    assert.equal(f.count("turn/interrupt"), 1);
  }],
  ["visible terminal requires a fresh directory sync without double accounting", async (f) => {
    const id = await f.activate();
    let broken = true;
    const failedSyncs = f.directorySyncFails((state) => broken && f.jobIn(state)?.phase === "terminal");
    f.complete();
    await f.drain();
    assert.equal(f.job().phase, "terminal");
    assert.equal(f.state().conversations[conversationId].roles.dev.turnCount, 1);
    const before = failedSyncs();
    await rejected(f.result(id), "STORAGE_UNAVAILABLE");
    assert.ok(failedSyncs() > before);
    broken = false;
    assert.equal((await f.result(id)).finalMessage, "Verified terminal text");
    assert.equal(f.state().conversations[conversationId].roles.dev.turnCount, 1);
  }],
  ["a verified fresh thread is reused after a failed binding write", async (f) => {
    let broken = true;
    f.mutationsFail((state) => broken && state.conversations[conversationId]?.roles.dev?.threadId === threadId);
    let id;
    await rejected(f.submit(), "STORAGE_UNAVAILABLE", (error) => (id = error.job_id) && !error.requires_reconcile);
    assert.equal(f.job().phase, "preparing");
    assert.equal(f.job().threadId, undefined);
    assert.equal(f.count("thread/start"), 1);
    assert.equal(f.count("turn/start"), 0);
    broken = false;
    const done = await f.submit();
    assert.equal(done.job_id, id);
    assert.equal(done.threadId, threadId);
    assert.equal(f.state().conversations[conversationId].roles.dev.threadId, threadId);
    assert.equal(f.count("thread/start"), 1);
    assert.equal(f.count("turn/start"), 1);
  }],
  ...["thread/start", "turn/start"].map((method) => [method + " whitespace-only ID leaves the snapshot readable from a fresh client", async (f) => {
    if (method === "thread/start") f.plan.onThreadStart = (reply) => ({ ...reply, thread: { ...reply.thread, id: "   " } });
    else f.plan.response = { ...terminal(), id: "   " };
    let id;
    await rejected(f.submit(), "PROTOCOL_ERROR", (error) => (id = error.job_id) && error.requires_reconcile);
    const fresh = fixturePeer(f);
    const snapshot = fresh.store.read();
    const job = snapshot.jobs.entries[id];
    assert.equal(job.phase, "unknown");
    assert.equal(job.turnId, undefined);
    assert.equal(job.threadId, method === "thread/start" ? undefined : threadId);
    assert.equal(snapshot.conversations[conversationId].roles.dev?.threadId, job.threadId);
    assert.equal(f.count("turn/start"), method === "thread/start" ? 0 : 1);
    await rejected(fresh.result(conversationId, id), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    f.plan.onThreadStart = undefined;
    f.plan.newThreadId = "unrelated-good-thread";
    f.plan.response = terminal();
    assert.equal((await fresh.runTurn({ conversationId: "unrelated-good", role: "dev", cwd: siblingWorkspace(f, "outside"),
      prompt: "Snapshot remains usable" })).status, "completed");
  }]),
  ["fresh thread settings mismatch is sanitized and leaves turn/start unsent", async (f) => {
    await handleToolCall("codex_config", { action: "set_role", role: "dev", sandbox: "workspace-write" }, f.client);
    f.plan.onThreadStart = (reply) => ({ ...reply, sandbox: { type: "readOnly" } });
    let failure;
    await rejected(f.submit(), "DISPATCH_UNKNOWN", (error) => {
      failure = error;
      return error.requires_reconcile === true && error.retryable === false &&
        error.message.includes("sandbox expected=workspace-write actual=readOnly") &&
        error.message.includes("thread/start acknowledged, turn/start unsent");
    });
    assert.equal(f.count("turn/start"), 0);
    assert.deepEqual(f.state().conversations[conversationId].roles, {});
    assert.match(failure.message, /sandbox expected=workspace-write actual=readOnly/);
  }],
  ["fresh thread settings mismatch redacts untrusted values", async (f) => {
    await handleToolCall("codex_config", { action: "set_role", role: "dev", sandbox: "workspace-write" }, f.client);
    const secret = "secret-token\nwith-control";
    f.plan.onThreadStart = (reply) => ({ ...reply, sandbox: { type: secret }, approvalPolicy: secret });
    let failure;
    await rejected(f.submit(), "DISPATCH_UNKNOWN", (error) => {
      failure = error;
      return error.requires_reconcile === true && error.message.includes("sandbox expected=workspace-write actual=other") &&
        error.message.includes("approvalPolicy expected=untrusted actual=other");
    });
    assert.equal(f.count("turn/start"), 0);
    assert.doesNotMatch(failure.message, /secret-token|with-control/);
  }],
  ["fresh thread settings mismatch redacts malicious model values in durable failure", async (f) => {
    const maliciousModel = "gpt-sk_live_secret-token";
    f.plan.onThreadStart = (reply) => ({ ...reply, model: maliciousModel });
    let failure;
    await rejected(f.submit(), "DISPATCH_UNKNOWN", (error) => {
      failure = error;
      return error.requires_reconcile === true && error.retryable === false &&
        error.message.includes("model expected=configured actual=other") &&
        !error.message.includes(maliciousModel) && !error.message.includes("sk_live");
    });
    const job = f.state().jobs.entries[f.job().jobId];
    assert.equal(f.count("turn/start"), 0);
    assert.match(failure.message, /model expected=configured actual=other/);
    assert.doesNotMatch(JSON.stringify(job), /gpt-sk_live_secret-token|sk_live/);
    assert.doesNotMatch(JSON.stringify(f.state()), /gpt-sk_live_secret-token|sk_live/);
  }],
  ["conversation guardrail blocks cross-role wire dispatch and propagates unknown reconcile", async (f) => {
    const peer = fixturePeer(f);
    const { transport, wire } = wireTransport();
    const reached = gate();
    let dispatched;
    peer.transport = transport;
    peer.startup = Promise.resolve(transport);
    f.plan.onThreadStart = (reply) => ({ ...reply, sandbox: { type: "readOnly" } });
    transport.request = async (method, params, options) => {
      if (method === "thread/start") {
        return {
          cwd: params.cwd ?? f.workspace, model: params.model ?? "gpt-6.2-astra",
          approvalPolicy: params.approvalPolicy ?? "never", sandbox: { type: "readOnly" },
          reasoningEffort: "xhigh", runtimeWorkspaceRoots: [],
          thread: { id: "review-thread-1", cwd: params.cwd ?? f.workspace, status: { type: "idle" } },
        };
      }
      if (method === "review/start") {
        transport.blocked = true;
        dispatched = AppServerTransport.prototype.request.call(transport, method, params, options);
        reached.open();
        return dispatched;
      }
      assert.fail("Unexpected request " + method);
    };
    const pending = peer.runReview({
      conversationId, cwd: f.workspace, targetType: "uncommittedChanges", requestId: "review-guarded", timeoutSec: 1,
    });
    void pending.catch(() => {});
    try {
      await Promise.race([reached.promise, pending]);
      await f.client.store.mutate((state) => {
        (state.jobs ??= { version: 1, entries: {} }).entries["unknown-dev-blocker"] = {
          jobId: "unknown-dev-blocker", conversationId, role: "dev", canonicalCwd: f.workspace,
          writeCapable: true, kind: "turn", owner: f.client.store.owner, payloadHash: "a".repeat(64),
          createdAt: new Date().toISOString(), phase: "unknown",
        };
      });
      transport.blocked = false;
      transport.flush();
      await until(() => !transport.acquiringWrite, "queued review passed the final conversation check");
      if (wire.length) transport.receive(Buffer.from(JSON.stringify({ id: wire[0].id, result: { reviewThreadId: "review-thread-1", turn: terminal() } }) + "\n"));
      await rejected(pending, "CONVERSATION_BUSY", (error) => !error.requires_reconcile && error.message.includes("unknown-dev-blocker"));
      assert.equal(wire.length, 0);
      const stored = f.state().jobs.entries[Object.keys(f.state().jobs.entries).find((id) => id !== "unknown-dev-blocker")];
      assert.equal(stored.phase, "rejected");
      assert.equal(stored.failure.code, "CONVERSATION_BUSY");
      assert.equal(stored.failure.requires_reconcile, false);
      await rejected(peerClient().runReview({
        conversationId, cwd: f.workspace, targetType: "uncommittedChanges", requestId: "review-while-unknown", timeoutSec: 1,
      }), "CONVERSATION_BUSY", (error) => error.requires_reconcile === true && error.job_id === "unknown-dev-blocker");
    } finally {
      if (transport.queue.length) transport.expire(transport.queue[0]);
      await Promise.allSettled([pending]);
    }
  }],
  ...["active", "systemError", undefined].map((status) => ["fresh start with " + (status ?? "missing status") + " holds scope without publishing", async (f) => {
    const extra = siblingWorkspace(f, "reported-root");
    f.plan.onThreadStart = (reply) => ({ ...reply, runtimeWorkspaceRoots: [extra],
      thread: { ...reply.thread, status: status && { type: status } } });
    await rejected(f.submit(), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    assert.equal(f.count("thread/start"), 1);
    assert.equal(f.count("turn/start"), 0);
    assert.deepEqual(f.state().conversations[conversationId].roles, {});
    assert.equal(f.job().phase, "unknown");
    assert.equal(f.job().threadId, threadId);
    assert.deepEqual(f.job().writableCwds, [f.workspace, extra]);
    await rejected(peerClient().runTurn({ conversationId: "foreign", role: "dev", cwd: extra, prompt: "Blocked" }), "WORKSPACE_BUSY");
  }]),
  ...["turn ID", "review thread ID"].map((field) => ["native review rejects a whitespace-padded " + field, async (f) => {
    f.plan.onThreadStart = (reply) => ({ ...reply, sandbox: { type: "readOnly" } });
    f.plan.onReview = (_method, params) => ({ reviewThreadId: field === "review thread ID" ? ` ${params.threadId} ` : params.threadId,
      turn: { ...terminal(), id: field === "turn ID" ? "   " : turnId } });
    await rejected(f.client.runReview({ conversationId, cwd: f.workspace, targetType: "uncommittedChanges" }),
      "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    assert.equal(peerClient().store.read().jobs.entries[f.job().jobId].phase, "unknown");
    assert.equal(f.job().turnId, undefined);
  }]),
  ["blank steer acknowledgement remains a reconciliation-required receipt", async (f) => {
    const jobId = await f.activate();
    f.plan.onSteer = () => ({ turnId: "   " });
    const input = { conversationId, jobId, expectedTurnId: turnId, requestId: "blank-steer", prompt: "Continue" };
    await rejected(f.client.steer(input), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    await rejected(peerClient().steer(input), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    assert.equal(f.job().turnId, turnId);
    assert.equal(f.count("turn/steer"), 1);
    f.complete("completed");
  }],
  ["invalid early event IDs and interaction wire IDs are ignored", async (f) => {
    f.plan.onTurn = () => {
      f.deliver({ method: "turn/started", params: { threadId, turn: { id: "   " } } });
      f.deliver({ id: "   ", method: "item/tool/requestUserInput", params: { threadId, turnId, questions: [] } });
      return { turn: terminal() };
    };
    assert.equal((await f.submit()).status, "completed");
    assert.deepEqual(peerClient().store.read().conversations[conversationId].pendingInteractions, []);
    assert.deepEqual(f.replies, []);
  }],
  ["fresh-thread recovery preserves peer ownership and rejects the unstarted job", async (f) => {
    let broken = true;
    f.mutationsFail((state) => broken && state.conversations[conversationId]?.roles.dev?.threadId === threadId);
    let id;
    await rejected(f.submit(), "STORAGE_UNAVAILABLE", (error) => (id = error.job_id) && !error.requires_reconcile);
    assert.equal(f.job().phase, "preparing");
    const peer = fixturePeer(f);
    const attached = await peerSession(peer, "attach", { conversation_id: "owning-peer", thread_id: threadId, cwd: f.workspace });
    broken = false;
    assert.deepEqual((await f.session("status")).roles, {});
    await rejected(f.result(id), "THREAD_ALREADY_BOUND", (error) => error.job_id === id && !error.requires_reconcile);
    assert.equal(f.job().phase, "rejected");
    assert.equal(f.client.jobFailures.size, 0);
    assert.equal(f.count("turn/start"), 0);
    assert.deepEqual(f.state().conversations["owning-peer"].roles.dev, attached.attached);
    f.plan.newThreadId = "unrelated-thread";
    const result = await f.client.runTurn({ conversationId: "unrelated", role: "dev", cwd: siblingWorkspace(f, "unrelated"), prompt: "Allowed" });
    assert.equal(result.status, "completed");
    await f.client.shutdown();
    assert.deepEqual(f.state().conversations["owning-peer"].roles.dev, attached.attached);
    assert.equal(f.count("turn/start"), 1);
  }],
  ...["direct", "backpressured"].map((mode) => ["final " + mode + " turn write holds the snapshot lock through stdin.write", async (f) => {
    const { transport, wire } = wireTransport();
    transport.blocked = mode === "backpressured";
    let writeObservation;
    const write = transport.child.stdin.write;
    transport.child.stdin.write = (frame) => {
      writeObservation = { lock: fs.existsSync(path.join(f.data, "state.lock")), reservation: f.state().jobs.bindingChanges?.peer };
      write(frame);
      return false; // Hold drain until after the peer records its reservation.
    };
    const peer = new JobStore();
    const validate = f.client.assertJobBindingAvailable;
    let claim;
    f.client.assertJobBindingAvailable = function (state, job, id) {
      validate.call(this, state, job, id);
      if (state.jobs.entries[job.jobId].phase === "starting" && !claim) {
        claim = peer.mutate((snapshot) => {
          (snapshot.jobs.bindingChanges ??= {}).peer = { conversationId: "peer", role: "dev", threadIds: [],
            owner: peer.owner, writableCwds: [f.workspace] };
        });
      }
    };
    f.plan.onTurn = (...args) => transport.request(...args);
    const running = f.submit();
    void running.catch(() => {});
    try {
      if (transport.blocked) {
        await until(() => transport.queue.length, "backpressured start queued");
        assert.equal(wire.length, 0);
        transport.blocked = false;
        transport.flush();
      }
      await until(() => wire.length, "start handed to stdin");
      assert.deepEqual(writeObservation, { lock: true, reservation: undefined });
      assert.ok(claim, "checked the reservation under the same lock in the final write");
      await claim;
      assert.ok(f.state().jobs.bindingChanges.peer);
      assert.equal(transport.blocked, true);
      transport.receive(Buffer.from(JSON.stringify({ id: wire[0].id, result: { turn: terminal() } }) + "\n"));
      assert.equal((await running).status, "completed");
      assert.equal(wire.length, 1);
    } finally {
      for (const frame of transport.outstanding) transport.expire(frame);
      await Promise.allSettled([running, claim]);
    }
  }]),
  ...["completed", "failed", "interrupted"].map((status) => ["terminal start response retained after failed running write: " + status, async (f) => {
    f.plan.response = terminal(status);
    let broken = true;
    f.mutationsFail((state) => broken && ["running", "terminal"].includes(f.jobIn(state)?.phase));
    await rejected(f.submit(), "STORAGE_UNAVAILABLE");
    assert.equal(f.job().phase, "starting");
    assert.equal(f.job().threadId, threadId);
    assert.equal(f.count("turn/start"), 1);
    broken = false;
    const done = await f.result(f.job().jobId);
    assert.equal(done.status, status);
    assert.equal(done.turnId, turnId);
    assert.equal(done.finalMessage, "Verified terminal text");
    assert.equal(f.state().conversations[conversationId].roles.dev.turnCount, 1);
    assert.equal(f.count("turn/start"), 1);
  }]),
  ...["initial", "restored"].map((phase) => ["failed " + phase + " question projection remains answerable", async (f) => {
    const id = await f.activate();
    let broken = phase === "initial";
    f.mutationsFail((state) => broken && f.questions(state).length > 0);
    const question = await f.question();
    if (phase === "restored") {
      assert.equal(f.questions()[0].interactionId, question);
      f.plan.rejectReply = true;
      broken = true;
      await rejected(f.answer(question), "STORAGE_UNAVAILABLE");
      f.plan.rejectReply = false;
    }
    assert.equal(f.questions().length, 0);
    assert.equal(f.replies.length, 0);
    broken = false;
    if (phase === "initial") {
      await rejected(f.result(id), "RESULT_NOT_READY");
      assert.equal(f.questions()[0].interactionId, question);
      assert.equal((await f.wait(id)).interaction.interactionId, question);
    }
    assert.equal((await f.answer(question)).status, "completed");
    assert.deepEqual(f.replies, [{ id: 19, result: { answers: { choice: { answers: ["Yes"] } } } }]);
    assert.equal(f.questions().length, 0);
  }]),
  ...["result", "wait", "submission", "shutdown", "shutdown still unavailable"].map((action) =>
    ["failed disconnect settlement recovered by " + action, async (f) => {
      const id = await f.activate();
      await f.question();
      let broken = true;
      f.mutationsFail((state) => broken && f.jobIn(state)?.phase === "unknown");
      f.close();
      await f.drain();
      assert.equal(f.job().phase, "running");
      if (action === "shutdown still unavailable") {
        await rejected(f.client.shutdown(), "STORAGE_UNAVAILABLE");
        assert.equal(f.job().phase, "running");
      }
      broken = false;
      if (action === "result") await rejected(f.result(id), "DISPATCH_UNKNOWN");
      else if (action === "wait") await rejected(f.wait(id), "DISPATCH_UNKNOWN");
      else if (action === "submission") await rejected(f.submit("competitor"), "THREAD_BUSY");
      else await f.client.shutdown();
      assert.equal(f.job().phase, "unknown");
      assert.equal(f.job().failure.requires_reconcile, true);
      assert.equal(f.questions().length, 0);
      assert.equal(f.count("turn/start"), 1);
    }]),
  ["transport marks guard, queue deadline and backpressure as unsent", async () => {
    const { transport, wire } = wireTransport();
    const isUnsent = (error) => error.definitelyUnsent === true && !error.requires_reconcile;
    await rejected(transport.request("turn/steer", {}, { mutation: true, beforeWrite() {
      throw new OrchestratorError("INTERACTION_PENDING", "Blocked by question", true);
    } }), "INTERACTION_PENDING", isUnsent);
    transport.blocked = true;
    const queued = transport.request("turn/steer", {}, { mutation: true });
    transport.expire(transport.queue[0]);
    await rejected(queued, "RPC_TIMEOUT", isUnsent);
    transport.queuedBytes = 2 * 1024 * 1024;
    await rejected(transport.request("turn/steer", {}, { mutation: true }), "BACKPRESSURE", isUnsent);
    assert.equal(wire.length, 0);
    transport.queuedBytes = 0;
    transport.blocked = false;
    const sent = transport.request("turn/steer", {}, { mutation: true });
    transport.expire(transport.pending.get(wire[0].id));
    await rejected(sent, "DISPATCH_UNKNOWN", (error) => !error.definitelyUnsent && error.requires_reconcile);
  }],
  ...["steer", "result", "wait", "shutdown"].map((action) => ["unsent steer timeout recovers a failed rejection write via " + action, async (f) => {
    const id = await f.activate();
    const { transport, wire } = wireTransport();
    const steer = (prompt = "Same text") => f.client.steer({ conversationId, jobId: id, expectedTurnId: turnId, requestId: "same-steer", prompt });
    let blocked = true;
    f.plan.onSteer = (method, params, options) => {
      transport.blocked = blocked;
      const request = transport.request(method, params, options);
      if (blocked) transport.expire(transport.queue[0]);
      else transport.receive(Buffer.from(JSON.stringify({ id: wire.at(-1).id, result: { turnId } }) + "\n"));
      return request;
    };
    let broken = true;
    f.mutationsFail((state) => broken && f.jobIn(state)?.steer?.["same-steer"]?.state === "rejected");
    await rejected(steer(), "STORAGE_UNAVAILABLE", (error) => !error.requires_reconcile);
    assert.equal(f.job().steer["same-steer"].state, "pending");
    assert.equal(wire.length, 0);
    broken = false;
    if (action === "shutdown") {
      await f.client.shutdown();
      assert.equal(f.job().steer["same-steer"].state, "rejected");
      assert.equal(f.job().steer["same-steer"].reclaimable, true);
      assert.equal(wire.length, 0);
      return;
    }
    if (action === "result") {
      await rejected(f.result(id), "RESULT_NOT_READY");
      assert.equal(f.job().steer["same-steer"].reclaimable, true);
    }
    if (action === "wait") {
      const waiting = f.wait(id);
      await until(() => f.job().steer["same-steer"].state === "rejected", "steer recovery before the wait returns");
      assert.equal((await waiting).status, "running");
    }
    blocked = false;
    await rejected(steer("Changed text"), "IDEMPOTENCY_CONFLICT");
    assert.equal((await steer()).turnId, turnId);
    assert.equal((await steer()).turnId, turnId);
    assert.equal(wire.length, 1);
    assert.equal(f.job().steer["same-steer"].state, "accepted");
  }]),
  ["peer result and wait reject a visible terminal before directory sync", async (f) => {
    const id = await f.activate();
    const peer = new CodexAppServerClient();
    let broken = true;
    const failures = f.directorySyncFails((state) => broken && f.jobIn(state)?.phase === "terminal");
    f.complete();
    await f.drain();
    assert.equal(f.job().phase, "terminal");
    const peerWait = () => peer.waitOrInterrupt({ conversationId, jobId: id, action: "wait", timeoutSec: 1 });
    const before = failures();
    await rejected(peer.result(conversationId, id), "STORAGE_UNAVAILABLE", (error) => error.job_id === id);
    await rejected(peerWait(), "STORAGE_UNAVAILABLE", (error) => error.job_id === id);
    assert.equal(failures() - before, 2);
    broken = false;
    assert.equal((await peer.result(conversationId, id)).status, "completed");
    assert.equal((await peerWait()).finalMessage, "Verified terminal text");
    assert.equal(f.state().conversations[conversationId].roles.dev.turnCount, 1);
  }],
  ["portable store hook faults both snapshot acknowledgement and peer sync", async (f) => {
    const id = await f.activate();
    let broken = true;
    const failures = f.directorySyncFails((state) => broken && f.jobIn(state)?.phase === "terminal", true);
    f.complete();
    await f.drain();
    assert.equal(f.job().phase, "terminal");
    const before = failures();
    assert.ok(before > 0);
    const peer = new CodexAppServerClient();
    await rejected(peer.result(conversationId, id), "STORAGE_UNAVAILABLE");
    assert.equal(failures() - before, 1);
    broken = false;
    assert.equal((await peer.result(conversationId, id)).status, "completed");
  }],
  ...["projection", "removal"].map((operation) => ["interaction " + operation + " retries sync after rename", async (f) => {
    const id = await f.activate();
    let broken = operation === "projection";
    const failures = f.directorySyncFails((state) => broken && f.questions(state).length === Number(operation === "projection"));
    const question = await f.question();
    if (operation === "removal") {
      assert.equal(f.questions()[0].interactionId, question);
      broken = true;
      f.resolveQuestion();
      await f.drain();
    }
    assert.equal(f.questions().length, Number(operation === "projection"));
    assert.equal(f.client.projections.size, 1);
    const before = failures();
    await rejected(f.wait(id), "STORAGE_UNAVAILABLE");
    await rejected(f.result(id), "STORAGE_UNAVAILABLE");
    assert.equal(failures() - before, 2);
    assert.equal(f.client.projections.size, 1);
    if (operation === "projection") assert.equal([...f.client.interactions.values()][0].ready, false);
    broken = false;
    await rejected(f.result(id), "RESULT_NOT_READY");
    assert.equal(f.client.projections.size, 0);
    if (operation === "projection") {
      assert.equal((await f.wait(id)).interaction.interactionId, question);
      assert.equal((await f.answer(question)).status, "completed");
    } else {
      await rejected(f.answer(question), "STALE_INTERACTION");
      f.complete();
      await f.drain();
    }
  }]),
  ...["status", "reply"].map((action) => ["MCP " + action + " flushes a failed disconnect settlement", async (f) => {
    const id = await f.activate();
    const question = await f.question();
    let broken = true;
    f.mutationsFail((state) => broken && f.jobIn(state)?.phase === "unknown");
    f.close();
    await f.drain();
    assert.equal(f.job().phase, "running");
    assert.equal(f.questions()[0].interactionId, question);
    broken = false;
    if (action === "status") {
      const status = await f.session("status");
      assert.deepEqual(status.pendingInteractions, []);
    } else {
      await rejected(handleToolCall("codex_reply", {
        conversation_id: conversationId, interaction_id: question, response: { answers: { choice: "Yes" } },
      }, f.client), "STALE_INTERACTION");
    }
    assert.equal(f.job().phase, "unknown");
    assert.deepEqual(f.questions(), []);
    await rejected(f.result(id), "DISPATCH_UNKNOWN");
    assert.equal(f.replies.length, 0);
  }]),
  ...["acknowledged", "unsent"].map((delivery) => ["overlapping steer claims preserve the first " + delivery + " settlement", async (f) => {
    const id = await f.activate();
    const { transport, wire } = wireTransport();
    const steer = () => f.client.steer({ conversationId, jobId: id, expectedTurnId: turnId, requestId: "overlap", prompt: "Same text" });
    let blocked = delivery === "unsent";
    f.plan.onSteer = (method, params, options) => {
      transport.blocked = blocked;
      const request = transport.request(method, params, options);
      if (blocked) transport.expire(transport.queue[0]);
      else transport.receive(Buffer.from(JSON.stringify({ id: wire.at(-1).id, result: { turnId } }) + "\n"));
      return request;
    };
    const firstClaim = gate();
    const secondClaim = gate();
    const mutate = f.client.store.mutate.bind(f.client.store);
    let calls = 0;
    let broken = true;
    f.client.store.mutate = (change, shouldSave) => {
      if (++calls === 1) return firstClaim.promise.then(() => mutate(change, shouldSave));
      if (calls === 2) return secondClaim.promise.then(async () => {
        assert.equal(await mutate(change, shouldSave), false, "The competing claim must see the first attempt");
        throw storageFault(); // Fail the acknowledgement of this claimant's no-op.
      });
      return mutate((state) => {
        const result = change(state);
        if (broken && ["accepted", "rejected"].includes(f.jobIn(state)?.steer?.overlap?.state)) throw storageFault();
        return result;
      }, shouldSave);
    };
    f.removeFaults.push(() => { f.client.store.mutate = mutate; });
    const first = steer();
    const second = steer();
    void first.catch(() => {});
    void second.catch(() => {});
    try {
      await until(() => calls === 2, "both steer claim mutations");
      firstClaim.open();
      await rejected(first, "STORAGE_UNAVAILABLE");
      const pendingAttempt = f.job().steer.overlap.attemptId;
      assert.equal(f.job().steer.overlap.state, "pending");
      assert.equal(wire.length, Number(delivery === "acknowledged"));
      secondClaim.open();
      await rejected(second, "STORAGE_UNAVAILABLE");
      assert.equal(f.job().steer.overlap.attemptId, pendingAttempt);
      assert.equal(f.job().steer.overlap.state, "pending");
      blocked = broken = false;
      assert.equal((await steer()).turnId, turnId);
      assert.equal(f.job().steer.overlap.state, "accepted");
      assert.equal(wire.length, 1);
    } finally {
      firstClaim.open();
      secondClaim.open();
      await Promise.allSettled([first, second]);
    }
  }]),
  ["failed lstat immediately after lock creation cleans the owned marker and directory", async (f) => {
    const lock = path.join(f.data, "state.lock");
    let failed = false;
    f.removeFaults.push(replaceFs("lstatSync", (original) => (name, ...options) => {
      if (name === lock && !failed) {
        assert.equal(fs.readdirSync(lock).length, 1);
        failed = true;
        throw ioFault();
      }
      return original(name, ...options);
    }));
    await rejected(f.client.store.locked(() => assert.fail("Acquisition failed before entering the lock")), "STORAGE_UNAVAILABLE");
    assert.equal(failed, true);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(await new JobStore().mutate(() => "peer acquired"), "peer acquired");
  }],
  ["failed marker write after file creation cleans the owned lock", async (f) => {
    const lock = path.join(f.data, "state.lock");
    let failed = false;
    f.removeFaults.push(replaceFs("writeFileSync", (original) => (name, ...options) => {
      original(name, ...options);
      if (typeof name === "string" && path.dirname(name) === lock && !failed) {
        failed = true;
        throw ioFault();
      }
    }));
    await rejected(f.client.store.locked(() => assert.fail("The marker write did not acknowledge acquisition")), "STORAGE_UNAVAILABLE");
    assert.equal(failed, true);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(await new JobStore().mutate(() => "peer acquired"), "peer acquired");
  }],
  ["dead-owner lock reaping queues inode-checked cleanup after one failed rmdir", async (f) => {
    const lock = path.join(f.data, "state.lock");
    const marker = path.join(lock, "2147483647-11111111-1111-1111-1111-111111111111");
    fs.mkdirSync(lock);
    fs.writeFileSync(marker, "{}");
    let failures = 0;
    f.removeFaults.push(replaceFs("rmdirSync", (original) => (name, ...args) => {
      if (name === lock && !failures) {
        assert.equal(fs.existsSync(marker), false);
        failures++;
        throw ioFault();
      }
      return original(name, ...args);
    }));
    await rejected(f.client.store.mutate(() => assert.fail("Cannot mutate under a stranded lock")), "STORAGE_UNAVAILABLE");
    assert.equal(f.client.store.pendingLockReleases.size, 1);
    assert.deepEqual(fs.readdirSync(lock), []);
    await f.client.store.mutate((state) => { state.jobs = { version: 1, entries: {} }; });
    assert.equal(fs.existsSync(lock), false);
    assert.equal(f.client.store.pendingLockReleases.size, 0);
    assert.deepEqual(new JobStore().read().jobs.entries, {});
    assert.equal(failures, 1);
  }],
  ...["shutdown", "read", "syncDir", "acquire"].map((via) => ["a failed lock release is drained by " + via, async (f) => {
    const lock = path.join(f.data, "state.lock");
    let broken = true;
    f.removeFaults.push(replaceFs("rmdirSync", (original) => (name, ...options) => {
      if (name === lock && broken) throw ioFault();
      return original(name, ...options);
    }));
    await rejected(f.client.store.mutate(() => true), "STORAGE_UNAVAILABLE");
    assert.deepEqual(fs.readdirSync(lock), []);
    if (via === "shutdown") await rejected(f.client.shutdown(), "STORAGE_UNAVAILABLE");
    broken = false;
    if (via === "shutdown") await f.client.shutdown();
    else if (via === "acquire") await f.client.store.mutate(() => true);
    else f.client.store[via]();
    assert.equal(fs.existsSync(lock), false);
    assert.equal(await new JobStore().mutate(() => "peer acquired"), "peer acquired");
  }]),
  ...["fork", "attach"].flatMap((action) => ["claim acknowledgement", "commit write", "commit acknowledgement"].map((boundary) =>
    [action + " recovers a failed " + boundary, async (f) => {
      await f.submit();
      const target = action === "fork" ? forkedThreadId : attachedThreadId;
      const args = action === "fork" ? {} : { thread_id: target };
      const binding = () => f.session(action, args);
      const rpc = action === "fork" ? "thread/fork" : "thread/read";
      const countReservations = (state = f.state()) => Object.keys(state.jobs.bindingChanges ?? {}).length;
      const currentThread = (state = f.state()) => state.conversations[conversationId].roles.dev.threadId;
      const claimed = boundary === "claim acknowledgement";
      const visible = boundary === "commit acknowledgement";
      let broken = true;
      if (boundary === "commit write") f.mutationsFail((state) => broken && currentThread(state) === target);
      else f.directorySyncFails((state) => broken && (claimed ? countReservations(state) === 1 : currentThread(state) === target));
      await rejected(binding(), "STORAGE_UNAVAILABLE");
      assert.equal(currentThread(), visible ? target : threadId);
      assert.equal(countReservations(), visible ? 0 : 1);
      assert.equal(f.count(rpc), claimed ? 0 : 1);
      if (action === "attach") assert.equal(f.count("thread/resume"), claimed ? 0 : 1);
      if (visible) await rejected(f.session("status"), "STORAGE_UNAVAILABLE");
      broken = false;
      if (visible && action === "fork") {
        await f.client.shutdown();
        assert.equal(new JobStore().read().conversations[conversationId].roles.dev.threadId, target);
      } else {
        if (boundary === "commit write") assert.equal((await f.session("status")).roles.dev.threadId, target);
        const response = await binding();
        assert.equal((response.forked ?? response.attached).threadId, target);
      }
      assert.equal(currentThread(), target);
      assert.equal(countReservations(), 0);
      assert.equal(f.count(rpc), 1);
      if (action === "attach") assert.equal(f.count("thread/resume"), 1);
    }])),
  ["shutdown drains a lock left by its final binding recovery", async (f) => {
    await f.submit();
    const current = (state = f.state()) => state.conversations[conversationId].roles.dev.threadId;
    let broken = true;
    f.mutationsFail((state) => broken && current(state) === forkedThreadId);
    await rejected(f.session("fork"), "STORAGE_UNAVAILABLE");
    broken = false;
    const lock = path.join(f.data, "state.lock");
    let interruptedRelease = false;
    f.removeFaults.push(replaceFs("rmdirSync", (original) => (name, ...args) => {
      if (name === lock && !interruptedRelease && current() === forkedThreadId) {
        interruptedRelease = true;
        throw ioFault();
      }
      return original(name, ...args);
    }));
    await rejected(f.client.shutdown(), "STORAGE_UNAVAILABLE");
    assert.equal(interruptedRelease, true);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(f.count("thread/fork"), 1);
    assert.equal(await new JobStore().mutate((state) => current(state)), forkedThreadId);
  }],
  ["a peer reset survives recovery of a lost fork commit acknowledgement", async (f) => {
    const { outcome, setBroken } = await loseForkCommitAck(f);
    setBroken(false);
    await peerSession(peerClient(), "reset", { confirm_reset: true, role: "dev" });
    assert.equal(f.state().conversations[conversationId].roles.dev, undefined);
    assert.equal((await f.session("status")).roles.dev, undefined);
    assert.equal(f.client.bindingRecoveries.size, 0);
    const unrelated = path.join(path.dirname(f.workspace), "unrelated");
    fs.mkdirSync(unrelated);
    f.plan.response = { ...terminal(), id: "unrelated-turn" };
    const later = await f.client.runTurn({ conversationId: "unrelated", cwd: unrelated, role: "dev", prompt: "Run", timeoutSec: 1 });
    assert.equal(later.status, "completed");
    await f.client.shutdown();
    const state = f.state();
    assert.equal(state.conversations[conversationId].roles.dev, undefined);
    assert.deepEqual(state.jobs.bindingOutcomes[outcome.opId], outcome);
    assert.deepEqual(state.jobs.bindingChanges, {});
    assert.equal(f.count("thread/fork"), 1);
  }],
  ["concurrent same-ID fork retries replay the single committed outcome", async (f) => {
    const args = { request_id: "retry-fork" };
    const { outcome, setBroken } = await loseForkCommitAck(f, args);
    setBroken(false);
    const release = gate();
    const mutate = f.client.store.mutate;
    let recovering = false;
    f.client.store.mutate = function (...params) {
      if (recovering) return mutate.apply(this, params);
      recovering = true;
      return release.promise.then(() => mutate.apply(this, params));
    };
    f.removeFaults.push(() => { f.client.store.mutate = mutate; });
    const calls = [f.session("fork", args)];
    void calls[0].catch(() => {});
    try {
      await until(() => recovering, "the first retry entering binding recovery");
      calls.push(f.session("fork", args));
      void calls[1].catch(() => {});
      await nextTick();
      release.open();
      const results = await Promise.all(calls);
      for (const result of results) assert.deepEqual(result.forked, outcome.result);
    } finally {
      release.open();
      await Promise.allSettled(calls);
    }
    assert.equal(f.count("thread/fork"), 1);
    assert.equal(f.client.bindingRecoveries.size, 0);
    assert.equal(Object.keys(f.state().jobs.bindingOutcomes).length, 1);
  }],
  ["fresh peer replays a recovered fork after shutdown and still requires sync", async (f) => {
    const args = { request_id: "restart-fork" };
    const { outcome, failures, setBroken } = await loseForkCommitAck(f, args);
    setBroken(false);
    await f.client.shutdown();
    assert.equal(f.client.bindingRecoveries.size, 0);
    const peer = peerClient();
    setBroken(true);
    const before = failures();
    await rejected(peerSession(peer, "fork", args), "STORAGE_UNAVAILABLE");
    assert.equal(failures() - before, 1);
    setBroken(false);
    await rejected(peerSession(peer, "fork", { ...args, cwd: f.workspace }), "IDEMPOTENCY_CONFLICT");
    assert.deepEqual((await peerSession(peer, "fork", args)).forked, outcome.result);
    assert.equal(f.count("thread/fork"), 1);
    assert.deepEqual(f.state().jobs.bindingChanges, {});
  }],
  ["attach replays across restart without restoring an obsolete role binding", async (f) => {
    const attachArgs = { request_id: "restart-attach", thread_id: attachedThreadId };
    const original = (await f.session("attach", attachArgs)).attached;
    const newer = (await f.session("fork", { request_id: "new-fork" })).forked;
    await f.client.shutdown();
    const peer = peerClient();
    assert.deepEqual((await peerSession(peer, "attach", attachArgs)).attached, original);
    await rejected(peerSession(peer, "attach", { ...attachArgs, thread_id: threadId }), "IDEMPOTENCY_CONFLICT");
    assert.deepEqual((await peerSession(peer, "status")).roles.dev.threadId, newer.threadId);
    assert.equal(f.count("thread/read"), 1);
    assert.equal(f.count("thread/resume"), 1);
    assert.equal(Object.keys(f.state().jobs.bindingOutcomes).length, 2);
  }],
  ...["fork", "attach"].map((action) => ["unkeyed overlapping " + action + " calls respect the active reservation", async (f) => {
    await f.submit();
    const args = action === "fork" ? {} : { thread_id: attachedThreadId };
    const rpc = action === "fork" ? "thread/fork" : "thread/read";
    const release = gate();
    f.plan.beforeRequest = (method) => method === rpc ? release.promise : undefined;
    const work = f.session(action, args);
    void work.catch(() => {});
    try {
      await until(() => f.count(rpc) === 1, "first binding RPC in flight");
      assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 1);
      await rejected(f.session(action, args), "THREAD_BUSY");
      await rejected(f.session(action, { ...args, request_id: "dev" }), "THREAD_BUSY");
      await rejected(peerSession(peerClient(), action, args), "THREAD_BUSY");
    } finally {
      release.open();
      await work;
    }
    assert.equal(f.count(rpc), 1);
    assert.deepEqual(f.state().jobs.bindingChanges, {});
  }]),
  ...["fork", "attach"].map((action) => ["peer joins an in-flight keyed " + action + " without holding the snapshot lock", async (f) => {
    await f.submit();
    const target = action === "fork" ? {} : { thread_id: attachedThreadId };
    const args = { ...target, request_id: "shared-binding" };
    const rpc = action === "fork" ? "thread/fork" : "thread/resume";
    const release = gate();
    f.plan.beforeRequest = (method) => method === rpc ? release.promise : undefined;
    const ownerCall = f.session(action, args);
    const pending = [ownerCall];
    void ownerCall.catch(() => {});
    try {
      await until(() => f.count(rpc) === 1, "the owner's binding RPC");
      const [claim] = Object.values(f.state().jobs.bindingChanges);
      assert.equal(claim.requestId, args.request_id);
      assert.equal(claim.payloadHash, payloadHash({ action, conversationId, role: "dev", threadId: target.thread_id }));

      const peer = peerClient();
      const wait = peer.waitForBinding;
      const syncDir = peer.store.syncDir;
      let joined = false;
      let syncs = 0;
      peer.waitForBinding = function (...args) { joined = true; return wait.apply(this, args); };
      peer.store.syncDir = function () { syncs++; syncDir.call(this); };
      const peerCall = peerSession(peer, action, args);
      pending.push(peerCall);
      void peerCall.catch(() => {});
      await until(() => joined, "the independent peer polling the binding claim");

      await rejected(peerSession(peer, action, { ...args, cwd: f.workspace }), "IDEMPOTENCY_CONFLICT");
      await rejected(peerSession(peerClient(), action, { ...args, cwd: f.workspace }), "IDEMPOTENCY_CONFLICT");
      await rejected(peerSession(peer, action, target), "THREAD_BUSY");
      const otherAction = action === "fork" ? "attach" : "fork";
      const otherArgs = { request_id: args.request_id, ...(otherAction === "attach" ? { thread_id: attachedThreadId } : {}) };
      await rejected(f.session(otherAction, otherArgs), "IDEMPOTENCY_CONFLICT");
      await rejected(peerSession(peerClient(), otherAction, otherArgs), "IDEMPOTENCY_CONFLICT");
      await rejected(peerSession(peerClient(), action, { ...args, role: "review" }), "IDEMPOTENCY_CONFLICT");

      const timedOut = peerClient();
      timedOut.waitForBinding = function (recovery, opId) { return wait.call(this, recovery, opId, performance.now()); };
      await rejected(peerSession(timedOut, action, args), "THREAD_BUSY", (error) => error.retryable && !error.requires_reconcile);

      const stopping = peerClient();
      let startedWaiting = false;
      stopping.waitForBinding = function (...args) { startedWaiting = true; return wait.apply(this, args); };
      const stoppedCall = peerSession(stopping, action, args);
      void stoppedCall.catch(() => {});
      pending.push(stoppedCall);
      await until(() => startedWaiting, "a second peer joining before shutdown");
      await stopping.shutdown();
      await rejected(stoppedCall, "TRANSPORT_LOST");

      assert.equal(f.count(rpc), 1);
      release.open();
      const result = await ownerCall;
      assert.deepEqual(await peerCall, result);
      assert.deepEqual(await peerSession(peer, action, args), result);
      assert.equal(syncs, 2);
      assert.equal(f.count(rpc), 1);
      if (action === "attach") assert.equal(f.count("thread/read"), 1);
      assert.deepEqual(f.state().jobs.bindingChanges, {});
    } finally {
      release.open();
      await Promise.allSettled(pending);
    }
  }]),
  ["a keyed peer reports an active binding owned by an exited process as unknown", async (f) => {
    await f.submit();
    const requestId = "exited-binding";
    await f.client.store.mutate((state) => {
      state.jobs.bindingChanges = { exited: {
        conversationId, role: "dev", threadIds: [threadId], requestId,
        payloadHash: payloadHash({ action: "fork", conversationId, role: "dev" }),
        owner: { ...f.client.store.owner, pid: 0x7fffffff },
      } };
    });
    await rejected(peerSession(peerClient(), "fork", { request_id: requestId }), "DISPATCH_UNKNOWN",
      (error) => error.requires_reconcile && !error.retryable);
    assert.ok(f.state().jobs.bindingChanges.exited);
    assert.equal(f.count("thread/fork"), 0);
  }],
  ["a released keyed claim can be taken once when no outcome was recorded", async (f) => {
    await f.submit();
    const requestId = "released-binding";
    const owner = new JobStore();
    await owner.mutate((state) => {
      state.jobs.bindingChanges = { released: {
        conversationId, role: "dev", threadIds: [threadId], requestId,
        payloadHash: payloadHash({ action: "fork", conversationId, role: "dev" }), owner: owner.owner,
      } };
    });
    const wait = f.client.waitForBinding;
    let joined = false;
    f.client.waitForBinding = function (...args) { joined = true; return wait.apply(this, args); };
    const work = f.session("fork", { request_id: requestId });
    void work.catch(() => {});
    try {
      await until(() => joined, "a peer waiting for release");
      assert.equal(f.count("thread/fork"), 0);
    } finally {
      await owner.mutate((state) => { delete state.jobs.bindingChanges.released; });
      await work;
    }
    assert.equal((await work).forked.threadId, forkedThreadId);
    assert.equal(f.count("thread/fork"), 1);
    assert.deepEqual(f.state().jobs.bindingChanges, {});
  }],
  ["a committed binding ID cannot be reused for a different action or role in the same conversation", async (f) => {
    await f.submit();
    const args = { request_id: "conversation-binding-id" };
    const original = (await f.session("fork", args)).forked;
    const outcomes = f.state().jobs.bindingOutcomes;
    for (const client of [f.client, peerClient()]) {
      await rejected(peerSession(client, "attach", { ...args, thread_id: attachedThreadId }), "IDEMPOTENCY_CONFLICT");
      await rejected(peerSession(client, "fork", { ...args, role: "review" }), "IDEMPOTENCY_CONFLICT");
    }
    assert.deepEqual(f.state().conversations[conversationId].roles, { dev: original });
    assert.deepEqual(f.state().jobs.bindingOutcomes, outcomes);
    assert.equal(f.count("thread/fork"), 1);
    assert.equal(f.count("thread/read") + f.count("thread/resume"), 0);
  }],
  ...["healthy storage", "failed write", "lost acknowledgement"].map((mode) =>
    ["a sent fork timeout replays its retained diagnosis with " + mode, async (f) => {
      await f.submit();
      const args = { request_id: "uncertain-fork" };
      const { transport, wire } = wireTransport();
      f.plan.onFork = async (method, params, options) => {
        const request = transport.request(method, params, options);
        await until(() => wire.length, "fork reached stdin");
        transport.expire(transport.pending.get(wire.at(-1).id));
        return request;
      };
      const diagnosisOnDisk = (state = f.state()) => Object.values(state.jobs.bindingChanges ?? {})[0]?.reconciliation;
      let broken = mode !== "healthy storage";
      let failures;
      if (mode === "failed write") f.mutationsFail((state) => broken && !!diagnosisOnDisk(state));
      if (mode === "lost acknowledgement") failures = f.directorySyncFails((state) => broken && !!diagnosisOnDisk(state));
      const uncertain = (error) => error.requires_reconcile && !error.retryable && error.message.includes("RPC deadline exceeded");
      await rejected(f.session("fork", args), broken ? "STORAGE_UNAVAILABLE" : "DISPATCH_UNKNOWN",
        broken ? (error) => error.requires_reconcile : uncertain);
      assert.equal(wire.length, 1);
      assert.equal(f.state().conversations[conversationId].roles.dev.threadId, threadId);
      const peer = peerWithoutWaitBudget();
      if (mode === "failed write") {
        assert.equal(diagnosisOnDisk(), undefined);
        assert.equal(f.client.bindingRecoveries.size, 1);
      } else assert.equal(diagnosisOnDisk().error.code, "DISPATCH_UNKNOWN");
      if (mode === "lost acknowledgement") {
        const before = failures();
        await rejected(peerSession(peer, "fork", args), "STORAGE_UNAVAILABLE");
        assert.equal(failures() - before, 1);
      }
      broken = false;
      assert.equal((await f.session("status")).roles.dev.threadId, threadId);
      assert.ok(uncertain(diagnosisOnDisk().error));
      assert.equal(f.client.bindingRecoveries.size, 0);
      await rejected(peerSession(peer, "fork", args), "DISPATCH_UNKNOWN", uncertain);
      await rejected(f.session("fork", args), "DISPATCH_UNKNOWN", uncertain);
      await rejected(peerSession(peer, "fork", { ...args, cwd: f.workspace }), "IDEMPOTENCY_CONFLICT");
      await rejected(peerSession(peer, "fork"), "THREAD_BUSY");
      await f.client.shutdown();
      assert.equal(wire.length, 1);
      assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 1);
      assert.equal(Object.values(f.state().jobs.bindingChanges)[0].workspaceScopeUnresolved, true);
      assert.deepEqual(f.state().jobs.bindingOutcomes, {});
    }]),
  ["a sent fork's RPC error retains a reconciliation diagnosis", async (f) => {
    await f.submit();
    const { transport, wire } = wireTransport();
    f.plan.onFork = async (method, params, options) => {
      const request = transport.request(method, params, options);
      await until(() => wire.length, "fork reached stdin");
      transport.receive(Buffer.from(JSON.stringify({ id: wire.at(-1).id, error: { code: -32603, message: "Fork failed after dispatch" } }) + "\n"));
      return request;
    };
    const args = { request_id: "fork-rpc-error" };
    const uncertain = (error) => error.requires_reconcile && error.message === "Fork failed after dispatch";
    await rejected(f.session("fork", args), "PROTOCOL_ERROR", uncertain);
    await rejected(peerSession(peerWithoutWaitBudget(), "fork", args), "PROTOCOL_ERROR", uncertain);
    assert.equal(wire.length, 1);
    assert.ok(uncertain(Object.values(f.state().jobs.bindingChanges)[0].reconciliation.error));
  }],
  ["fork acknowledgement survives one-shot lock cleanup failure after stdin.write", async (f) => {
    await f.submit();
    const { transport, wire } = wireTransport();
    let failures = 0;
    const lock = path.join(f.data, "state.lock");
    f.removeFaults.push(replaceFs("rmdirSync", (original) => (name, ...args) => {
      if (name === lock && wire.length === 1 && !failures) { failures++; throw ioFault(); }
      return original(name, ...args);
    }));
    f.plan.onFork = async (...params) => {
      const request = transport.request(...params);
      void request.catch(() => {});
      await until(() => wire.length && !transport.acquiringWrite, "fork entered stdin and lock cleanup finished");
      assert.equal(failures, 1);
      assert.equal(fs.existsSync(lock), true);
      assert.equal(transport.pending.get(wire[0].id)?.sent, true);
      transport.receive(Buffer.from(JSON.stringify({ id: wire[0].id, result: idleForkResponse(f) }) + "\n"));
      return request;
    };
    const args = { request_id: "lock-cleanup-after-fork" };
    assert.equal((await f.session("fork", args)).forked.threadId, forkedThreadId);
    assert.equal((await peerSession(peerClient(), "fork", args)).forked.threadId, forkedThreadId);
    assert.equal(wire.length, 1);
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(f.state().jobs.bindingChanges, {});
    f.plan.newThreadId = "unrelated-thread";
    assert.equal((await fixturePeer(f).runTurn({ conversationId: "outside", cwd: siblingWorkspace(f, "outside"),
      role: "dev", prompt: "Allowed" })).status, "completed");
  }],
  ["transport retains a sent request if its aroundWrite wrapper throws after write", async () => {
    const { transport, wire } = wireTransport();
    const rpc = transport.request("thread/fork", {}, { mutation: true, async aroundWrite(write) { write(); throw ioFault(); } });
    void rpc.catch(() => {});
    await until(() => !transport.acquiringWrite, "post-write exception handled");
    assert.equal(wire.length, 1);
    assert.equal(transport.pending.get(wire[0].id)?.sent, true);
    transport.receive(Buffer.from(JSON.stringify({ id: wire[0].id, jsonrpc: "2.0", result: {} }) + "\n"));
    assert.deepEqual(await rpc, {});
  }],
  ...["mixed result and error", "missing result and error", "non-integer error code", "invalid JSON-RPC version", "null JSON-RPC version"].map((mode) =>
    ["malformed fork response with " + mode + " retains an unresolved claim", async (f) => {
      await f.submit();
      const { transport, wire } = wireTransport();
      f.plan.onFork = async (...params) => {
        const request = transport.request(...params);
        await until(() => wire.length, "fork reached stdin before malformed reply");
        const id = wire[0].id;
        const result = { thread: { id: forkedThreadId, status: { type: "active", activeFlags: [] } } };
        const error = { code: -32602, message: "Invalid params" };
        const reply = mode === "mixed result and error" ? { id, result, error } :
          mode === "non-integer error code" ? { id, error: { ...error, code: -32602.5 } } :
          mode === "invalid JSON-RPC version" ? { id, jsonrpc: "9.9", error } :
          mode === "null JSON-RPC version" ? { id, jsonrpc: null, error } : { id };
        transport.receive(Buffer.from(JSON.stringify(reply) + "\n"));
        return request;
      };
      const args = { request_id: "bad-fork-envelope" };
      const uncertain = (error) => error.requires_reconcile && error.rpcCode === undefined && /Malformed App Server frame/.test(error.message);
      await rejected(f.session("fork", args), "PROTOCOL_ERROR", uncertain);
      await rejected(peerSession(peerWithoutWaitBudget(), "fork", args), "PROTOCOL_ERROR", uncertain);
      assert.equal(wire.length, 1);
      assert.equal(transport.closed, true);
      const [claim] = Object.values(f.state().jobs.bindingChanges);
      assert.equal(claim.workspaceScopeUnresolved, true);
      assert.equal(claim.reconciliation.error.code, "PROTOCOL_ERROR");
      assert.deepEqual(f.state().jobs.bindingOutcomes, {});
    }]),
  ...["drain", "expiry"].map((mode) => ["premature fork response is ignored while queued until " + mode, async (f) => {
    await f.submit();
    const { transport, wire } = wireTransport();
    transport.blocked = true;
    f.plan.onFork = (...params) => transport.request(...params);
    const fork = f.session("fork", { request_id: "premature-reply" });
    void fork.catch(() => {});
    try {
      await until(() => transport.queue.length, "unsent fork queued");
      const [frame] = transport.queue;
      const reply = (body) => transport.receive(Buffer.from(JSON.stringify({ id: frame.id, ...body }) + "\n"));
      reply({ error: { code: -32601, message: "Spoofed premature failure" } });
      assert.equal(transport.pending.get(frame.id), frame);
      assert.equal(transport.outstanding.has(frame), true);
      assert.equal(wire.length, 0);
      assert.equal(Object.values(f.state().jobs.bindingChanges)[0].workspaceScopeUnresolved, true);
      if (mode === "expiry") transport.expire(frame);
      transport.blocked = false;
      transport.flush();
      if (mode === "expiry") {
        await rejected(fork, "RPC_TIMEOUT", (error) => !error.requires_reconcile);
        assert.equal(wire.length, 0);
      } else {
        await until(() => wire.length, "fork sent after drain");
        reply({ result: idleForkResponse(f) });
        assert.equal((await fork).forked.threadId, forkedThreadId);
        assert.equal(wire.length, 1);
      }
      assert.equal(transport.queue.length + transport.queuedBytes + transport.pending.size, 0);
      assert.deepEqual(f.state().jobs.bindingChanges, {});
    } finally {
      for (const frame of transport.outstanding) transport.expire(frame);
      await Promise.allSettled([fork]);
    }
  }]),
  ["a frame that expires while awaiting a write lock remains unsent", async () => {
    const { transport, wire } = wireTransport();
    const release = gate();
    transport.blocked = true;
    const rpc = transport.request("thread/fork", {}, { mutation: true, async aroundWrite(write) { await release.promise; write(); } });
    const outcome = rejected(rpc, "RPC_TIMEOUT", (error) => error.definitelyUnsent && !error.requires_reconcile);
    transport.blocked = false;
    transport.flush();
    assert.equal(transport.acquiringWrite, true);
    transport.expire(transport.queue[0]);
    release.open();
    await outcome;
    await until(() => !transport.acquiringWrite, "expired lock callback retired");
    assert.equal(wire.length + transport.queuedBytes + transport.pending.size, 0);
  }],
  ["a definitely unsent fork releases its claim for a safe same-ID retry", async (f) => {
    await f.submit();
    const { transport, wire } = wireTransport();
    transport.blocked = true;
    f.plan.onFork = (method, params, options) => {
      const request = transport.request(method, params, options);
      transport.expire(transport.queue[0]);
      return request;
    };
    const args = { request_id: "fork-unsent" };
    await rejected(f.session("fork", args), "RPC_TIMEOUT", (error) => !error.requires_reconcile);
    assert.equal(wire.length, 0);
    assert.deepEqual(f.state().jobs.bindingChanges, {});
    f.plan.onFork = undefined;
    assert.equal((await f.session("fork", args)).forked.threadId, forkedThreadId);
  }],
  ...[["source ID", threadId], ["missing ID", undefined], ["empty ID", ""], ["non-string ID", 123],
    ["non-UUID ID", "not-an-id"], ["whitespace-padded legacy ID", " verified-thread "],
    ["whitespace-padded UUID", " " + forkedThreadId + " "], ["wrong UUID version", "01900000-0000-4000-8000-000000000abd"]].map(([label, id]) =>
    ["fork response with " + label + " retains its claim and cannot dispatch twice", async (f) => {
      await f.submit();
      const args = { request_id: "malformed-fork" };
      f.plan.forkMetadata = { thread: { id, cwd: f.workspace, status: { type: "idle" } } };
      const uncertain = (error) => error.requires_reconcile && !error.retryable;
      await rejected(f.session("fork", args), "PROTOCOL_ERROR", uncertain);
      const [claim] = Object.values(f.state().jobs.bindingChanges);
      assert.ok(uncertain(claim.reconciliation.error));
      assert.equal(claim.reconciliation.createdThreadId, undefined);
      assert.deepEqual(claim.threadIds, [threadId]);
      assert.equal(f.state().conversations[conversationId].roles.dev.threadId, threadId);
      assert.deepEqual(f.state().jobs.bindingOutcomes, {});
      await rejected(peerSession(peerWithoutWaitBudget(), "fork", args), "PROTOCOL_ERROR", uncertain);
      assert.equal(f.count("thread/fork"), 1);
    }]),
  ["an uppercase spelling of the UUID parent is a fork echo", async (f) => {
    await f.submit();
    await f.client.store.mutate((state) => { state.conversations[conversationId].roles.dev.threadId = sourceUuid; });
    f.plan.forkMetadata = { thread: { id: sourceUuid.toUpperCase(), cwd: f.workspace, status: { type: "idle" } } };
    const args = { request_id: "case-aliased-parent" };
    const echo = (error) => error.requires_reconcile && error.message.includes("source thread");
    await rejected(f.session("fork", args), "PROTOCOL_ERROR", echo);
    await rejected(peerSession(peerWithoutWaitBudget(), "fork", args), "PROTOCOL_ERROR", echo);
    const [claim] = Object.values(f.state().jobs.bindingChanges);
    assert.deepEqual(claim.threadIds, [sourceUuid]);
    assert.equal(claim.reconciliation.createdThreadId, undefined);
    assert.equal(f.state().conversations[conversationId].roles.dev.threadId, sourceUuid);
    assert.equal(f.count("thread/fork"), 1);
  }],
  ["uppercase fork child and parent lineage are matched canonically on resume and turn events", async (f) => {
    f.plan.newThreadId = sourceUuid;
    await f.submit();
    f.plan.forkMetadata = { thread: { id: forkedThreadId.toUpperCase(), forkedFromId: sourceUuid.toUpperCase(), cwd: f.workspace, status: { type: "idle" } } };
    assert.equal((await f.session("fork", { request_id: "canonical-fork" })).forked.threadId, forkedThreadId);
    assert.equal(f.state().conversations[conversationId].roles.dev.threadId, forkedThreadId);
    f.plan.beforeRequest = (method, params) => {
      if (method === "thread/resume" || method === "turn/start") assert.equal(params.threadId, forkedThreadId);
    };
    f.plan.onTurn = () => {
      f.deliver({ method: "turn/completed", params: { threadId: forkedThreadId.toUpperCase(), turn: terminal() } });
      return { turn: { id: turnId, status: "inProgress", items: [], error: null } };
    };
    const result = await f.submit("child-turn");
    assert.equal(result.status, "completed");
    assert.equal(result.threadId, forkedThreadId);
    assert.equal(f.count("thread/resume"), 1);
    assert.equal(f.count("turn/start"), 2);
    await rejected(peerSession(peerClient(), "attach", { conversation_id: "case-peer", thread_id: forkedThreadId.toUpperCase() }), "THREAD_ALREADY_BOUND");
  }],
  ["fork lineage mismatch preserves the source and reserves the returned child", async (f) => {
    f.plan.newThreadId = sourceUuid;
    await f.submit();
    const cwd = siblingWorkspace(f, "lineage-workspace");
    f.plan.forkMetadata = { runtimeWorkspaceRoots: [cwd], thread: { id: forkedThreadId.toUpperCase(), forkedFromId: attachedThreadId,
      cwd: f.workspace, status: { type: "idle" } } };
    const args = { request_id: "different-parent" };
    const mismatch = (error) => error.requires_reconcile && /different parent/.test(error.message);
    await rejected(f.session("fork", args), "PROTOCOL_ERROR", mismatch);
    await rejected(peerSession(peerWithoutWaitBudget(), "fork", args), "PROTOCOL_ERROR", mismatch);
    const [claim] = Object.values(f.state().jobs.bindingChanges);
    assert.equal(claim.reconciliation.createdThreadId, forkedThreadId);
    assert.deepEqual(claim.threadIds, [sourceUuid, forkedThreadId]);
    assert.deepEqual(claim.writableCwds, [f.workspace, cwd]);
    assert.equal(f.state().conversations[conversationId].roles.dev.threadId, sourceUuid);
    assert.equal(f.count("thread/fork"), 1);
  }],
  ...[["active", { type: "active", activeFlags: [] }], ["systemError", { type: "systemError" }],
    ["missing status", undefined], ["unknown status", { type: "unverified" }]].map(([label, status]) =>
    ["forked child with " + label + " keeps source, child and workspace reserved", async (f) => {
      await f.submit();
      const original = f.state().conversations[conversationId].roles.dev;
      const args = { request_id: "unstartable-child" };
      f.plan.forkMetadata = { thread: { id: forkedThreadId, cwd: f.workspace, status } };
      const uncertain = (error) => error.requires_reconcile && error.message.includes("verifiable idle status");
      await rejected(f.session("fork", args), "PROTOCOL_ERROR", uncertain);
      const [claim] = Object.values(f.state().jobs.bindingChanges);
      assert.equal(claim.reconciliation.createdThreadId, forkedThreadId);
      assert.ok(uncertain(claim.reconciliation.error));
      assert.deepEqual(claim.threadIds, [threadId, forkedThreadId]);
      assert.deepEqual(claim.writableCwds, [f.workspace]);
      const peer = peerWithoutWaitBudget();
      await rejected(peerSession(peer, "fork", args), "PROTOCOL_ERROR", uncertain);
      await rejected(peerSession(peer, "reset", { role: "dev", confirm_reset: true }), "THREAD_BUSY");
      await rejected(peerSession(peer, "attach", { conversation_id: "other", thread_id: forkedThreadId, cwd: f.workspace }), "THREAD_BUSY");
      const nested = path.join(f.workspace, "nested");
      fs.mkdirSync(nested);
      await rejected(peer.runTurn({ conversationId: "other", cwd: nested, role: "dev", prompt: "Blocked", timeoutSec: 1 }), "WORKSPACE_BUSY");
      assert.deepEqual(f.state().conversations[conversationId].roles.dev, original);
      assert.equal(f.count("thread/fork"), 1);
      assert.equal(f.count("thread/read"), 0);
      assert.deepEqual(f.state().jobs.bindingOutcomes, {});
    }]),
  ...[
    ["writable source and read-only child", false, { type: "readOnly" }, true],
    ["read-only source and writable child", true, { type: "workspaceWrite" }, true],
    ["read-only source and missing child sandbox", true, undefined, true],
    ["read-only source and unknown child sandbox", true, { type: "unknown" }, true],
    ["read-only source and read-only child", true, { type: "readOnly" }, false],
  ].map(([label, readOnly, sandbox, writeCapable]) => ["uncertain fork workspace coverage for " + label, async (f) => {
    await f.submit();
    if (readOnly) await f.client.store.mutate((state) => { state.conversations[conversationId].roles.dev.sandbox = "read-only"; });
    const responseCwd = siblingWorkspace(f, "response-cwd");
    const threadCwd = siblingWorkspace(f, "thread-cwd");
    const writableRoot = siblingWorkspace(f, "extra-writable-root");
    f.plan.forkMetadata = { cwd: responseCwd, sandbox: sandbox?.type === "workspaceWrite" ? { ...sandbox, writableRoots: [writableRoot] } : sandbox,
      thread: { id: forkedThreadId, cwd: threadCwd, status: { type: "active", activeFlags: [] } } };
    await rejected(f.session("fork", { request_id: "scope" }), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    const [claim] = Object.values(f.state().jobs.bindingChanges);
    const expected = writeCapable ? [f.workspace, responseCwd, threadCwd, ...(sandbox?.type === "workspaceWrite" ? [writableRoot] : [])] : [];
    assert.deepEqual(new Set(claim.writableCwds), new Set(expected));
    assert.equal(claim.reconciliation.createdThreadId, forkedThreadId);
    for (const cwd of expected) {
      await rejected(peerClient().runTurn({ conversationId: "outside", cwd, role: "dev", prompt: "Blocked" }), "WORKSPACE_BUSY");
    }
    if (!writeCapable) {
      f.plan.newThreadId = "new-unrelated-thread";
      const result = await fixturePeer(f).runTurn({ conversationId: "outside", cwd: threadCwd, role: "dev", prompt: "Allowed" });
      assert.equal(result.status, "completed");
    }
  }]),
  ...["writable", "read-only"].map((source) => ["unresolved " + source + " fork fences peers until failed scope expansion recovers", async (f) => {
    await f.submit();
    if (source === "read-only") await f.client.store.mutate((state) => { state.conversations[conversationId].roles.dev.sandbox = "read-only"; });
    const reportedCwd = siblingWorkspace(f, "returned-workspace");
    const runtimeRoot = siblingWorkspace(f, "runtime-root");
    const unrelated = siblingWorkspace(f, "other-workspace");
    const release = gate();
    const claim = (state = f.state()) => Object.values(state.jobs.bindingChanges ?? {})[0];
    const runPeer = (peer, cwd) => peer.runTurn({ conversationId: "foreign", role: "dev", cwd, prompt: "Peer write" });
    let storageBroken = true;
    f.mutationsFail((state) => storageBroken && !!claim(state)?.reconciliation);
    f.plan.beforeRequest = (method) => method === "thread/fork" ? release.promise : undefined;
    f.plan.forkMetadata = { cwd: reportedCwd, runtimeWorkspaceRoots: [runtimeRoot], thread: { id: forkedThreadId, cwd: reportedCwd,
      status: { type: "active", activeFlags: [] } } };
    const fork = f.session("fork", { request_id: "scope-expansion" });
    void fork.catch(() => {});
    try {
      await until(() => f.count("thread/fork") === 1, "fork in flight before workspace response");
      assert.equal(claim().workspaceScopeUnresolved, true);
      await rejected(runPeer(peerClient(), runtimeRoot), "WORKSPACE_BUSY");
      release.open();
      await rejected(fork, "STORAGE_UNAVAILABLE", (error) => error.requires_reconcile);
      assert.equal(claim().reconciliation, undefined);
      assert.equal(claim().workspaceScopeUnresolved, true);
      for (const cwd of [reportedCwd, runtimeRoot, unrelated]) await rejected(runPeer(peerClient(), cwd), "WORKSPACE_BUSY");
      assert.equal(f.count("turn/start"), 1);
      storageBroken = false;
      assert.equal((await f.session("status")).roles.dev.threadId, threadId);
      assert.equal(claim().workspaceScopeUnresolved, undefined);
      assert.deepEqual(claim().writableCwds, [f.workspace, reportedCwd, runtimeRoot]);
      assert.equal(claim().reconciliation.createdThreadId, forkedThreadId);
      for (const cwd of [f.workspace, reportedCwd, runtimeRoot]) await rejected(runPeer(peerClient(), cwd), "WORKSPACE_BUSY");
      f.plan.newThreadId = "unrelated-thread";
      assert.equal((await runPeer(fixturePeer(f), unrelated)).status, "completed");
    } finally {
      release.open();
      await Promise.allSettled([fork]);
    }
  }]),
  ["fork defers before claiming while a foreign Dev turn runs in a sibling workspace", async (f) => {
    await f.submit();
    const cwd = siblingWorkspace(f, "running-workspace");
    const peer = fixturePeer(f);
    f.plan.newThreadId = "running-peer-thread";
    const { tracker, finish } = await parkTurn(f, peer, "running-peer", cwd);
    try {
      const args = { request_id: "deferred-fork" };
      assert.equal(f.state().jobs.entries[tracker.job.jobId].phase, "running");
      await rejected(f.session("fork", args), "WORKSPACE_BUSY", (error) =>
        error.retryable && !error.requires_reconcile && error.job_id === tracker.job.jobId);
      assert.equal(f.count("thread/fork"), 0);
      assert.deepEqual(f.state().jobs.bindingChanges ?? {}, {});
      assert.equal((await finish()).status, "completed");
      assert.equal((await f.session("fork", args)).forked.threadId, forkedThreadId);
    } finally {
      if (!tracker.sealed) await finish();
    }
  }],
  ["a known-active fork claim blocks a second fork from an unrelated workspace", async (f) => {
    await f.submit();
    const childCwd = siblingWorkspace(f, "child-workspace");
    const peerCwd = siblingWorkspace(f, "other-source");
    const peer = fixturePeer(f);
    f.plan.newThreadId = "other-source-thread";
    await peer.runTurn({ conversationId: "other", role: "dev", cwd: peerCwd, prompt: "Bind other source" });
    f.plan.forkMetadata = { cwd: childCwd, thread: { id: forkedThreadId, cwd: childCwd, status: { type: "active", activeFlags: [] } } };
    await rejected(f.session("fork", { request_id: "first-fork" }), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    const [claim] = Object.values(f.state().jobs.bindingChanges);
    assert.equal(claim.workspaceScopeUnresolved, undefined);
    assert.deepEqual(claim.writableCwds, [f.workspace, childCwd]);
    await rejected(peerSession(peer, "fork", { conversation_id: "other", request_id: "second-fork" }), "WORKSPACE_BUSY",
      (error) => error.retryable && !error.requires_reconcile);
    assert.equal(f.count("thread/fork"), 1);
    assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 1);
  }],
  ...["foreign starting job", "unresolved foreign claim", "known-active foreign claim"].map((conflict) => ["fork final write rechecks for " + conflict, async (f) => {
    await f.submit();
    const { transport, wire } = wireTransport();
    const outside = siblingWorkspace(f, "outside");
    const foreign = new JobStore();
    transport.blocked = true;
    f.plan.onFork = (...args) => transport.request(...args);
    const pending = f.session("fork", { request_id: "last-check" });
    void pending.catch(() => {});
    try {
      await until(() => transport.queue.length, "fork claimed and queued before the foreign snapshot change");
      await foreign.mutate((state) => {
        if (conflict === "foreign starting job") {
          const prior = f.jobIn(state);
          const job = { ...prior, jobId: "foreign-job", owner: foreign.owner, conversationId: "foreign", canonicalCwd: outside,
            writableCwds: [outside], phase: "starting", threadId: "foreign-thread", requestId: undefined, result: undefined };
          state.jobs.entries[job.jobId] = job;
        } else {
          state.jobs.bindingChanges.foreign = { conversationId: "foreign", role: "dev", threadIds: ["foreign-thread"], owner: foreign.owner,
            ...(conflict === "unresolved foreign claim" ? { workspaceScopeUnresolved: true } : { writableCwds: [outside] }) };
        }
      });
      transport.blocked = false;
      transport.flush();
      await until(() => !transport.acquiringWrite, "fork attempted final check");
      if (wire.length) transport.receive(Buffer.from(JSON.stringify({ id: wire[0].id, result: idleForkResponse(f) }) + "\n"));
      await rejected(pending, "WORKSPACE_BUSY", (error) => error.retryable && !error.requires_reconcile);
      assert.equal(wire.length, 0);
      assert.equal(Object.values(f.state().jobs.bindingChanges).some((claim) => claim.conversationId === conversationId), false);
    } finally {
      for (const frame of transport.outstanding) transport.expire(frame);
      await Promise.allSettled([pending]);
    }
  }]),
  ...[undefined, ["relative-root"]].map((runtimeWorkspaceRoots) => ["unverifiable runtime roots keep fork scope unresolved (" +
    (runtimeWorkspaceRoots ? "relative" : "missing") + ")", async (f) => {
    await f.submit();
    f.plan.forkMetadata = { runtimeWorkspaceRoots, thread: { id: forkedThreadId, cwd: f.workspace, status: { type: "systemError" } } };
    await rejected(f.session("fork"), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    const [claim] = Object.values(f.state().jobs.bindingChanges);
    assert.equal(claim.workspaceScopeUnresolved, true);
    assert.equal(claim.reconciliation.createdThreadId, forkedThreadId);
    await rejected(peerClient().runTurn({ conversationId: "peer", cwd: siblingWorkspace(f, "other"), role: "dev", prompt: "Blocked" }), "WORKSPACE_BUSY");
  }]),
  ["a queued write cannot use a visible fork scope expansion before directory sync", async (f) => {
    await f.submit();
    const cwd = siblingWorkspace(f, "queued-workspace");
    const peer = fixturePeer(f);
    const { transport, wire } = wireTransport();
    transport.blocked = true;
    f.plan.newThreadId = "queued-peer-thread";
    f.plan.onTurn = (...args) => transport.request(...args);
    const pending = peer.runTurn({ conversationId: "queued-peer", cwd, role: "dev", prompt: "Queued" });
    void pending.catch(() => {});
    try {
      await until(() => transport.queue.length, "peer queued before fork started");
      await rejected(f.session("fork"), "WORKSPACE_BUSY", (error) => error.retryable);
      const claim = (state = f.state()) => Object.values(state.jobs.bindingChanges ?? {})[0];
      // Stage a peer's scope acknowledgement independently of fork admission.
      await f.client.store.mutate((state) => {
        state.jobs.bindingChanges = { staged: { conversationId, role: "dev", threadIds: [threadId],
          owner: f.client.store.owner, workspaceScopeUnresolved: true } };
      });
      let broken = true;
      const failures = f.directorySyncFails((state) => broken && !!claim(state)?.reconciliation);
      await rejected(f.client.store.mutate((state) => {
        const staged = claim(state);
        staged.reconciliation = { error: { code: "PROTOCOL_ERROR", message: "Uncertain", retryable: false, requires_reconcile: true } };
        staged.writableCwds = [f.workspace];
        delete staged.workspaceScopeUnresolved;
      }), "STORAGE_UNAVAILABLE");
      assert.equal(claim().workspaceScopeUnresolved, undefined);
      assert.deepEqual(claim().writableCwds, [f.workspace]);
      const before = failures();
      transport.blocked = false;
      transport.flush();
      await until(() => !transport.acquiringWrite, "queued frame attempted final durability barrier");
      if (wire.length) transport.receive(Buffer.from(JSON.stringify({ id: wire[0].id, result: { turn: terminal() } }) + "\n"));
      await rejected(pending, "STORAGE_UNAVAILABLE");
      assert.equal(wire.length, 0);
      assert.ok(failures() > before);
      broken = false;
      await f.session("status");
      f.plan.onTurn = undefined;
      const result = await peer.runTurn({ conversationId: "queued-peer", cwd, role: "dev", prompt: "After sync" });
      assert.equal(result.status, "completed");
    } finally {
      for (const frame of transport.outstanding) transport.expire(frame);
      await Promise.allSettled([pending]);
    }
  }],
  ...[-32700, -32600, -32601, -32602].map((code) => ["definite fork rejection " + code + " releases workspace and replays once", async (f) => {
    await f.submit();
    const { transport, wire } = wireTransport();
    const message = "Definitely rejected " + code;
    f.plan.onFork = async (method, params, options) => {
      const response = transport.request(method, params, options);
      await until(() => wire.length, "fork reached stdin");
      transport.receive(Buffer.from(JSON.stringify({ id: wire.at(-1).id, error: { code, message } }) + "\n"));
      return response;
    };
    const args = { request_id: "definite-fork-rejection" };
    const definite = (error) => !error.requires_reconcile && !error.retryable && error.message === message;
    await rejected(f.session("fork", args), "PROTOCOL_ERROR", definite);
    const peer = fixturePeer(f);
    await f.client.shutdown();
    await rejected(peerSession(peer, "fork", args), "PROTOCOL_ERROR", definite);
    await rejected(peerSession(peer, "fork", { ...args, cwd: f.workspace }), "IDEMPOTENCY_CONFLICT");
    assert.equal(wire.length, 1);
    assert.deepEqual(f.state().jobs.bindingChanges, {});
    assert.equal(f.state().conversations[conversationId].roles.dev.threadId, threadId);
    const [outcome] = Object.values(f.state().jobs.bindingOutcomes);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.createdThreadId, undefined);
    assert.ok(definite(outcome.error));
    f.plan.newThreadId = "new-unrelated-thread";
    const result = await peer.runTurn({ conversationId: "outside", cwd: f.workspace, role: "dev", prompt: "Allowed" });
    assert.equal(result.status, "completed");
  }]),
  ["a fork can bind an explicitly notLoaded child", async (f) => {
    await f.submit();
    f.plan.forkMetadata = { thread: { id: forkedThreadId, cwd: f.workspace, status: { type: "notLoaded" } } };
    assert.equal((await f.session("fork")).forked.threadId, forkedThreadId);
    assert.deepEqual(f.state().jobs.bindingChanges, {});
  }],
  ["idle workspaceWrite fork and resume persist all writable roots in both slot and job", async (f) => {
    await f.submit();
    const sandboxRoot = siblingWorkspace(f, "sandbox-root");
    const runtimeRoot = siblingWorkspace(f, "runtime-root");
    const resumedRoot = siblingWorkspace(f, "resumed-root");
    const sandbox = { type: "workspaceWrite", writableRoots: [sandboxRoot] };
    await f.client.store.mutate((state) => { state.conversations[conversationId].roles.dev.sandbox = "workspace-write"; });
    f.plan.forkMetadata = { ...idleForkResponse(f), sandbox, runtimeWorkspaceRoots: [f.workspace, runtimeRoot] };
    const fork = await f.session("fork", { request_id: "workspace-write-child" });
    const forkRoots = [f.workspace, runtimeRoot, sandboxRoot];
    assert.deepEqual(fork.forked.writableCwds, forkRoots);
    assert.deepEqual(f.state().conversations[conversationId].roles.dev.writableCwds, forkRoots);
    f.plan.onThreadMetadata = (response) => ({ ...response, sandbox, runtimeWorkspaceRoots: [f.workspace, runtimeRoot, resumedRoot] });
    const { tracker, finish } = await parkTurn(f, f.client, conversationId, f.workspace);
    try {
      const expected = [...forkRoots, resumedRoot];
      assert.deepEqual(f.state().jobs.entries[tracker.job.jobId].writableCwds, expected);
      assert.deepEqual(f.state().conversations[conversationId].roles.dev.writableCwds, expected);
      for (const cwd of expected.slice(1)) {
        await rejected(peerClient().runTurn({ conversationId: "competing-peer", cwd, role: "dev", prompt: "Blocked" }),
          "WORKSPACE_BUSY", (error) => error.job_id === tracker.job.jobId);
      }
      assert.equal(f.count("thread/resume"), 1);
      assert.equal(f.count("turn/start"), 2);
    } finally { assert.equal((await finish()).status, "completed"); }
  }],
  ...["thread/start", "thread/resume"].map((method) => [method + " cannot dispatch over a peer in a newly reported root", async (f) => {
    if (method === "thread/resume") {
      await f.submit();
      f.client.loadedThreads.clear();
    }
    const cwd = siblingWorkspace(f, "other-root");
    const peer = fixturePeer(f);
    f.plan.newThreadId = "other-thread";
    const { tracker, finish } = await parkTurn(f, peer, "other-peer", cwd);
    f.plan.newThreadId = threadId;
    const secondary = (response) => ({ ...response, thread: { ...response.thread,
      environments: [{ environmentId: "local", cwd: f.workspace, runtimeWorkspaceRoots: [cwd] }] } });
    if (method === "thread/start") f.plan.onThreadStart = secondary;
    else f.plan.onThreadMetadata = secondary;
    try {
      const count = f.count("turn/start");
      await rejected(f.submit("conflicting-metadata"), "WORKSPACE_BUSY", (error) => !!error.job_id);
      assert.equal(f.count("turn/start"), count);
      assert.equal(f.client.loadedThreads.has(threadId), false);
      const record = Object.values(f.state().jobs.entries).find((job) => job.requestId === "conflicting-metadata");
      assert.equal(record.phase, "rejected");
      assert.equal((await finish()).status, "completed");
      f.plan.response = { ...terminal(), id: "after-conflict-turn" };
      const next = await f.submit("after-conflict");
      assert.equal(next.status, "completed");
      assert.deepEqual(f.state().jobs.entries[next.job_id].writableCwds, [f.workspace, cwd]);
      assert.deepEqual(f.state().conversations[conversationId].roles.dev.writableCwds, [f.workspace, cwd]);
    } finally { if (!tracker.sealed) await finish(); }
  }]),
  ["peer reset and reattach invalidate a cached binding and retain its verified roots", async (f) => {
    const outside = siblingWorkspace(f, "cached-root");
    f.plan.onThreadStart = (reply) => ({ ...reply, runtimeWorkspaceRoots: [outside] });
    await f.submit();
    const oldRevision = f.client.loadedThreads.get(threadId).bindingRevision;
    assert.deepEqual(f.client.loadedThreads.get(threadId).writableCwds, [f.workspace, outside]);
    const peer = fixturePeer(f);
    await peerSession(peer, "reset", { confirm_reset: true, role: "dev" });
    const { attached } = await peerSession(peer, "attach", { thread_id: threadId, cwd: f.workspace });
    assert.notEqual(attached.bindingRevision, oldRevision);
    assert.deepEqual(attached.writableCwds, [f.workspace]);
    f.plan.onThreadStart = undefined;
    f.plan.newThreadId = "outside-writer";
    const { tracker, finish } = await parkTurn(f, peer, "outside-writer", outside);
    try {
      const started = f.count("turn/start");
      const resumed = f.count("thread/resume");
      await rejected(f.submit("after-peer-reset"), "WORKSPACE_BUSY", (error) => !!error.job_id);
      assert.equal(f.count("thread/resume"), resumed + 1);
      assert.equal(f.count("turn/start"), started);
      assert.equal(f.client.loadedThreads.get(threadId).bindingRevision, oldRevision);
      assert.equal((await finish()).status, "completed");
      f.plan.response = { ...terminal(), id: "after-reattach-turn" };
      const result = await f.submit("after-peer-finish");
      assert.equal(result.status, "completed");
      assert.deepEqual(f.state().jobs.entries[result.job_id].writableCwds, [f.workspace, outside]);
      assert.deepEqual(f.state().conversations[conversationId].roles.dev.writableCwds, [f.workspace, outside]);
    } finally { if (!tracker.sealed) await finish(); }
  }],
  ["active resume retains its pre-write workspace fence if reconciliation settlement fails", async (f) => {
    await f.submit();
    f.client.loadedThreads.clear();
    const outside = siblingWorkspace(f, "resume-root");
    const independent = siblingWorkspace(f, "independent");
    const job = (state = f.state()) => Object.values(state.jobs.entries).find((item) => item.requestId === "active-resume");
    let broken = true;
    f.mutationsFail((state) => broken && job(state)?.phase === "unknown");
    f.plan.beforeRequest = (method) => {
      if (method === "thread/resume") assert.equal(job().workspaceScopeUnresolved, true);
    };
    f.plan.onThreadMetadata = (reply) => ({ ...reply, runtimeWorkspaceRoots: [outside],
      thread: { ...reply.thread, status: { type: "active", activeFlags: [] } } });
    await rejected(f.submit("active-resume"), "STORAGE_UNAVAILABLE", (error) => error.requires_reconcile);
    assert.equal(job().phase, "preparing");
    assert.equal(job().workspaceScopeUnresolved, true);
    for (const cwd of [outside, independent]) {
      await rejected(peerClient().runTurn({ conversationId: "peer", role: "dev", cwd, prompt: "Blocked" }), "WORKSPACE_BUSY");
    }
    broken = false;
    assert.equal((await f.session("status")).roles.dev.threadId, threadId);
    assert.equal(job().phase, "unknown");
    assert.equal(job().workspaceScopeUnresolved, undefined);
    assert.deepEqual(job().writableCwds, [f.workspace, outside]);
    await rejected(peerClient().runTurn({ conversationId: "peer", role: "dev", cwd: outside, prompt: "Still blocked" }), "WORKSPACE_BUSY");
    assert.equal(f.count("turn/start"), 1);
    f.plan.newThreadId = "independent-thread";
    assert.equal((await fixturePeer(f).runTurn({ conversationId: "peer", role: "dev", cwd: independent,
      prompt: "Known unrelated workspace" })).status, "completed");
  }],
  ...["thread/read", "thread/resume"].map((method) => [method + " invalid thread ID never replaces the known thread", async (f) => {
    await f.submit();
    f.client.loadedThreads.clear();
    f.plan.onThreadMetadata = (reply) => ({ ...reply, thread: { ...reply.thread, id: "   " } });
    if (method === "thread/read") {
      await rejected(f.session("attach", { thread_id: attachedThreadId }), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
      const [claim] = Object.values(peerClient().store.read().jobs.bindingChanges);
      assert.equal(claim.workspaceScopeUnresolved, true);
      assert.equal(claim.reconciliation.observedThreadId, undefined);
      assert.equal(f.count("thread/resume"), 0);
    } else {
      await rejected(f.submit("blank-resume"), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
      const job = Object.values(peerClient().store.read().jobs.entries).find((entry) => entry.requestId === "blank-resume");
      assert.equal(job.threadId, threadId);
      assert.equal(job.workspaceScopeUnresolved, true);
    }
    assert.equal(peerClient().store.read().conversations[conversationId].roles.dev.threadId, threadId);
    assert.equal(f.count("turn/start"), 1);
  }]),
  ...[["read active", "thread/read", "active"], ["resume active with sandbox mismatch", "thread/resume", "active"],
    ["resume system error", "thread/resume", "systemError"], ["resume missing status", "thread/resume", undefined],
    ["resume active with a failed claim expansion", "thread/resume", "active"]].map(([label, stage, status]) =>
    ["attach retains the observed target and workspace roots after " + label, async (f) => {
      await f.submit();
      const outside = siblingWorkspace(f, "attach-root");
      const args = { thread_id: attachedThreadId, request_id: "unsafe-attach" };
      const claim = (state = f.state()) => Object.values(state.jobs.bindingChanges ?? {})[0];
      let broken = label.includes("failed claim expansion");
      if (broken) f.mutationsFail((state) => broken && !!claim(state)?.reconciliation);
      f.plan.beforeRequest = (method) => {
        if (method === "thread/read" || method === "thread/resume") assert.equal(claim().workspaceScopeUnresolved, true);
      };
      f.plan.onThreadMetadata = (reply, method) => method === stage ? { ...reply, sandbox: { type: "workspaceWrite", writableRoots: [outside] },
        thread: { ...reply.thread, status: status && { type: status } } } : reply;
      const code = status === "active" ? "THREAD_BUSY" : "PROTOCOL_ERROR";
      await rejected(f.session("attach", args), broken ? "STORAGE_UNAVAILABLE" : code, (error) => error.requires_reconcile);
      const contender = () => peerClient().runTurn({ conversationId: "outside", role: "dev", cwd: outside, prompt: "Blocked" });
      if (broken) {
        assert.equal(claim().workspaceScopeUnresolved, true);
        assert.equal(claim().reconciliation, undefined);
        await rejected(contender(), "WORKSPACE_BUSY");
        broken = false;
        await f.session("status");
      }
      assert.equal(f.state().conversations[conversationId].roles.dev.threadId, threadId);
      assert.equal(claim().reconciliation.observedThreadId, attachedThreadId);
      assert.equal(claim().workspaceScopeUnresolved, undefined);
      assert.deepEqual(claim().writableCwds, [f.workspace, outside]);
      await rejected(contender(), "WORKSPACE_BUSY");
      await rejected(peerSession(peerWithoutWaitBudget(), "attach", args), code, (error) => error.requires_reconcile);
      assert.equal(f.count("thread/resume"), stage === "thread/resume" ? 1 : 0);
    }]),
  ["attach keeps local roots reported only by thread/read", async (f) => {
    const cwd = siblingWorkspace(f, "read-environment-cwd");
    const root = siblingWorkspace(f, "read-environment-root");
    f.plan.onThreadMetadata = (response, method) => method === "thread/read" ? { thread: { ...response.thread,
      environments: [{ environmentId: "local", cwd, runtimeWorkspaceRoots: [root] }] } } : response;
    const { attached } = await f.session("attach", { thread_id: attachedThreadId, cwd: f.workspace });
    assert.deepEqual(attached.writableCwds, [f.workspace, cwd, root]);
    const { tracker, finish } = await parkTurn(f, f.client, conversationId, f.workspace);
    try {
      assert.deepEqual(f.state().jobs.entries[tracker.job.jobId].writableCwds, attached.writableCwds);
      for (const target of [cwd, root]) {
        await rejected(peerClient().runTurn({ conversationId: "foreign", cwd: target, role: "dev", prompt: "Blocked" }), "WORKSPACE_BUSY");
      }
    } finally { assert.equal((await finish()).status, "completed"); }
  }],
  ...["verified active", "unverified active", "unverified idle"].map((mode) => ["fork workspace scope handles " + mode + " local environments", async (f) => {
    await f.submit();
    const envCwd = siblingWorkspace(f, "env-cwd");
    const root = siblingWorkspace(f, "env-root");
    const unverified = mode !== "verified active";
    const environments = [{ environmentId: "local", cwd: envCwd, runtimeWorkspaceRoots: [root] }];
    if (unverified) environments.push(mode === "unverified idle" ? { environmentId: "foreign", cwd: envCwd, runtimeWorkspaceRoots: [] } :
      { environmentId: "local", cwd: path.join(root, "missing"), runtimeWorkspaceRoots: [] });
    f.plan.forkMetadata = { thread: { id: forkedThreadId, cwd: f.workspace, environments,
      status: mode === "unverified idle" ? { type: "idle" } : { type: "active", activeFlags: [] } } };
    const args = { request_id: "local-environment" };
    await rejected(f.session("fork", args), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    await rejected(peerSession(peerWithoutWaitBudget(), "fork", args), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    const [claim] = Object.values(f.state().jobs.bindingChanges);
    assert.equal(claim.workspaceScopeUnresolved, unverified ? true : undefined);
    assert.deepEqual(claim.writableCwds, [f.workspace, envCwd, root]);
    assert.equal(claim.reconciliation.createdThreadId, forkedThreadId);
    assert.equal(f.state().conversations[conversationId].roles.dev.threadId, threadId);
    const blocked = [envCwd, root, ...(unverified ? [siblingWorkspace(f, "unrelated")] : [])];
    for (const cwd of blocked) {
      await rejected(peerClient().runTurn({ conversationId: "foreign", cwd, role: "dev", prompt: "Blocked" }), "WORKSPACE_BUSY");
    }
  }]),
  ...["start", "resume", "attach"].map((operation) => ["unverifiable selected environment blocks " + operation + " publication", async (f) => {
    if (operation === "resume") {
      await f.submit();
      f.client.loadedThreads.clear();
    }
    const invalid = (response) => ({ ...response, thread: { ...response.thread,
      environments: [{ environmentId: "local", cwd: f.workspace, runtimeWorkspaceRoots: [""] }] } });
    if (operation === "start") f.plan.onThreadStart = invalid;
    else f.plan.onThreadMetadata = invalid;
    const count = f.count("turn/start");
    if (operation === "attach") {
      await rejected(f.session("attach", { thread_id: attachedThreadId }), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
      assert.equal(Object.values(f.state().jobs.bindingChanges)[0].workspaceScopeUnresolved, true);
      assert.equal(f.count("thread/resume"), 0);
    } else {
      await rejected(f.submit("unverifiable-environment"), "DISPATCH_UNKNOWN", (error) => error.requires_reconcile);
      const [job] = Object.values(f.state().jobs.entries).filter((entry) => entry.phase === "unknown");
      assert.equal(job.workspaceScopeUnresolved, true);
      assert.equal(job.threadId, threadId);
    }
    assert.equal(f.count("turn/start"), count);
    assert.equal(f.state().conversations[conversationId].roles.dev?.threadId, operation === "resume" ? threadId : undefined);
    await rejected(peerClient().runTurn({ conversationId: "unrelated", cwd: siblingWorkspace(f, "unrelated"), role: "dev", prompt: "Blocked" }), "WORKSPACE_BUSY");
  }]),
  ...["initial commit", "commit recovery"].flatMap((boundary) => ["thread", "workspace"].map((conflict) =>
    ["late fork " + conflict + " reservation blocks peer attach " + boundary, async (f) => {
      await f.submit();
      const cwd = siblingWorkspace(f, "peer-workspace");
      const role = conflict === "thread" ? "review" : "dev";
      const target = conflict === "thread" ? forkedThreadId.toUpperCase() : attachedThreadId;
      const args = { conversation_id: "attaching-peer", role, thread_id: target, cwd, request_id: "paused-attach" };
      const peer = fixturePeer(f);
      f.plan.onThreadMetadata = (response) => ({ ...response, cwd, thread: { ...response.thread, cwd },
        ...(role === "review" && { model: "gpt-6.2-astra", sandbox: { type: "readOnly" }, approvalPolicy: "never" }) });
      const release = gate();
      let broken = boundary === "commit recovery";
      if (broken) f.mutationsFail((state) => broken && state.conversations[args.conversation_id]?.roles[role]?.threadId === target, peer);
      else f.plan.beforeRequest = (method) => method === "thread/resume" ? release.promise : undefined;
      const attaching = peerSession(peer, "attach", args);
      void attaching.catch(() => {});
      const code = conflict === "thread" ? "THREAD_BUSY" : "WORKSPACE_BUSY";
      try {
        await until(() => f.count("thread/resume") === 1, "peer attach resume before commit");
        if (broken) await rejected(attaching, "STORAGE_UNAVAILABLE");
        await rejected(f.session("fork", { request_id: "late-reservation" }), "WORKSPACE_BUSY", (error) => error.retryable);
        // Stage a peer claim independently to exercise attach's final conflict check.
        await f.client.store.mutate((state) => {
          state.jobs.bindingChanges.staged = { conversationId, role: "dev", threadIds: [threadId, forkedThreadId],
            owner: f.client.store.owner, writableCwds: [cwd], reconciliation: { createdThreadId: forkedThreadId,
              error: { code: "PROTOCOL_ERROR", message: "Active child", retryable: false, requires_reconcile: true } } };
        });
        assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 2);
        if (broken) {
          broken = false;
          assert.deepEqual((await peerSession(peer, "status", { conversation_id: args.conversation_id })).roles, {});
        } else {
          release.open();
          await rejected(attaching, code);
        }
        await rejected(peerSession(peerClient(), "attach", args), code, (error) => !error.requires_reconcile);
        const state = f.state();
        assert.equal(state.conversations[args.conversation_id].roles[role], undefined);
        const [claim] = Object.values(state.jobs.bindingChanges);
        assert.equal(Object.keys(state.jobs.bindingChanges).length, 1);
        assert.equal(claim.reconciliation.createdThreadId, forkedThreadId);
        const [receipt] = Object.values(state.jobs.bindingOutcomes);
        assert.equal(receipt.error.code, code);
        assert.equal(f.count("thread/resume"), 1);
        assert.equal(f.count("thread/fork"), 0);
      } finally {
        release.open();
        await Promise.allSettled([attaching]);
      }
    }])),
  ...["fresh thread reply", "preparing to starting", "queued turn/start"].map((boundary) =>
    ["late fork workspace reservation blocks peer turn at " + boundary, async (f) => {
      await f.submit();
      const cwd = siblingWorkspace(f, "peer-workspace");
      const peer = fixturePeer(f);
      const release = gate();
      const reached = gate();
      const { transport, wire } = wireTransport();
      let dispatched;
      f.plan.newThreadId = "peer-turn-thread";
      if (boundary === "fresh thread reply") {
        f.plan.beforeRequest = (method) => {
          if (method === "thread/start") { reached.open(); return release.promise; }
        };
      } else if (boundary === "preparing to starting") {
        const prepare = peer.prepareThread.bind(peer);
        peer.prepareThread = async (...args) => {
          const slot = await prepare(...args);
          reached.open();
          await release.promise;
          return slot;
        };
      } else {
        transport.blocked = true;
        f.plan.onTurn = (method, params, options) => {
          dispatched = transport.request(method, params, options);
          reached.open();
          return dispatched;
        };
      }
      const pending = peer.runTurn({ conversationId: "turn-peer", cwd, role: "dev", prompt: "Must never dispatch" });
      void pending.catch(() => {});
      const job = () => Object.values(f.state().jobs.entries).find((item) => item.conversationId === "turn-peer");
      try {
        await Promise.race([reached.promise, pending]);
        assert.equal(job().phase, dispatched ? "starting" : "preparing");
        f.plan.forkMetadata = { cwd, thread: { id: forkedThreadId, cwd, status: { type: "active", activeFlags: [] } } };
        if (dispatched) {
          await rejected(f.session("fork", { request_id: "late-reservation" }), "WORKSPACE_BUSY", (error) => error.retryable);
          await f.client.store.mutate((state) => {
            state.jobs.bindingChanges = { staged: { conversationId, role: "dev", threadIds: [threadId, forkedThreadId],
              owner: f.client.store.owner, writableCwds: [cwd] } };
          });
        } else await rejected(f.session("fork", { request_id: "late-reservation" }), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
        release.open();
        if (dispatched) {
          transport.blocked = false;
          transport.flush();
          await until(() => !transport.acquiringWrite, "queued turn passed the final reservation check");
          if (wire.length) transport.receive(Buffer.from(JSON.stringify({ id: wire[0].id, result: { turn: terminal() } }) + "\n"));
        }
        await rejected(pending, "WORKSPACE_BUSY", (error) => !error.requires_reconcile);
        assert.equal(job().phase, "rejected");
        assert.equal(job().failure.code, "WORKSPACE_BUSY");
        assert.equal(wire.length, 0);
        assert.equal(f.count("turn/start"), dispatched ? 2 : 1);
        if (boundary === "fresh thread reply") assert.equal(f.state().conversations["turn-peer"].roles.dev, undefined);
        assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 1);
      } finally {
        release.open();
        if (transport.queue.length) transport.expire(transport.queue[0]);
        await Promise.allSettled([pending]);
      }
    }]),
  ["binding workspace lists are validated and legacy single-path claims still block writes", async (f) => {
    await f.submit();
    f.plan.forkMetadata = { thread: { id: forkedThreadId, cwd: f.workspace, status: { type: "systemError" } } };
    await rejected(f.session("fork"), "PROTOCOL_ERROR", (error) => error.requires_reconcile);
    const snapshot = f.state();
    const [claim] = Object.values(snapshot.jobs.bindingChanges);
    const file = path.join(f.data, "state.json");
    for (const value of [f.workspace, [123], ["relative"], [f.workspace + "\0"]]) {
      claim.writableCwds = value;
      fs.writeFileSync(file, JSON.stringify(snapshot));
      assert.throws(f.state, (error) => error.code === "STORAGE_UNAVAILABLE");
    }
    delete claim.writableCwds;
    claim.writableCwd = f.workspace;
    fs.writeFileSync(file, JSON.stringify(snapshot));
    assert.equal(Object.values(f.state().jobs.bindingChanges)[0].writableCwd, f.workspace);
    await rejected(peerClient().runTurn({ conversationId: "legacy-peer", cwd: f.workspace, role: "dev", prompt: "Blocked" }), "WORKSPACE_BUSY");
  }],
  ...["status", "retry", "shutdown"].map((firstRecovery) =>
    ["fork receipt recovery after a peer attaches the child converges via " + firstRecovery, async (f) => {
      await f.submit();
      const original = f.state().conversations[conversationId].roles.dev;
      const args = { request_id: "fork-commit-conflict" };
      let broken = true;
      f.mutationsFail((state) => broken && state.conversations[conversationId]?.roles.dev?.threadId === forkedThreadId);
      await rejected(f.session("fork", args), "STORAGE_UNAVAILABLE");
      assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 1);
      assert.deepEqual(f.state().jobs.bindingOutcomes, {});
      const peer = fixturePeer(f);
      f.plan.onThreadMetadata = (response) => ({ ...response, model: "gpt-6.2-astra", sandbox: { type: "readOnly" }, approvalPolicy: "never" });
      const attached = await peerSession(peer, "attach", { conversation_id: "competing-peer", role: "review", thread_id: forkedThreadId, cwd: f.workspace });
      assert.equal(attached.attached.threadId, forkedThreadId);
      broken = false;
      const conflict = (error) => error.requires_reconcile && error.message.includes("bound to another conversation");
      if (firstRecovery === "status") assert.equal((await f.session("status")).roles.dev.threadId, threadId);
      if (firstRecovery === "retry") await rejected(f.session("fork", args), "PROTOCOL_ERROR", conflict);
      if (firstRecovery === "shutdown") await f.client.shutdown();
      const current = f.state();
      const failure = Object.values(current.jobs.bindingOutcomes).find((entry) => entry.requestId === args.request_id);
      assert.equal(failure.status, "failed");
      assert.equal(failure.createdThreadId, forkedThreadId);
      assert.ok(conflict(failure.error));
      assert.deepEqual(current.jobs.bindingChanges, {});
      assert.deepEqual(current.conversations[conversationId].roles.dev, original);
      assert.deepEqual(current.conversations["competing-peer"].roles.review, attached.attached);
      assert.equal((await f.session("status")).roles.dev.threadId, original.threadId);
      await rejected(f.session("fork", args), "PROTOCOL_ERROR", conflict);
      await rejected(peerSession(peerClient(), "fork", args), "PROTOCOL_ERROR", conflict);
      await f.client.shutdown();
      assert.equal(f.count("thread/fork"), 1);
    }]),
  ["verified attach recovery records a slot conflict without replacing the newer binding", async (f) => {
    await f.submit();
    const original = f.state().conversations[conversationId].roles.dev;
    const args = { request_id: "attach-commit-conflict", thread_id: attachedThreadId };
    let broken = true;
    f.mutationsFail((state) => broken && state.conversations[conversationId]?.roles.dev?.threadId === attachedThreadId);
    await rejected(f.session("attach", args), "STORAGE_UNAVAILABLE");
    assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 1);
    // Simulate a competing snapshot update; normal MCP operations honor the held attach claim.
    const newer = { ...original, threadId: "newer-slot" };
    await new JobStore().mutate((state) => { state.conversations[conversationId].roles.dev = newer; });
    broken = false;
    assert.equal((await f.session("status")).roles.dev.threadId, newer.threadId);
    await rejected(peerSession(peerClient(), "attach", args), "THREAD_BUSY", (error) => !error.requires_reconcile && !error.retryable);
    const state = f.state();
    assert.deepEqual(state.conversations[conversationId].roles.dev, newer);
    assert.deepEqual(state.jobs.bindingChanges, {});
    const [failure] = Object.values(state.jobs.bindingOutcomes);
    assert.equal(failure.status, "failed");
    assert.equal(failure.createdThreadId, undefined);
    assert.equal(f.count("thread/resume"), 1);
    await f.client.shutdown();
  }],
  ...["healthy storage", "failed write", "lost acknowledgement"].map((mode) =>
    ["invalid fork metadata records one reconciliation failure with " + mode, async (f) => {
      await f.submit();
      const original = f.state().conversations[conversationId].roles.dev;
      const args = { request_id: "invalid-fork" };
      const badOutcome = (state) => Object.values(state.jobs?.bindingOutcomes ?? {}).some((outcome) => outcome.status === "failed");
      let broken = mode !== "healthy storage";
      let failures;
      if (mode === "failed write") f.mutationsFail((state) => broken && badOutcome(state));
      if (mode === "lost acknowledgement") failures = f.directorySyncFails((state) => broken && badOutcome(state));
      f.plan.forkMetadata = { model: "unexpected-model" };
      const needsReconciliation = (error) => error.requires_reconcile && !error.retryable && error.message.includes("settings differ");
      await rejected(f.session("fork", args), broken ? "STORAGE_UNAVAILABLE" : "PROTOCOL_ERROR", broken ? undefined : needsReconciliation);
      assert.deepEqual(f.state().conversations[conversationId].roles.dev, original);
      assert.equal(f.count("thread/fork"), 1);
      if (mode === "failed write") {
        assert.equal(Object.keys(f.state().jobs.bindingChanges).length, 1);
        assert.equal(Object.keys(f.state().jobs.bindingOutcomes).length, 0);
        assert.equal(f.client.bindingRecoveries.size, 1);
      } else {
        assert.deepEqual(f.state().jobs.bindingChanges, {});
        assert.ok(badOutcome(f.state()));
      }
      const peer = peerClient();
      if (mode === "lost acknowledgement") {
        const before = failures();
        const changed = { ...args, thread_id: attachedThreadId };
        await rejected(f.session("attach", changed), "IDEMPOTENCY_CONFLICT");
        await rejected(peerSession(peer, "attach", changed), "IDEMPOTENCY_CONFLICT");
        assert.equal(failures(), before);
        await rejected(peerSession(peer, "fork", args), "STORAGE_UNAVAILABLE");
        assert.equal(failures() - before, 1);
      }
      broken = false;
      await rejected(f.session("fork", args), "PROTOCOL_ERROR", needsReconciliation);
      await rejected(peerSession(peer, "fork", args), "PROTOCOL_ERROR", needsReconciliation);
      const [outcome] = Object.values(f.state().jobs.bindingOutcomes);
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.createdThreadId, forkedThreadId);
      assert.equal(outcome.result, undefined);
      assert.equal(outcome.error.code, "PROTOCOL_ERROR");
      assert.ok(needsReconciliation(outcome.error));
      assert.deepEqual(f.state().jobs.bindingChanges, {});
      assert.deepEqual(f.state().conversations[conversationId].roles.dev, original);
      assert.equal(f.count("thread/fork"), 1);
    }]),
  ["binding outcome schema defaults old jobs and rejects malformed receipts", async (f) => {
    await f.submit();
    const stateFile = path.join(f.data, "state.json");
    const old = f.state();
    delete old.jobs.bindingOutcomes;
    fs.writeFileSync(stateFile, JSON.stringify(old));
    assert.deepEqual(f.state().jobs.bindingOutcomes, {});
    await f.session("fork", { request_id: "validated" });
    const good = f.state();
    const [id, outcome] = Object.entries(good.jobs.bindingOutcomes)[0];
    try {
      for (const bad of [
        { [id]: { ...outcome, opId: "wrong" } },
        { [id]: { ...outcome, action: "reset" } },
        { [id]: { ...outcome, payloadHash: "bad hash" } },
        { [id]: { ...outcome, committedAt: "bad date" } },
        { [id]: { ...outcome, result: { ...outcome.result, role: "wrong" } } },
        { [id]: { ...outcome, status: "failed", createdThreadId: forkedThreadId, error: { code: "PROTOCOL_ERROR" } } },
        { [id]: outcome, duplicate: { ...outcome, opId: "duplicate", action: "attach", role: "review", result: { ...outcome.result, role: "review" } } },
      ]) {
        fs.writeFileSync(stateFile, JSON.stringify({ ...good, jobs: { ...good.jobs, bindingOutcomes: bad } }));
        assert.throws(f.state, (error) => error.code === "STORAGE_UNAVAILABLE" && error.message.includes("binding outcomes"));
      }
    } finally {
      fs.writeFileSync(stateFile, JSON.stringify(good));
    }
  }],
  ["binding claim schema rejects invalid metadata and duplicate conversation request IDs", async (f) => {
    await f.submit();
    const file = path.join(f.data, "state.json");
    const good = f.state();
    const claim = { conversationId, role: "dev", threadIds: [threadId], owner: f.client.store.owner,
      requestId: "duplicate-binding", payloadHash: "a".repeat(64) };
    try {
      for (const changes of [
        { first: { ...claim, payloadHash: undefined } },
        { first: { ...claim, requestId: 77 } },
        { first: { ...claim, payloadHash: "not-a-digest" } },
        { first: { ...claim, requestId: undefined } },
        { first: claim, second: { ...claim, role: "review", payloadHash: "b".repeat(64) } },
      ]) {
        fs.writeFileSync(file, JSON.stringify({ ...good, jobs: { ...good.jobs, bindingChanges: changes } }));
        assert.throws(f.state, (error) => error.code === "STORAGE_UNAVAILABLE" && error.message.includes("binding reservations"));
      }
    } finally {
      fs.writeFileSync(file, JSON.stringify(good));
    }
  }],
  ["pre-tool-use protects workspace writes until disable is synced", async (f) => {
    const hook = () => evaluateHook("pre-tool-use", {
      conversationId, workspacePaths: [f.workspace],
      toolCall: { name: "write_file", args: { Path: path.join(f.workspace, "source.ts") } },
    });
    await f.session("enable", { cwd: f.workspace });
    assert.equal(hook().decision, "deny");
    let broken = true;
    const failures = f.directorySyncFails((state) => broken && state.conversations[conversationId]?.enabled === false);
    await rejected(f.session("disable"), "STORAGE_UNAVAILABLE");
    assert.equal(f.state().conversations[conversationId].enabled, false);
    const before = failures();
    const denied = hook();
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /storage unavailable/);
    assert.equal(failures() - before, 1);
    broken = false;
    assert.deepEqual(hook(), {});
  }],
  ["pre-tool-use keeps default protection without syncing a nonexistent snapshot", async (f) => {
    assert.equal(fs.existsSync(path.join(f.data, "state.json")), false);
    assert.equal(fs.existsSync(path.join(f.data, "config.json")), false);
    const failures = f.directorySyncFails(() => true);
    assert.equal(evaluateHook("pre-tool-use", {
      conversationId, workspacePaths: [f.workspace],
      toolCall: { name: "write_file", args: { Path: path.join(f.workspace, "source.ts") } },
    }).decision, "deny");
    assert.equal(failures(), 0);
  }],
  ...["set_default_enabled", "remove_workspace"].map((action) =>
    ["pre-tool-use protects writes until configuration-only " + action + " is synced", async (f) => {
      const config = (action, args = {}) => handleToolCall("codex_config", { action, ...args }, f.client);
      const hook = () => evaluateHook("pre-tool-use", {
        conversationId, workspacePaths: [f.workspace],
        toolCall: { name: "write_file", args: { Path: path.join(f.workspace, "source.ts") } },
      });
      const stateFile = path.join(f.data, "state.json");
      if (action === "remove_workspace") {
        await config("set_default_enabled", { default_enabled: false });
        await config("add_workspace", { workspace: f.workspace });
      }
      assert.equal(fs.existsSync(stateFile), false);
      assert.equal(hook().decision, "deny");
      let broken = true;
      const failures = f.directorySyncFails(() => {
        const current = loadConfig();
        return broken && !current.defaultEnabled && !current.enabledWorkspaces.includes(f.workspace);
      });
      await rejected(config(action, action === "remove_workspace" ? { workspace: f.workspace } : { default_enabled: false }),
        "STORAGE_UNAVAILABLE");
      assert.equal(fs.existsSync(stateFile), false);
      assert.equal(loadConfig().defaultEnabled, false);
      assert.equal(loadConfig().enabledWorkspaces.includes(f.workspace), false);
      const before = failures();
      const denied = hook();
      assert.equal(denied.decision, "deny");
      assert.match(denied.reason, /storage unavailable/);
      assert.equal(failures() - before, 1);
      broken = false;
      assert.deepEqual(hook(), {});
      assert.equal(fs.existsSync(stateFile), false);
    }]),
  ["peer status and Hook withhold a visible question until directory sync succeeds", async (f) => {
    await f.activate();
    let broken = true;
    const failures = f.directorySyncFails((state) => broken && f.questions(state).length === 1);
    const question = await f.question();
    assert.equal(f.questions()[0].interactionId, question);
    const peer = peerClient();
    const preInvocation = () => evaluateHook("pre-invocation", { conversationId, invocationNum: 0 });
    const before = failures();
    await rejected(peerSession(peer, "status"), "STORAGE_UNAVAILABLE");
    assert.equal(failures() - before, 1);
    assert.deepEqual(preInvocation(), {});
    assert.equal(failures() - before, 2);
    broken = false;
    assert.equal((await peerSession(peer, "status")).pendingInteractions[0].interactionId, question);
    assert.ok(preInvocation().injectSteps[0].systemMessage.systemMessage.includes(question));
  }],
  ["peer steer replay refuses an accepted receipt until directory sync succeeds", async (f) => {
    const id = await f.activate();
    const { transport, wire } = wireTransport();
    f.plan.onSteer = (method, params, options) => {
      const request = transport.request(method, params, options);
      transport.receive(Buffer.from(JSON.stringify({ id: wire.at(-1).id, result: { turnId } }) + "\n"));
      return request;
    };
    const input = { conversationId, jobId: id, expectedTurnId: turnId, requestId: "steer-receipt", prompt: "Follow-up" };
    let broken = true;
    const failures = f.directorySyncFails((state) => broken && f.jobIn(state)?.steer?.[input.requestId]?.state === "accepted");
    await rejected(f.client.steer(input), "STORAGE_UNAVAILABLE");
    assert.equal(f.job().steer[input.requestId].state, "accepted");
    assert.equal(wire.length, 1);
    const peer = peerClient();
    const before = failures();
    await rejected(peer.steer(input), "STORAGE_UNAVAILABLE", (error) => error.job_id === id);
    assert.equal(failures() - before, 1);
    assert.equal(wire.length, 1);
    broken = false;
    assert.deepEqual(await peer.steer(input), { job_id: id, turnId });
    assert.equal(wire.length, 1);
  }],
  ["Hook artifact exemption verifies the containing directory's own case lookup", async (f) => {
    const empty = path.join(f.workspace, "empty");
    const caseAlias = path.join(f.workspace, "Empty");
    fs.mkdirSync(empty);
    f.removeFaults.push(replaceFs("statSync", (original) => (name, ...options) => original(name === caseAlias ? empty : name, ...options)));
    const target = path.join(empty, "output", "draft.ts");
    const root = path.join(empty, "OUTPUT");
    const evaluate = (artifactDirectoryPath) => evaluateHook("pre-tool-use", {
      conversationId, workspacePaths: [f.workspace], artifactDirectoryPath,
      toolCall: { name: "write_file", args: { Path: target } },
    });
    assert.equal(isPathWithinRoot(target, root), true, "Parent lookup makes conservative containment possible");
    assert.equal(isPathWithinRoot(target, root, { allowParentFallback: false }), false);
    assert.equal(evaluate(root).decision, "deny");
    assert.deepEqual(evaluate(path.dirname(target)), {});
    fs.writeFileSync(path.join(empty, "probe"), "fixture\n");
    let sensitive = true;
    f.removeFaults.push(replaceFs("lstatSync", (original) => (name, ...options) => {
      if (name !== path.join(empty, "Probe")) return original(name, ...options);
      if (sensitive) throw Object.assign(new Error("Case-sensitive lookup"), { code: "ENOENT" });
      return original(path.join(empty, "probe"), ...options);
    }));
    assert.equal(evaluate(root).decision, "deny");
    sensitive = false;
    assert.deepEqual(evaluate(root), {});
  }],
];

export async function runStorageRecoveryTests() {
  for (const [label, test] of tests) {
    await fixture(test);
    console.log("  PASS " + label);
  }
  console.log(`SUITE 4 (Storage and Transport Fault Recovery): PASS (${tests.length}/${tests.length})`);
}
