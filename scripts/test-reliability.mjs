import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { channel } from "node:diagnostics_channel";
import {
  appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "../dist/app-server-client.js";
import { McpClient, linkDirectory, runHookRaw, sameFileIdentity } from "./test-e2e.mjs";

const script = fileURLToPath(import.meta.url);
const mock = fileURLToPath(new URL("./mock-app-server.mjs", import.meta.url));
const waitJobScript = fileURLToPath(new URL("../dist/wait-job.js", import.meta.url));
const groupSignals = process.platform !== "win32";
const responseLimit = 2200;
const caseLimit = 30_000;
const running = new Set();

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "";
  }
}

function records(file) {
  const lines = readText(file).split("\n");
  lines.pop(); // An append in another process may still be writing the final line.
  return lines.filter(Boolean).map(JSON.parse);
}

async function until(check, description, limit = responseLimit) {
  const deadline = performance.now() + limit;
  do {
    const result = await check();
    if (result) return result;
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for " + description);
}

function killGroup(pid) {
  if (!pid) return;
  try {
    process.kill(groupSignals ? -pid : pid, "SIGKILL");
  } catch (error) {
    if (error.code === "ESRCH") return;
    // Darwin can return EPERM for a retired group with only zombies left.
    if (groupSignals && error.code === "EPERM" && !processExists(pid)) return;
    throw error;
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

function openFixture(root, label) {
  const dir = mkdtempSync(path.join(root, label + "-"));
  const data = path.join(dir, "data");
  const eventDir = path.join(dir, "events");
  const codexHome = path.join(dir, "codex-home");
  const workspace = path.join(dir, "workspace");
  const otherWorkspace = path.join(dir, "other-workspace");
  for (const fsPath of [data, eventDir, codexHome, workspace, otherWorkspace]) mkdirSync(fsPath);
  const env = {
    CODEX_ORCHESTRATOR_DATA_DIR: data,
    PLUGIN_DATA: data,
    CODEX_ORCHESTRATOR_EVENT_DIR: eventDir,
    CODEX_HOME: codexHome,
    CODEX_APP_SERVER_CMD: process.execPath,
    CODEX_APP_SERVER_ARGS: JSON.stringify([mock]),
    ANTIGRAVITY_CONVERSATION_ID: "",
    // A02/A03 should honor these fixture limits. Client and parent timers also
    // bound the baseline, which has neither an RPC deadline nor an event limit.
    CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "350",
    CODEX_ORCHESTRATOR_EARLY_EVENT_LIMIT: "16",
  };

  function mockControl(name, options = {}, envOverrides = {}) {
    const transcript = path.join(dir, name + "-trace.jsonl");
    const control = path.join(dir, name + "-control.jsonl");
    writeFileSync(control, "");
    const clientEnv = {
      ...env,
      ...envOverrides,
      CODEX_ORCH_MOCK_OPTIONS: JSON.stringify({ name, transcript, control, cwd: workspace, ...options }),
    };
    const trace = () => records(transcript);
    const seen = (direction, predicate, label) => until(
      () => trace().find((row) => row.direction === direction && predicate(row.message, row)),
      name + " " + label,
    );
    const sendControl = (command) => {
      appendFileSync(control, JSON.stringify(command) + "\n");
      return seen("control", (message) => JSON.stringify(message) === JSON.stringify(command), command.action);
    };
    return { clientEnv, trace, seen, sendControl };
  }

  const clients = [];
  function start(name, options = {}, envOverrides = {}) {
    const { clientEnv, trace, seen, sendControl } = mockControl(name, options, envOverrides);
    const mcp = new McpClient(clientEnv, { cwd: workspace, detached: groupSignals, timeoutMs: responseLimit });
    clients.push(mcp);
    if (mcp.child.pid) {
      writeFileSync(path.join(root, "processes", String(mcp.child.pid)), "", { flag: "wx" });
    }
    return {
      mcp, trace, seen, sendControl,
      method: (method) => trace().filter((row) => row.direction === "in" && row.message.method === method),
      barrier: (label) => seen("barrier", (message) => message === label, label),
      release: (label, mode) => sendControl({ action: "release", label, ...(mode && { mode }) }),
    };
  }

  async function withAppClient(name, options, test) {
    const { clientEnv, trace, sendControl } = mockControl(name, options);
    const previous = Object.fromEntries(Object.keys(clientEnv).map((key) => [key, process.env[key]]));
    const children = [];
    const spawnChild = childProcess.spawn;
    Object.assign(process.env, clientEnv);
    childProcess.spawn = (command, args, spawnOptions) => {
      if (command !== process.execPath || args?.[0] !== mock) return spawnChild(command, args, spawnOptions);
      // The extra OS pipe is closable while the child is alive, including on Windows where uv_pipe_open duplicates fd 1.
      const child = spawnChild(command, args, options.stdoutFd
        ? { ...spawnOptions, stdio: ["pipe", "ignore", "pipe", "pipe"] } : spawnOptions);
      if (options.stdoutFd) child.stdout = child.stdio[options.stdoutFd];
      const marker = path.join(root, "processes", String(child.pid));
      const closed = new Promise((resolve) => child.once("close", resolve));
      children.push({ child, closed, marker });
      if (child.pid) writeFileSync(marker, "", { flag: "wx" });
      return child;
    };
    syncBuiltinESMExports();
    const client = new CodexAppServerClient();
    try {
      await test(client, { trace, sendControl });
    } finally {
      try { await client.shutdown(); } finally {
        for (const { child, closed, marker } of children) {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await closed;
          if (child.pid) rmSync(marker, { force: true });
        }
        childProcess.spawn = spawnChild;
        syncBuiltinESMExports();
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
  }

  return {
    data, eventDir, env, workspace, otherWorkspace, start, dir, withAppClient,
    state: () => JSON.parse(readText(path.join(data, "state.json")) || "{}"),
    hook: (stage, payload) => runHookRaw(stage, payload, env),
    async stop(mcp) {
      if (mcp.fixtureStopped) return;
      mcp.child.stdin.end();
      await Promise.race([mcp.closed, delay(200)]);
      killGroup(mcp.child.pid);
      await mcp.closed;
      // Keep the registration until the whole process group has been stopped.
      if (mcp.child.pid) rmSync(path.join(root, "processes", String(mcp.child.pid)), { force: true });
      mcp.fixtureStopped = true;
    },
    async close() {
      for (const mcp of clients) await this.stop(mcp);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const identity = "conversation-fixture";
const turnArgs = (fixture, prompt, args = {}) => ({
  conversation_id: identity, cwd: fixture.workspace, prompt, timeout_sec: 1, ...args,
});
const session = (client, action, args = {}) => client.mcp.callTool("codex_session", {
  conversation_id: identity, action, timeout_sec: 1, ...args,
});
const turn = (client, fixture, prompt, args) => client.mcp.callTool("codex_turn", turnArgs(fixture, prompt, args));
const tool = (client, name, args) => client.mcp.toolResponse(name, args);
const review = (client, fixture) => client.mcp.callTool("codex_review", {
  conversation_id: identity, cwd: fixture.workspace, target_type: "uncommittedChanges", timeout_sec: 1,
});
const jobId = (result) => result.job_id || result.jobId;
const errorCode = ({ body }) => body.code || body.error?.code;
const compact = (response) => response.isError ? JSON.stringify(response.body) : response.body.status || JSON.stringify(response.body);

function expectError(response, codes) {
  assert.ok(response.isError && codes.includes(errorCode(response)),
    "Expected " + codes.join(" / ") + ", received " + compact(response));
}

function resultFor(client, id, owner = identity) {
  return client.mcp.callTool("codex_result", { conversation_id: owner, job_id: id });
}

function legacyConversation(conversationId, cwd, roles) {
  return { conversationId, cwd, roles, pendingInteractions: [], updatedAt: new Date().toISOString() };
}

function legacyDevSlot(cwd, threadId, reasoningEffort = "xhigh") {
  return {
    role: "dev", model: "gpt-6.2-sol", sandbox: "danger-full-access", approvalPolicy: "untrusted",
    threadId, cwd, reasoningEffort, turnCount: 7, compactedCount: 2, lastUsage: null,
    totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 12, updatedAt: new Date().toISOString(),
  };
}

function seedLegacyState(f, conversations) {
  writeFileSync(path.join(f.data, "state.json"), JSON.stringify({ conversations }));
}

function wireReplies(client, id) {
  return client.trace().filter((row) => row.direction === "in" && row.message.id === id && !row.message.method);
}

function waitArgs(f, job, conversation = identity) {
  return ["--job", job.job_id, "--conversation", conversation, "--data-dir", f.data];
}

function runWaitJob(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [waitJobScript, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      let body;
      try { body = JSON.parse(stdout); } catch { body = stdout; }
      resolve({ code, body, stdout, stderr });
    });
  });
}

function startResult(client, index = 0, method = "turn/start") {
  return until(() => {
    const request = client.method(method)[index]?.message;
    if (!request) return;
    const reply = client.trace().find((row) => row.direction === "out" && row.message.id === request.id
      && row.message.result?.turn);
    if (reply) return { threadId: request.params.threadId, turnId: reply.message.result.turn.id };
  }, method + " response at index " + index);
}

async function finish(client, ids, payload = {}) {
  await client.sendControl({ action: "complete", ...activeIds(ids), ...payload });
}

const notification = (method, params) => ({ jsonrpc: "2.0", method, params });
const completedFrame = ({ threadId, turnId }, status = "completed") => notification("turn/completed", {
  threadId, turn: { id: turnId, status, items: [], itemsView: "full", error: null },
});

async function subcases(root, definitions) {
  let failed = false;
  for (const [label, test] of definitions) {
    const fixture = openFixture(root, label);
    try {
      const skip = await test(fixture);
      console.log(skip ? "  SKIP " + label + " — " + skip : "  PASS " + label);
    } catch (error) {
      failed = true;
      console.log("  FAIL " + label + " — " + error.message.replace(/\n+/g, " ").trim());
    } finally {
      await fixture.close();
    }
  }
  return !failed;
}

const tests = {
  F01: [
    ["approval-extra-grants-require-user", async (f) => {
      const c = f.start("grants", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "WAIT_FOR_APPROVALS");
      const additionalPermissions = { network: { enabled: true } };
      const networkApprovalContext = { host: "example.invalid", protocol: "https" };
      for (const [requestId, command, extra] of [
        [41, "  ", {}], [42, "echo fixture", { additionalPermissions }], [43, "echo fixture", { networkApprovalContext }],
      ]) {
        await c.sendControl({ action: "approval", ...activeIds(active), requestId, command, extra });
      }
      const pending = await until(() => {
        const entries = f.state().conversations[identity].pendingInteractions;
        return entries.length === 3 && entries;
      }, "three human approvals");
      assert.deepEqual(pending[1].payload.additionalPermissions, additionalPermissions);
      assert.deepEqual(pending[2].payload.networkApprovalContext, networkApprovalContext);
      for (const id of [41, 42, 43]) assert.equal(wireReplies(c, id).length, 0);
      await finish(c, active);
      assert.equal((await session(c, "wait")).autoApprovedCount, 0);
    }],
    ["normal-dev-and-hook", async (f) => {
      const c = f.start("normal");
      const init = await c.mcp.rpc("initialize", { protocolVersion: "2025-06-18" });
      assert.equal(init.serverInfo.name, "codex-orchestrator");
      c.mcp.notify("notifications/initialized");
      const { tools } = await c.mcp.rpc("tools/list");
      for (const name of ["codex_turn", "codex_review", "codex_reply", "codex_session", "codex_config", "codex_models"]) {
        assert.ok(tools.some((entry) => entry.name === name), "Missing " + name);
      }
      const first = await turn(c, f, "DEV_FIRST");
      const second = await turn(c, f, "DEV_SECOND");
      assert.equal(first.status, "completed");
      assert.equal(second.threadId, first.threadId);
      assert.equal(second.finalMessage, "DEV_SECOND");
      const { parsed } = await f.hook("pre-tool-use", {
        conversationId: identity, cwd: f.workspace, workspacePaths: [f.workspace],
        toolCall: { name: "codex_turn", args: { prompt: "fixture" } },
      });
      assert.equal(parsed.overwrite?.conversation_id, identity);
      const state = await session(c, "status");
      assert.equal(state.roles.dev.turnCount, 2);
    }],
    ["native-review-isolation", async (f) => {
      const c = f.start("review", { faults: { "review/start": ["normal", "noReviewOutput"] } });
      const dev = await turn(c, f, "DEV");
      const result = await review(c, f);
      assert.equal(result.status, "completed");
      assert.notEqual(result.threadId, dev.threadId);
      assert.equal(c.method("thread/start")[1]?.message.params.sandbox, "read-only");
      assert.equal(result.reviewText || result.finalMessage, "NATIVE_REVIEW_OUTPUT",
        "Native review completed with no review output");
      const incomplete = await review(c, f);
      assert.equal(incomplete.status, "completed");
      assert.equal(incomplete.reviewText, "");
      assert.ok(incomplete.reviewEvidenceGap);
      assert.equal((await resultFor(c, jobId(incomplete))).reviewEvidenceGap, incomplete.reviewEvidenceGap);
    }],
    ["approval-and-choice-hook", async (f) => {
      const c = f.start("interactive");
      const args = { conversation_id: identity, response: "decline", timeout_sec: 1 };
      const approval = await turn(c, f, "TRIGGER_APPROVAL_FLOW");
      assert.equal(approval.autoApprovedCount, 1);
      assert.equal(approval.status, "awaiting_interaction");
      const hook = await f.hook("pre-invocation", { conversationId: identity, invocationNum: 0 });
      assert.ok(hook.rawStdout.includes(approval.interaction.interactionId));
      const reply = await c.mcp.callTool("codex_reply", { ...args, interaction_id: approval.interaction.interactionId });
      assert.equal(reply.finalMessage, "HIGH_RISK_DECISION:decline");
      const question = await turn(c, f, "TRIGGER_USER_INPUT");
      const answer = await c.mcp.callTool("codex_reply", {
        ...args, interaction_id: question.interaction.interactionId, response: { answers: { plan_choice: "方案 B" } },
      });
      assert.equal(answer.finalMessage, "USER_SELECTED:方案 B");
    }],
    ["handshake-and-paginated-models", async (f) => {
      const c = f.start("handshake-models", { faults: { "model/list": "paginated" } });
      const catalog = await c.mcp.callTool("codex_models", {});
      assert.deepEqual(catalog.models.map((m) => m.model), ["gpt-6.2-sol", "gpt-6.2-astra"]);
      assert.equal(c.method("model/list").length, 2);
      const initReq = c.method("initialize")[0]?.message;
      assert.equal(initReq?.params?.clientInfo?.title, "Codex Orchestrator");
      assert.equal(initReq?.params?.capabilities?.experimentalApi, true);
      assert.equal(initReq?.params?.capabilities?.requestAttestation, false);
      assert.ok(Array.isArray(initReq?.params?.capabilities?.optOutNotificationMethods));
      assert.ok(initReq.params.capabilities.optOutNotificationMethods.includes("item/agentMessage/delta"));
      const initializedNotif = c.method("initialized")[0]?.message;
      assert.ok(initializedNotif && !Object.hasOwn(initializedNotif, "params"));
    }],
    ["error-notification-progress", async (f) => {
      const c = f.start("error-progress", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "WAIT_ERROR");
      await c.sendControl({
        action: "frames",
        messages: [notification("error", {
          threadId: active.threadId,
          turnId: active.turnId,
          willRetry: true,
          error: { message: "transient upstream hiccup", codexErrorInfo: "Other", additionalDetails: null },
        })],
      });
      const waiting = await until(async () => {
        const res = await session(c, "wait", { job_id: jobId(active), timeout_sec: 1 });
        return res.recentProgress?.some((line) => line.includes("error (retrying): transient upstream hiccup")) ? res : false;
      }, "error progress captured");
      assert.equal(waiting.status, "running");
      await finish(c, active, { text: "RECOVERED" });
      const settled = await session(c, "wait", { job_id: jobId(active), timeout_sec: 1 });
      assert.equal(settled.status, "completed");
      assert.equal(settled.finalMessage, "RECOVERED");
    }],
    ["async-submit-and-event-wakeup-without-polling", async (f) => {
      const c = f.start("async-wakeup", { faults: { "turn/start": "hold" } });
      const dispatched = await turn(c, f, "ASYNC_ZERO_POLL", { async: true, timeout_sec: 60 });
      assert.equal(dispatched.status, "running");
      assert.equal(dispatched.effectiveTimeoutSec, 0);
      assert.equal(dispatched.eventSeq, undefined);
      assert.equal(dispatched.eventFile, undefined);
      assert.ok(dispatched.waitCommand.includes("--data-dir"));
      assert.doesNotMatch(dispatched.waitCommand, /--after-seq|--event-dir|--timeout/);
      const waitInteraction = runWaitJob(waitArgs(f, dispatched));
      await delay(50);
      await c.sendControl({ action: "question", ...activeIds(dispatched), label: "async_choice", requestId: 95 });
      const woken1 = await waitInteraction;
      assert.equal(woken1.code, 0, woken1.stderr);
      assert.equal(woken1.body.status, "awaiting_interaction");
      assert.equal(woken1.body.interaction.payload.questions[0].id, "async_choice");

      const replied = await c.mcp.callTool("codex_reply", {
        conversation_id: identity,
        interaction_id: woken1.body.interaction.interactionId,
        response: { answers: { async_choice: "方案 A" } },
        async: true,
      });
      assert.equal(replied.status, "running");
      assert.equal(replied.waitCommand, dispatched.waitCommand);
      const waitTerminal = runWaitJob(waitArgs(f, replied));
      await delay(50);
      await finish(c, dispatched, { text: "ASYNC_DONE" });
      const woken2 = await waitTerminal;
      assert.equal(woken2.code, 0, woken2.stderr);
      assert.equal(woken2.body.status, "completed");
      assert.equal(woken2.body.finalMessage, "ASYNC_DONE");

      const saved = await resultFor(c, dispatched.job_id);
      assert.equal(saved.status, "completed");
      assert.equal(saved.finalMessage, "ASYNC_DONE");
      assert.equal(saved.waitCommand, undefined);
      assert.equal(saved.eventFile, undefined);
      assert.equal(saved.eventSeq, undefined);
    }],
    ["socket-wait-cancellation-isolation-and-fanout", async (f) => {
      await f.withAppClient("socket-wait", { faults: { "turn/start": "hold" } }, async (client, c) => {
        const active = await client.runTurn({ conversationId: identity, role: "dev", cwd: f.workspace, prompt: "WAIT", async: true });
        const tracker = client.trackers.get(active.job_id);
        const foreign = await runWaitJob(waitArgs(f, active, "different-conversation"));
        assert.equal(foreign.body.code, "JOB_NOT_FOUND");
        const timed = runWaitJob([...waitArgs(f, active), "--timeout", "0.25"]);
        await until(() => tracker.waiters.size === 1, "waiter registered");
        assert.equal((await timed).body.timedOut, true);
        await until(() => tracker.waiters.size === 0, "disconnected waiter released");
        const first = runWaitJob(waitArgs(f, active));
        const second = runWaitJob(waitArgs(f, active));
        await until(() => tracker.waiters.size === 2, "both waiters registered");
        assert.deepEqual(readdirSync(f.eventDir), []);
        await finish(c, active, { text: "BOTH_DONE" });
        for (const reply of await Promise.all([first, second])) {
          assert.equal(reply.code, 0, reply.stderr);
          assert.equal(reply.body.finalMessage, "BOTH_DONE");
        }
        assert.equal(tracker.waiters.size, 0);
        assert.deepEqual(readdirSync(f.eventDir), []);
      });
    }],
    ["socket-wait-reconnects-once-without-redispatch", async (f) => {
      await f.withAppClient("socket-recovery", { faults: { "turn/start": "hold" } }, async (client, c) => {
        const active = await client.runTurn({ conversationId: identity, role: "dev", cwd: f.workspace, prompt: "RECONNECT", async: true });
        const tracker = client.trackers.get(active.job_id);
        const accepted = [];
        const capture = ({ socket }) => accepted.push(socket);
        const connections = channel("net.server.socket");
        connections.subscribe(capture);
        try {
          const waiting = runWaitJob(waitArgs(f, active));
          await until(() => accepted.length === 1 && tracker.waiters.size === 1, "first connection");
          accepted[0].destroy();
          await until(() => accepted.length === 2 && tracker.waiters.size === 1, "waiter reconnected");
          const interrupted = runWaitJob(waitArgs(f, active));
          await until(() => accepted.length === 3 && tracker.waiters.size === 2, "parallel connection");
          accepted[2].destroy();
          await until(() => accepted.length === 4 && tracker.waiters.size === 2, "parallel reconnect");
          accepted[3].destroy();
          const failed = await interrupted;
          assert.equal(failed.body.code, "DISPATCH_UNKNOWN");
          assert.equal(failed.body.requires_reconcile, true);
          await finish(c, active, { text: "RECONNECTED" });
          assert.equal((await waiting).body.finalMessage, "RECONNECTED");
          assert.equal(accepted.length, 4);
          assert.equal(c.trace().filter((r) => r.direction === "in" && r.message.method === "turn/start").length, 1);
        } finally {
          connections.unsubscribe(capture);
        }
      });
    }],
    ["socket-wait-terminal-storage-error-is-visible", async (f) => {
      await f.withAppClient("socket-storage", { faults: { "turn/start": "hold" } }, async (client, c) => {
        const active = await client.runTurn({ conversationId: identity, role: "dev", cwd: f.workspace, prompt: "STORAGE", async: true });
        const tracker = client.trackers.get(active.job_id);
        const waiting = runWaitJob(waitArgs(f, active));
        await until(() => tracker.waiters.size === 1, "storage waiter registered");
        const mutate = client.store.mutate;
        try {
          client.store.mutate = async () => { throw new Error("fixture write failed"); };
          await finish(c, active, { text: "RECOVERED" });
          const failed = await waiting;
          assert.equal(failed.code, 1);
          assert.equal(failed.body.code, "STORAGE_UNAVAILABLE");
          assert.equal(failed.body.requires_reconcile, true);
        } finally {
          client.store.mutate = mutate;
        }
        assert.equal((await client.result(identity, active.job_id)).finalMessage, "RECOVERED");
      });
    }],
    ["wait-job-already-terminal-and-owner-exit", async (f) => {
      const c = f.start("async-edge", { faults: { "turn/start": ["normal", "hold"] } });
      const quick = await turn(c, f, "QUICK_DONE");
      assert.equal(quick.status, "completed");
      const immediate = await runWaitJob(waitArgs(f, quick));
      assert.equal(immediate.code, 0, immediate.stderr);
      assert.equal(immediate.body.status, "completed");
      assert.equal(immediate.body.finalMessage, "QUICK_DONE");

      const held = await turn(c, f, "CRASH_OWNER", { async: true });
      assert.equal(held.status, "running");
      const waiting = runWaitJob(waitArgs(f, held));
      await delay(50);
      await f.stop(c.mcp);
      const crashed = await waiting;
      assert.equal(crashed.code, 1);
      assert.equal(crashed.body.code, "DISPATCH_UNKNOWN");
    }],
    ["pass-by-reference-and-lean-return-payload", async (f) => {
      const c = f.start("pass-by-ref", { faults: { "turn/start": "hold" } });
      const dispatched = await turn(c, f, "IMPLEMENT_BY_REF", {
        request_id: "ref-1",
        context_files: ["/repo/spec.md", "/repo/app.ts"],
        async: true,
      });
      assert.equal(dispatched.status, "running");
      const wirePrompt = c.method("turn/start")[0]?.message?.params?.input?.[0]?.text ?? "";
      assert.ok(wirePrompt.startsWith("[Reference files"));
      assert.ok(wirePrompt.includes("- /repo/spec.md") && wirePrompt.includes("- /repo/app.ts"));
      expectError(await tool(c, "codex_turn", turnArgs(f, "IMPLEMENT_BY_REF", {
        request_id: "ref-1",
        context_files: ["/repo/other.md"],
      })), ["IDEMPOTENCY_CONFLICT"]);

      const waiting = runWaitJob(waitArgs(f, dispatched));
      await delay(50);

      const longText = "H".repeat(6000);
      const items = [
        {
          type: "fileChange",
          id: "fc-1",
          status: "completed",
          changes: Array.from({ length: 25 }, (_, i) => ({
            path: `/repo/file-${i + 1}.ts`,
            kind: { type: "update", move_path: null },
            diff: "",
          })),
        },
        ...Array.from({ length: 8 }, (_, i) => ({
          type: "commandExecution",
          id: `cmd-${i + 1}`,
          pluginId: null,
          scriptPath: null,
          command: i === 1 ? "npm run check:fail" : i === 6 ? "x".repeat(500) : `echo step-${i + 1}`,
          cwd: f.workspace,
          processId: null,
          source: "agent",
          status: i === 1 ? "failed" : "completed",
          commandActions: [],
          aggregatedOutput: null,
          exitCode: i === 1 ? 1 : 0,
          durationMs: 10,
        })),
      ];
      await finish(c, dispatched, { text: longText, items });

      const woken = await waiting;
      assert.equal(woken.code, 0, woken.stderr);
      assert.equal(woken.body.status, "completed");
      assert.equal(woken.body.outputTruncated, true);
      assert.ok(woken.body.finalMessage.length < 3400);
      assert.ok(woken.body.finalMessage.includes("[truncated: 6000 chars total"));
      assert.equal(woken.body.fileChanges.length, 20);
      assert.equal(woken.body.fileChangesTotal, 25);
      assert.equal(woken.body.commandsRun.length, 5);
      assert.equal(woken.body.commandsRunTotal, 8);
      assert.ok(woken.body.commandsRun.some((cmd) => cmd.command === "npm run check:fail" && cmd.exitCode === 1));
      const longCmd = woken.body.commandsRun.find((cmd) => cmd.command.startsWith("xxx"));
      assert.ok(longCmd && longCmd.command.length <= 243 && longCmd.command.endsWith("..."));
      assert.ok(woken.body.fullOutputPath && readText(woken.body.fullOutputPath) === longText);

      const compactRead1 = await resultFor(c, dispatched.job_id);
      const compactRead2 = await resultFor(c, dispatched.job_id);
      assert.deepEqual(compactRead1, compactRead2);
      assert.equal(compactRead1.outputTruncated, true);
      assert.equal(compactRead1.fileChanges.length, 20);

      const fullRead = await c.mcp.callTool("codex_result", {
        conversation_id: identity,
        job_id: dispatched.job_id,
        full: true,
      });
      assert.equal(fullRead.outputTruncated, undefined);
      assert.equal(fullRead.finalMessage, longText);
      assert.equal(fullRead.fileChanges.length, 25);
      assert.equal(fullRead.commandsRun.length, 8);
      assert.equal(fullRead.commandsRun[6].command, "x".repeat(500));
    }],
  ],
  F02: [
    ["queued-steer-rechecks-interaction-at-write", async (f) => {
      const c = f.start("queued", { faults: { "turn/start": ["hold", "normal", "hold"], "model/list": "pauseStdin" } },
        { CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "1800" });
      const active = await turn(c, f, "STEER_TARGET");
      const filler = { conversation_id: "filler", cwd: f.otherWorkspace };
      await turn(c, f, "SEED", filler);
      await c.mcp.callTool("codex_models", {});
      await c.seen("fault", (value) => value === "stdin paused", "stdin paused");
      const occupyingPipe = turn(c, f, "x".repeat(700_000), { ...filler, request_id: "fill-pipe" });
      void occupyingPipe.catch(() => {});
      await until(() => Object.values(f.state().jobs.entries).some((job) =>
        job.requestId === "fill-pipe" && job.phase === "starting"), "large frame dispatch");
      const steerArgs = {
        conversation_id: identity, job_id: jobId(active), expected_turn_id: active.turnId,
        request_id: "queued-steer", prompt: "DELIVER_AFTER_ANSWER",
      };
      const request = tool(c, "codex_steer", steerArgs);
      void request.catch(() => {});
      await until(() => f.state().jobs.entries[jobId(active)].steer?.["queued-steer"]?.state === "pending", "queued steer claim");
      assert.equal(c.method("turn/start").length, 2);
      await c.sendControl({ action: "question", ...activeIds(active), label: "new-question", requestId: 90 });
      await until(() => f.state().conversations[identity].pendingInteractions.length === 1, "active question");
      await c.sendControl({ action: "resumeStdin" });
      const blocked = await request;
      expectError(blocked, ["INTERACTION_PENDING"]);
      assert.equal(blocked.body.retryable, true);
      assert.equal(blocked.body.requires_reconcile, false);
      const large = await startResult(c, 2);
      await finish(c, large, { text: "FILLER_DONE" });
      await occupyingPipe;
      assert.equal(c.method("turn/steer").length, 0);
      const pending = await session(c, "wait", { job_id: jobId(active) });
      expectError(await tool(c, "codex_steer", { ...steerArgs, prompt: "CHANGED" }), ["IDEMPOTENCY_CONFLICT"]);
      const answer = c.mcp.callTool("codex_reply", {
        conversation_id: identity, interaction_id: pending.interaction.interactionId,
        response: { answers: { "new-question": "方案 A" } }, timeout_sec: 1,
      });
      void answer.catch(() => {});
      await until(() => !f.state().conversations[identity].pendingInteractions.length && wireReplies(c, 90).length === 1,
        "question reply");
      await until(async () => {
        const retry = await tool(c, "codex_steer", steerArgs);
        if (retry.isError) {
          expectError(retry, ["INTERACTION_PENDING"]);
          return false;
        }
        assert.equal(retry.body.turnId, active.turnId);
        return true;
      }, "same steer request accepted after question resolution");
      assert.equal(c.method("turn/steer").length, 1);
      assert.equal(c.method("turn/start").length, 3);
      await finish(c, active);
      await answer;
    }],
    ["busy-submit", async (f) => {
      const c = f.start("busy", { faults: { "turn/start": ["hold"] } });
      const a = await turn(c, f, "PROMPT_A");
      const b = await tool(c, "codex_turn", turnArgs(f, "PROMPT_B"));
      assert.equal(c.method("turn/start").length, 1);
      expectError(b, ["THREAD_BUSY"]);
      assert.equal(jobId(b.body) || jobId(b.body.error || {}), jobId(a));
    }],
    ["steer-client-stale-id", async (f) => {
      const c = f.start("stale", { faults: { "turn/start": "hold" } });
      const a = await turn(c, f, "CURRENT");
      const response = await tool(c, "codex_steer", {
        conversation_id: identity, job_id: jobId(a) || "missing-baseline-job",
        expected_turn_id: a.turnId + "-old", request_id: "stale-steer", prompt: "STALE",
      });
      assert.equal(c.method("turn/steer").length, 0);
      assert.equal(c.method("turn/start").length, 1);
      expectError(response, ["TURN_NOT_ACTIVE"]);
    }],
    ...["supported", "unsupported", "stale", "drop"].map((mode) => ["steer-" + mode, async (f) => {
      const c = f.start("steer", { faults: { "turn/start": "hold", "turn/steer": mode } });
      const a = await turn(c, f, "ORIGINAL");
      const args = {
        conversation_id: identity, job_id: jobId(a) || "missing-baseline-job",
        expected_turn_id: a.turnId, request_id: "steer-once", prompt: "STEER_INPUT",
      };
      const response = await tool(c, "codex_steer", args);
      if (mode === "supported") {
        assert.equal(response.isError, false, "Valid steer returned " + compact(response));
        assert.equal(response.body.turnId || response.body.turn_id, a.turnId);
      } else {
        const codes = { unsupported: ["UNSUPPORTED_CAPABILITY"], stale: ["TURN_NOT_ACTIVE"], drop: ["DISPATCH_UNKNOWN", "RPC_TIMEOUT"] };
        expectError(response, codes[mode]);
      }
      if (mode === "drop") await tool(c, "codex_steer", args);
      assert.equal(c.method("turn/start").length, 1);
      if (mode === "stale" || mode === "drop" || mode === "supported") {
        const [call] = c.method("turn/steer");
        assert.equal(c.method("turn/steer").length, 1);
        assert.equal(call.message.params.expectedTurnId, a.turnId);
        assert.equal(call.message.params.threadId, a.threadId);
        assert.equal(call.message.params.input[0].text, "STEER_INPUT");
      }
    }]),
  ],
  F03: [
    ["role-wait-follows-reaccepted-job-order", async (f) => {
      const c = f.start("acceptance-order", { faults: { initialize: "dropFirstGeneration" } });
      const args = turnArgs(f, "JOB_A", { request_id: "job-a" });
      const failed = await tool(c, "codex_turn", args);
      expectError(failed, ["RPC_TIMEOUT", "APP_SERVER_START_FAILED"]);
      const firstSeq = f.state().jobs.entries[failed.body.job_id].acceptedSeq;
      const b = await turn(c, f, "JOB_B", { request_id: "job-b" });
      assert.equal((await session(c, "wait", { role: "dev" })).job_id, jobId(b));
      const a = await c.mcp.callTool("codex_turn", args);
      const { entries } = f.state().jobs;
      assert.equal(jobId(a), failed.body.job_id);
      assert.ok(entries[jobId(b)].acceptedSeq > firstSeq);
      assert.ok(entries[jobId(a)].acceptedSeq > entries[jobId(b)].acceptedSeq);
      const latest = await session(c, "wait", { role: "dev" });
      assert.equal(latest.job_id, jobId(a));
      assert.equal(latest.finalMessage, "JOB_A");
      assert.equal(c.method("turn/start").length, 2);
    }],
    ...[false, true].map((sent) => [sent ? "dispatch-storage-outage-after-send" : "dispatch-storage-outage-before-send", async (f) => {
      const slot = legacyDevSlot(f.workspace, "legacy-dispatch");
      seedLegacyState(f, { [identity]: legacyConversation(identity, f.workspace, { dev: slot }) });
      const rpc = sent ? "turn/start" : "thread/resume";
      const c = f.start("dispatch-storage", { faults: { [rpc]: ["barrier"] } },
        { CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "1800" });
      const args = turnArgs(f, "STORAGE_OUTAGE", { request_id: "storage-outage" });
      const attempt = tool(c, "codex_turn", args);
      void attempt.catch(() => {});
      const barrier = rpc + "#1";
      await c.barrier(barrier);
      const outage = path.join(f.data, "config.json");
      mkdirSync(outage);
      let failed;
      try {
        await c.release(barrier, "hold");
        failed = await attempt;
        expectError(failed, ["STORAGE_UNAVAILABLE"]);
        assert.equal(failed.body.requires_reconcile, sent);
        assert.equal(f.state().jobs.entries[failed.body.job_id].phase, sent ? "starting" : "preparing");
      } finally {
        rmSync(outage, { recursive: true });
      }
      const id = failed.body.job_id;
      const recovery = sent ? await tool(c, "codex_result", { conversation_id: identity, job_id: id }) :
        await tool(c, "codex_session", { conversation_id: identity, action: "wait", job_id: id, timeout_sec: 1 });
      expectError(recovery, [sent ? "DISPATCH_UNKNOWN" : "STORAGE_UNAVAILABLE"]);
      assert.equal(recovery.body.requires_reconcile, sent);
      const job = f.state().jobs.entries[id];
      assert.equal(job.phase, sent ? "unknown" : "rejected");
      assert.equal(c.method("turn/start").length, Number(sent));
      if (sent) {
        assert.equal(job.turnId, (await startResult(c)).turnId);
        expectError(await tool(c, "codex_turn", { ...args, request_id: "blocked" }), ["THREAD_BUSY"]);
        const contender = f.start("dispatch-contender");
        const peerResult = await tool(contender, "codex_turn", { ...args, conversation_id: "contender" });
        assert.equal(peerResult.isError, false);
        assert.equal(peerResult.body.status, "completed");
        assert.equal(contender.method("turn/start").length, 1);
      } else {
        const retried = await c.mcp.callTool("codex_turn", args);
        assert.equal(retried.job_id, id);
        assert.equal(retried.status, "completed");
        assert.equal(c.method("turn/start").length, 1);
      }
    }]),
    ["retry-same-request-after-failed-initialize", async (f) => {
      const c = f.start("retry-init", { faults: { initialize: "dropFirstGeneration" } });
      const args = turnArgs(f, "RECOVERED", { request_id: "retry-once" });
      const failed = await tool(c, "codex_turn", args);
      expectError(failed, ["RPC_TIMEOUT"]);
      assert.equal(failed.body.retryable, true);
      assert.equal(failed.body.requires_reconcile, false);
      assert.equal(c.method("thread/start").length, 0);
      const recovered = await c.mcp.callTool("codex_turn", args);
      assert.equal(jobId(recovered), failed.body.job_id);
      assert.equal(recovered.finalMessage, "RECOVERED");
      assert.equal(c.method("initialize").length, 2);
      assert.equal(c.method("thread/start").length, 1);
      assert.equal(c.method("turn/start").length, 1);
      assert.equal(Object.keys(f.state().jobs.entries).length, 1);
    }],
    ["initialize-drop", async (f) => {
      const c = f.start("initialize", { faults: { initialize: "drop" } });
      expectError(await tool(c, "codex_models", {}), ["RPC_TIMEOUT"]);
      assert.equal(c.method("initialize").length, 1);
      assert.equal(c.method("model/list").length, 0);
    }],
    ["metadata-read-drop", async (f) => {
      const c = f.start("read", { faults: { "thread/read": "drop" } });
      const response = await tool(c, "codex_session", {
        conversation_id: identity, action: "attach", thread_id: "fixture-existing", cwd: f.workspace,
      });
      expectError(response, ["RPC_TIMEOUT"]);
      assert.equal(c.method("thread/read")[0]?.message.params.includeTurns ?? false, false);
      assert.equal(c.method("thread/read").length, 1);
      assert.equal(c.method("thread/resume").length, 0);
    }],
    ["start-timeout-and-late-response", async (f) => {
      const c = f.start("late", { faults: { "turn/start": "barrier", "model/list": "barrier" } });
      const args = turnArgs(f, "POSSIBLY_SENT", { request_id: "same-start" });
      const outcome = tool(c, "codex_turn", args).catch((error) => error);
      await c.barrier("turn/start#1");
      const timedOut = await outcome;
      const laterRpc = c.mcp.callTool("codex_models", {});
      void laterRpc.catch(() => {});
      await c.barrier("model/list#1");
      await c.release("turn/start#1", "hold");
      await c.release("model/list#1");
      const models = await laterRpc;
      assert.ok(models.models.length);
      const retry = await tool(c, "codex_turn", args);
      const blocker = await tool(c, "codex_turn", { ...args, request_id: "different-start" });
      if (timedOut instanceof Error) throw timedOut;
      expectError(timedOut, ["DISPATCH_UNKNOWN"]);
      assert.ok(jobId(retry.body) || jobId(retry.body.error || {}));
      expectError(blocker, ["THREAD_BUSY"]);
      assert.equal(c.method("turn/start").length, 1);
    }],
  ],
  F04: [
    ...["early", "earlySameChunk"].map((mode) => [mode, async (f) => {
      const c = f.start("early", { faults: { "turn/start": mode } });
      const value = await turn(c, f, "EARLY_OUTPUT");
      assert.equal(value.status, "completed", "Early terminal event was lost, returned " + value.status);
      assert.equal(value.finalMessage, "EARLY_OUTPUT");
      assert.ok(jobId(value), "No saved job reference for early terminal event");
      assert.equal((await resultFor(c, jobId(value))).finalMessage, "EARLY_OUTPUT");
    }]),
    ...["earlyOverflow", "earlyContradiction"].map((mode) => [mode, async (f) => {
      const c = f.start("limit", { faults: { "turn/start": mode } });
      const response = await tool(c, "codex_turn", turnArgs(f, "INCONSISTENT_START"));
      expectError(response, ["DISPATCH_UNKNOWN", "PROTOCOL_ERROR", "EVENT_BUFFER_OVERFLOW"]);
      assert.equal((await session(c, "status")).roles.dev?.turnCount || 0, 0);
    }]),
  ],
  F05: [
    ["late-and-duplicate-events", async (f) => {
      const c = f.start("late", { faults: { "turn/start": ["normal", "hold"] } });
      const a = await turn(c, f, "OLD_OUTPUT");
      const b = await turn(c, f, "NEW_OUTPUT");
      const oldItem = { type: "agentMessage", id: "old", text: "LATE_OLD_TEXT" };
      const newItem = { type: "commandExecution", id: "cmd", command: "fixture", status: "completed", exitCode: 0 };
      const item = (ids, data) => notification("item/completed", { threadId: ids.threadId, turnId: ids.turnId, item: data });
      await c.sendControl({ action: "frames", messages: [
        item(a, oldItem), item({ threadId: a.threadId }, oldItem),
        notification("thread/compacted", { threadId: a.threadId, turnId: a.turnId }),
        notification("thread/tokenUsage/updated", {
          threadId: a.threadId, turnId: a.turnId, tokenUsage: { last: { inputTokens: 999 } },
        }),
        completedFrame(a), completedFrame(a),
        item(b, newItem), item(b, newItem),
      ] });
      await finish(c, b, { text: null });
      const result = await session(c, "wait");
      const state = await session(c, "status");
      assert.equal(result.turnId, b.turnId);
      assert.equal(result.finalMessage, "", "Late old output leaked into the new turn");
      assert.equal(result.compacted, false);
      assert.equal(result.usage, null);
      assert.equal(result.commandsRunTotal, 1);
      assert.equal(state.roles.dev.turnCount, 2);
      assert.equal((await resultFor(c, jobId(a))).finalMessage, "OLD_OUTPUT");
    }],
    ["settle-once", async (f) => {
      const c = f.start("duplicate", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "ONCE");
      await finish(c, active, { usage: [25, 5, 2] });
      await c.sendControl({ action: "frames", messages: [completedFrame(active), completedFrame(active)] });
      assert.equal((await session(c, "wait")).status, "completed");
      const { roles } = await session(c, "status");
      assert.equal(roles.dev.turnCount, 1);
      assert.equal(roles.dev.totalInputTokens, 25);
    }],
    ["duplicate-command-item", async (f) => {
      const c = f.start("duplicate-command", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "COMMAND");
      const item = { type: "commandExecution", id: "same-command", command: "fixture", status: "completed", exitCode: 0 };
      const frame = notification("item/completed", { ...activeIds(active), item });
      await c.sendControl({ action: "frames", messages: [frame, frame] });
      await finish(c, active);
      assert.equal((await session(c, "wait")).commandsRunTotal, 1, "Duplicate item counted twice");
    }],
  ],
  F06: [
    ["repeat-legacy-wait", async (f) => {
      const c = f.start("wait", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "NO_WAITER");
      await finish(c, active);
      const first = await session(c, "wait");
      const second = await session(c, "wait");
      assert.equal(second.finalMessage, first.finalMessage);
      assert.equal(second.turnId, first.turnId);
    }],
    ["durable-result-after-disconnect", async (f) => {
      const c = f.start("before", { faults: { "turn/start": "hold" } });
      const request = turnArgs(f, "DURABLE", { request_id: "durable-request" });
      const turnCall = tool(c, "codex_turn", request);
      void turnCall.catch(() => {});
      const ids = await startResult(c);
      // Drop the delivery channel while the first call is still awaiting its terminal event.
      c.mcp.child.stdout.pause();
      await finish(c, ids);
      await until(() => f.state().conversations?.[identity]?.roles?.dev?.turnCount === 1, "persisted terminal accounting");
      await f.stop(c.mcp);
      const next = f.start("after");
      const replay = await next.mcp.callTool("codex_turn", request);
      assert.equal(replay.finalMessage, "DURABLE");
      assert.equal(next.method("turn/start").length, 0, "Replaying the request dispatched a second turn");
      const id = jobId(replay);
      assert.ok(id, "No reusable job ID");
      const first = await resultFor(next, id);
      assert.equal(first.finalMessage, "DURABLE");
      expectError(await tool(next, "codex_turn", { ...request, prompt: "DIFFERENT" }), ["IDEMPOTENCY_CONFLICT"]);
      await turn(next, f, "LATER", { request_id: "later" });
      assert.deepEqual(await resultFor(next, id), first);
      assert.equal((await session(next, "status")).roles.dev.turnCount, 2);
    }],
    ...[false, true].map((disconnect) => [disconnect ? "terminal-publish-error-recovers-on-shutdown" : "terminal-publish-error", async (f) => {
      const c = f.start("publish", { faults: { "turn/start": ["hold", "normal"] } });
      const active = await turn(c, f, "NOT_DURABLE");
      const stateFile = path.join(f.data, "state.json");
      const backup = path.join(f.data, "old.json");
      const prior = readText(stateFile);
      const readableButUnwritable = process.platform !== "win32" && process.getuid?.() !== 0;
      if (readableButUnwritable) chmodSync(f.data, 0o500);
      else {
        // Elevated users can bypass mode bits. Use an invalid rename target there.
        renameSync(stateFile, backup);
        mkdirSync(stateFile);
      }
      let response;
      try {
        await finish(c, active);
        response = await tool(c, "codex_session", { conversation_id: identity, action: "wait", timeout_sec: 1 });
      } finally {
        if (readableButUnwritable) chmodSync(f.data, 0o700);
      }
      assert.equal(readText(readableButUnwritable ? stateFile : backup), prior);
      expectError(response, ["STORAGE_UNAVAILABLE"]);
      assert.equal(c.method("turn/start").length, 1);
      assert.equal(JSON.parse(prior).conversations[identity].roles.dev.turnCount, 0);
      if (!readableButUnwritable) {
        rmSync(stateFile, { recursive: true });
        renameSync(backup, stateFile);
      }
      let reader = c;
      if (disconnect) {
        c.mcp.child.stdin.end();
        await until(() => c.mcp.child.exitCode !== null, "graceful terminal settlement before exit");
        assert.equal(c.mcp.child.exitCode, 0);
        assert.equal(f.state().jobs.entries[jobId(active)].phase, "terminal");
        assert.equal(f.state().conversations[identity].roles.dev.turnCount, 1);
        reader = f.start("fresh-result-reader");
      }
      const [saved, waited] = await Promise.all([
        resultFor(reader, jobId(active)), session(reader, "wait", { job_id: jobId(active) }),
      ]);
      assert.equal(saved.finalMessage, "NOT_DURABLE");
      assert.equal(waited.turnId, saved.turnId);
      assert.equal(f.state().conversations[identity].roles.dev.turnCount, 1);
      assert.equal(f.state().jobs.entries[jobId(active)].phase, "terminal");
      assert.deepEqual(await resultFor(reader, jobId(active)), saved);
      await turn(reader, f, "RESERVATION_RELEASED");
      assert.equal(f.state().conversations[identity].roles.dev.turnCount, 2);
    }]),
  ],
  F07: [
    ["cross-process-case-insensitive-workspace", async (f) => {
      const child = path.join(f.workspace, "src");
      const alias = path.join(f.workspace, "SRC");
      mkdirSync(child);
      if (!sameFileIdentity(child, alias)) return "test volume is case-sensitive";
      const nested = path.join(alias, "nested");
      mkdirSync(nested);
      const owner = f.start("case-owner", { faults: { "turn/start": "hold" } });
      const contender = f.start("case-contender");
      const active = await turn(owner, f, "CASE_OWNER", { cwd: child });
      for (const [index, cwd] of [alias, nested].entries()) {
        const response = await tool(contender, "codex_turn", turnArgs(f, "CASE_CONCURRENT", { cwd, conversation_id: "case-contender-" + index }));
        assert.equal(response.isError, false);
        assert.equal(response.body.status, "completed");
      }
      const sameConv = await tool(contender, "codex_turn", turnArgs(f, "SAME_CONV", { cwd: alias, conversation_id: identity }));
      expectError(sameConv, ["THREAD_BUSY"]);
      assert.equal(sameConv.body.job_id, jobId(active));
      assert.equal(contender.method("turn/start").length, 2);
      await finish(owner, active);
      assert.equal((await session(owner, "wait")).status, "completed");
    }],
    ["first-dev-and-review-cannot-claim-different-workspaces", async (f) => {
      const a = f.start("first-dev", { faults: { "thread/start": "barrier" } }, { CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "1800" });
      const b = f.start("first-review");
      const dev = turn(a, f, "FIRST_DEV");
      void dev.catch(() => {});
      await a.barrier("thread/start#1");
      const review = await tool(b, "codex_review", {
        conversation_id: identity, cwd: f.otherWorkspace, target_type: "uncommittedChanges", timeout_sec: 1,
      });
      expectError(review, ["WORKSPACE_MISMATCH"]);
      assert.equal(b.method("initialize").length, 0);
      await a.release("thread/start#1");
      assert.equal((await dev).status, "completed");
      const conv = f.state().conversations[identity];
      assert.equal(conv.cwd, realpathSync(f.workspace));
      assert.deepEqual(Object.keys(conv.roles), ["dev"]);
    }],
    ["same-conversation-single-active-turn", async (f) => {
      const c = f.start("conv-single", { faults: { "turn/start": ["hold", "normal"], "review/start": ["hold", "normal"] } });
      const activeDev = await turn(c, f, "DEV_ACTIVE", { request_id: "single-dev-1" });
      assert.equal(activeDev.status, "running");
      const retryActive = await tool(c, "codex_turn", turnArgs(f, "DEV_ACTIVE", { request_id: "single-dev-1" }));
      assert.equal(retryActive.isError, false);
      assert.equal(jobId(retryActive.body), jobId(activeDev));
      const blockedReview = await tool(c, "codex_review", {
        conversation_id: identity, cwd: f.workspace, target_type: "uncommittedChanges",
        request_id: "blocked-review", timeout_sec: 1,
      });
      expectError(blockedReview, ["CONVERSATION_BUSY"]);
      assert.equal(blockedReview.body.job_id, jobId(activeDev));
      assert.equal(blockedReview.body.requires_reconcile, false);
      assert.equal(c.method("review/start").length, 0);
      assert.equal(c.method("thread/start").length, 1);
      await finish(c, activeDev);
      assert.equal((await session(c, "wait", { job_id: jobId(activeDev) })).status, "completed");

      const activeReview = await tool(c, "codex_review", {
        conversation_id: identity, cwd: f.workspace, target_type: "uncommittedChanges",
        request_id: "active-review-1", timeout_sec: 1,
      });
      assert.equal(activeReview.isError, false);
      assert.equal(activeReview.body.status, "running");
      const blockedDev = await tool(c, "codex_turn", turnArgs(f, "BLOCKED_BY_REVIEW", { request_id: "blocked-dev" }));
      expectError(blockedDev, ["CONVERSATION_BUSY"]);
      assert.equal(blockedDev.body.job_id, jobId(activeReview.body));
      assert.equal(blockedDev.body.requires_reconcile, false);
      assert.equal(c.method("turn/start").length, 1);
      await finish(c, activeReview.body);
      assert.equal((await session(c, "wait", { job_id: jobId(activeReview.body) })).status, "completed");
      const nextDev = await turn(c, f, "DEV_AFTER_REVIEW", { request_id: "dev-after-review" });
      assert.equal(nextDev.status, "completed");
    }],
    ["same-conversation-cross-process-dev-blocks-review", async (f) => {
      const a = f.start("conv-owner", { faults: { "thread/start": "barrier" } });
      const b = f.start("conv-peer");
      const devPending = turn(a, f, "CROSS_DEV", { request_id: "cross-dev" });
      void devPending.catch(() => {});
      await a.barrier("thread/start#1");
      const crossReview = await tool(b, "codex_review", {
        conversation_id: identity, cwd: f.workspace, target_type: "uncommittedChanges",
        request_id: "cross-review", timeout_sec: 1,
      });
      expectError(crossReview, ["CONVERSATION_BUSY"]);
      assert.ok(crossReview.body.job_id);
      assert.equal(b.trace().length, 0);
      await a.release("thread/start#1");
      const devDone = await devPending;
      assert.equal(devDone.status, "completed");
      assert.equal(crossReview.body.job_id, jobId(devDone));
    }],
    ["same-conversation-unknown-blocks-other-role", async (f) => {
      const c = f.start("conv-unknown", { faults: { "turn/start": "drop" } }, { CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "200" });
      const unknown = await tool(c, "codex_turn", turnArgs(f, "DROP_DEV", { request_id: "unknown-dev" }));
      expectError(unknown, ["DISPATCH_UNKNOWN"]);
      assert.equal(unknown.body.requires_reconcile, true);
      const blockedReview = await tool(c, "codex_review", {
        conversation_id: identity, cwd: f.workspace, target_type: "uncommittedChanges",
        request_id: "review-while-unknown", timeout_sec: 1,
      });
      expectError(blockedReview, ["CONVERSATION_BUSY"]);
      assert.equal(blockedReview.body.requires_reconcile, true);
      assert.equal(blockedReview.body.job_id, unknown.body.job_id);
      assert.equal(c.method("review/start").length, 0);
    }],
    ...[false, true].map((subdirectoryFirst) => [subdirectoryFirst ? "cross-process-subdirectory-vs-root" : "cross-process-root-vs-subdirectory", async (f) => {
      const child = path.join(f.workspace, "sub");
      mkdirSync(child);
      const [firstCwd, nextCwd] = subdirectoryFirst ? [child, f.workspace] : [f.workspace, child];
      const a = f.start("nested-owner", { faults: { "turn/start": "hold" } });
      const b = f.start("nested-contender");
      const active = await turn(a, f, "ROOT_OR_SUB", { cwd: firstCwd });
      const response = await tool(b, "codex_turn", turnArgs(f, "NESTED_CONCURRENT", {
        conversation_id: "nested-contender", cwd: nextCwd,
      }));
      assert.equal(response.isError, false);
      assert.equal(response.body.status, "completed");
      assert.equal(b.method("turn/start").length, 1);
      assert.equal(a.method("thread/start")[0].message.params.cwd, realpathSync(firstCwd));
      await finish(a, active);
    }]),
    ...[false, true].map((existing) => [existing ? "same-process-existing" : "same-process-fresh", async (f) => {
      const method = existing ? "turn/start" : "thread/start";
      const label = method + "#" + (existing ? "2" : "1");
      const c = f.start("same", { faults: { [method]: existing ? ["normal", "barrier"] : ["barrier"] } });
      if (existing) await turn(c, f, "SEED");
      const first = tool(c, "codex_turn", turnArgs(f, "FIRST"));
      void first.catch(() => {});
      await c.barrier(label);
      const second = tool(c, "codex_turn", turnArgs(f, "SECOND"));
      void second.catch(() => {});
      // Wait for either the contender's response or evidence it dispatched before releasing the first.
      await Promise.race([
        second,
        c.seen("in", (message) => message.method === method && c.method(method).length > (existing ? 2 : 1), "contending RPC"),
      ]);
      await c.release(label);
      const [winner, loser] = await Promise.all([first, second]);
      assert.equal(c.method("thread/start").length, 1, "Duplicate thread starts on a new role");
      assert.equal(c.method("turn/start").length, existing ? 2 : 1, "Duplicate turn starts on one role");
      assert.equal(winner.isError, false);
      expectError(loser, ["THREAD_BUSY"]);
    }]),
    ["cross-process-different-workspaces", async (f) => {
      const opts = { faults: { "thread/start": "barrier" } };
      const a = f.start("one", opts);
      const b = f.start("two", opts);
      const other = "other-conversation";
      const first = turn(a, f, "FIRST", { request_id: "first" });
      const second = turn(b, f, "SECOND", { conversation_id: other, cwd: f.otherWorkspace, request_id: "second" });
      void first.catch(() => {});
      void second.catch(() => {});
      await Promise.all([a.barrier("thread/start#1"), b.barrier("thread/start#1")]);
      await a.release("thread/start#1");
      const aResult = await first;
      await b.release("thread/start#1");
      const bResult = await second;
      assert.equal(aResult.status, "completed");
      assert.equal(bResult.status, "completed");
      const { conversations } = f.state();
      assert.deepEqual(Object.keys(conversations).sort(), [identity, other].sort(),
        "Concurrent MCP writes lost a conversation binding");
      assert.equal(conversations[identity].roles.dev.turnCount, 1);
      assert.equal(conversations[other].roles.dev.turnCount, 1);
      assert.equal((await resultFor(b, jobId(aResult))).finalMessage, "FIRST");
      assert.equal((await resultFor(a, jobId(bResult), other)).finalMessage, "SECOND");
    }],
    ...[false, true].map((sameThread) => [sameThread ? "cross-process-same-thread" : "cross-process-canonical-workspace", async (f) => {
      const a = f.start("owner", { faults: { "turn/start": ["normal", "barrier"] } });
      const seeded = await turn(a, f, "SEED", { request_id: "seed" });
      const sharedThread = { [seeded.threadId]: { cwd: f.workspace } };
      const b = f.start("contender", { threads: sharedThread });
      const alias = path.join(f.dir, "workspace-alias");
      linkDirectory(f.workspace, alias);
      assert.equal(realpathSync(alias), realpathSync(f.workspace));
      const winner = turn(a, f, "OWNER", { request_id: "owner" });
      void winner.catch(() => {});
      await a.barrier("turn/start#2");
      const other = sameThread ? identity : "other-conversation";
      const contender = tool(b, "codex_turn", turnArgs(f, "CONTENDER", {
        conversation_id: other, cwd: alias, request_id: "contender",
      }));
      void contender.catch(() => {});
      await Promise.race([contender, b.seen("in", (message) => message.method === "turn/start", "contending dispatch")]);
      await a.release("turn/start#2", "hold");
      const active = await startResult(a, 1);
      const peerResult = await contender;
      await finish(a, active);
      const ownerResult = await winner;
      assert.equal(ownerResult.status, "completed");
      const { conversations } = f.state();
      assert.equal(conversations[identity].roles.dev.threadId, seeded.threadId);
      assert.equal(conversations[identity].roles.dev.turnCount, 2);
      if (sameThread) {
        assert.equal(crossDispatches(a, b), 1, "Two MCP processes dispatched work to one owned thread");
        expectError(peerResult, ["THREAD_BUSY"]);
      } else {
        assert.equal(crossDispatches(a, b), 2, "Separate conversations should run concurrently in the same workspace");
        assert.equal(peerResult.isError, false);
        assert.equal(peerResult.body.status, "completed");
        assert.equal(conversations[other].roles.dev.turnCount, 1);
      }
      assert.equal((await resultFor(b, jobId(seeded))).finalMessage, "SEED");
      assert.equal((await resultFor(b, jobId(ownerResult))).finalMessage, "OWNER");
    }]),
  ],
  F08: [
    ["explicit-conversation-id", async (f) => {
      const c = f.start("identity", {}, { ANTIGRAVITY_CONVERSATION_ID: "old-fallback" });
      const request = { cwd: f.workspace, prompt: "MISSING_CONVERSATION", timeout_sec: 1 };
      const invalid = [undefined, "", "  ", "default", 17];
      const { tools } = await c.mcp.rpc("tools/list");
      const scopedTools = ["codex_turn", "codex_review", "codex_reply", "codex_session", "codex_steer", "codex_result"];
      for (const name of scopedTools) {
        assert.ok(tools.find((entry) => entry.name === name).inputSchema.required.includes("conversation_id"));
        for (const conversation_id of invalid) {
          expectError(await tool(c, name, { ...request, conversation_id }), ["INVALID_IDENTITY"]);
        }
      }
      assert.equal(c.method("initialize").length, 0, "Invalid conversation IDs dispatched RPCs");
    }],
    ["cross-conversation-reply", async (f) => {
      const c = f.start("reply");
      const active = await turn(c, f, "TRIGGER_USER_INPUT");
      const response = await tool(c, "codex_reply", {
        conversation_id: "another-conversation", interaction_id: active.interaction.interactionId,
        response: { answers: { plan_choice: "方案 A" } },
      });
      const replies = () => c.trace().filter((row) => row.direction === "in" && row.message.id === 9003 && !row.message.method);
      // Fence the bridge's outbound frames before counting a response it may have sent.
      await c.mcp.callTool("codex_models", {});
      assert.equal(replies().length, 0, "Unauthorized reply reached App Server");
      expectError(response, ["STALE_INTERACTION", "INVALID_IDENTITY"]);
      const own = await c.mcp.callTool("codex_reply", {
        conversation_id: identity, interaction_id: active.interaction.interactionId,
        response: { answers: { plan_choice: "方案 B" } }, timeout_sec: 1,
      });
      assert.equal(own.finalMessage, "USER_SELECTED:方案 B");
    }],
    ["cross-conversation-result", async (f) => {
      const c = f.start("result");
      const result = await turn(c, f, "PRIVATE_RESULT");
      const response = await tool(c, "codex_result", { conversation_id: "another-conversation", job_id: jobId(result) || "unknown" });
      expectError(response, ["INVALID_IDENTITY", "JOB_NOT_FOUND", "TASK_NOT_FOUND"]);
      assert.ok(!JSON.stringify(response.body).includes("PRIVATE_RESULT"));
    }],
    ...[
      ["bad-config-json", "config.json", "{"],
      ["bad-config-shape", "config.json", '{"roles":{"dev":{"sandbox":"invalid"}}}'],
      ["bad-state-json", "state.json", "{"],
      ["bad-state-shape", "state.json", '{"conversations":[]}'],
      ["unreadable-state", "state.json", null],
    ].map(([label, file, contents]) => [label, async (f) => {
      const target = path.join(f.data, file);
      if (contents === null) mkdirSync(target);
      else writeFileSync(target, contents);
      const c = f.start("storage");
      const response = await tool(c, "codex_turn", turnArgs(f, "FAIL_CLOSED"));
      expectError(response, ["STORAGE_UNAVAILABLE"]);
      assert.equal(c.method("turn/start").length, 0);
      if (contents !== null) assert.equal(readText(target), contents);
      const hook = await f.hook("pre-tool-use", {
        conversationId: identity, cwd: f.workspace, workspacePaths: [f.workspace],
        toolCall: { name: "codex_turn", args: { conversation_id: identity, prompt: "FAIL_CLOSED" } },
      });
      assert.equal(hook.parsed.decision, "deny");
      const write = await f.hook("pre-tool-use", {
        conversationId: identity, cwd: f.workspace, workspacePaths: [f.workspace],
        toolCall: { name: "write_file", args: { Path: path.join(f.workspace, "change.ts") } },
      });
      assert.equal(write.parsed.decision, "deny");
      const alias = path.join(f.dir, "workspace-link");
      linkDirectory(f.workspace, alias);
      const throughAlias = await f.hook("pre-tool-use", {
        conversationId: identity, cwd: f.workspace, workspacePaths: [f.workspace],
        toolCall: { name: "write_file", args: { Path: path.join(alias, "new", "change.ts") } },
      });
      assert.equal(throughAlias.parsed.decision, "deny");
      const read = await f.hook("pre-tool-use", {
        conversationId: identity, cwd: f.workspace, workspacePaths: [f.workspace],
        toolCall: { name: "read_file", args: { Path: path.join(f.workspace, "change.ts") } },
      });
      assert.equal(read.rawStdout, "");
    }]),
    ["fresh-storage", async (f) => {
      const c = f.start("fresh");
      const result = await turn(c, f, "FIRST_USE");
      assert.equal(result.status, "completed");
      assert.equal((await session(c, "status")).roles.dev.turnCount, 1);
    }],
  ],
  F09: [
    ...["systemError", "missingStatus", "unrecognized", "notLoaded"].map((status) => ["legacy-resume-status-" + status, async (f) => {
      const slot = legacyDevSlot(f.workspace, "legacy-resume-status");
      seedLegacyState(f, { [identity]: legacyConversation(identity, f.workspace, { dev: slot }) });
      const c = f.start("resume-status", {
        threads: { [slot.threadId]: { status: { type: status } } },
        faults: status === "missingStatus" ? { "thread/resume": "missingStatus" } : {},
      });
      const response = await tool(c, "codex_turn", turnArgs(f, "RESUMED_STATUS"));
      assert.equal(c.method("thread/resume").length, 1);
      if (status === "notLoaded") {
        assert.equal(response.isError, false);
        assert.equal(response.body.status, "completed");
        assert.equal(c.method("turn/start").length, 1);
        return;
      }
      expectError(response, ["DISPATCH_UNKNOWN"]);
      assert.equal(response.body.requires_reconcile, true);
      assert.equal(f.state().jobs.entries[response.body.job_id].phase, "unknown");
      expectError(await tool(c, "codex_turn", turnArgs(f, "BUSY_ROLE")), ["THREAD_BUSY"]);
      assert.equal(c.method("turn/start").length, 0);
      const contender = f.start("resume-status-contender");
      const peerResult = await tool(contender, "codex_turn", turnArgs(f, "FREE_SPACE", { conversation_id: "contender" }));
      assert.equal(peerResult.isError, false);
      assert.equal(peerResult.body.status, "completed");
      assert.equal(contender.method("turn/start").length, 1);
    }]),
    ["legacy-duplicate-slots-block-before-resume-and-fork", async (f) => {
      const shared = legacyDevSlot(f.workspace, "legacy-shared");
      const unaffected = legacyDevSlot(f.otherWorkspace, "legacy-unique");
      seedLegacyState(f, {
        [identity]: legacyConversation(identity, f.workspace, {
          dev: shared, review: { ...shared, role: "review" },
        }),
        duplicate: legacyConversation("duplicate", f.workspace, { dev: shared }),
        unaffected: legacyConversation("unaffected", f.otherWorkspace, { dev: unaffected }),
      });
      const c = f.start("legacy-dup");
      expectError(await tool(c, "codex_turn", turnArgs(f, "DUPLICATE")), ["THREAD_ALREADY_BOUND"]);
      expectError(await tool(c, "codex_turn", turnArgs(f, "DUPLICATE_OTHER", { conversation_id: "duplicate" })), ["THREAD_ALREADY_BOUND"]);
      expectError(await tool(c, "codex_review", {
        conversation_id: identity, cwd: f.workspace, target_type: "uncommittedChanges",
      }), ["THREAD_ALREADY_BOUND"]);
      expectError(await tool(c, "codex_session", { conversation_id: identity, action: "fork", role: "dev" }), ["THREAD_ALREADY_BOUND"]);
      assert.equal(c.trace().length, 0, "A duplicate binding reached the App Server");
      const result = await turn(c, f, "UNRELATED", { conversation_id: "unaffected", cwd: f.otherWorkspace });
      assert.equal(result.threadId, unaffected.threadId);
      assert.equal(f.state().conversations.unaffected.roles.dev.turnCount, 8);
    }],
    ...[["legacy-populated-upgrade", "xhigh"], ["legacy-populated-upgrade-normalizes-empty-effort", ""]].map(([label, effort]) => [label, async (f) => {
      const slot = legacyDevSlot(f.workspace, "legacy-id", effort);
      seedLegacyState(f, { [identity]: legacyConversation(identity, f.workspace, { dev: slot }) });
      const { model, sandbox, approvalPolicy, reasoningEffort } = slot;
      writeFileSync(path.join(f.data, "config.json"), JSON.stringify({
        defaultEnabled: true, enabledWorkspaces: [f.workspace], roles: { dev: { model, sandbox, approvalPolicy, reasoningEffort } },
      }));
      const c = f.start("legacy-upgrade");
      const normalized = effort || null;
      assert.equal((await c.mcp.callTool("codex_config", { action: "get" })).config.roles.dev.reasoningEffort, normalized);
      assert.equal((await session(c, "status")).roles.dev.reasoningEffort, normalized);
      const resumed = await turn(c, f, "UPGRADED");
      assert.equal(resumed.threadId, slot.threadId);
      assert.equal(c.method("thread/resume").length, 1);
      assert.equal(c.method("thread/start").length, 0);
      const saved = f.state().conversations[identity].roles.dev;
      assert.equal(saved.reasoningEffort, normalized);
      assert.equal(saved.turnCount, 8);
      for (const counter of ["compactedCount", "totalInputTokens", "totalCachedInputTokens", "totalOutputTokens"]) {
        assert.equal(saved[counter], slot[counter]);
      }
    }]),
    ["active-legacy-resume-retains-reconciliation-reservation", async (f) => {
      const slot = legacyDevSlot(f.workspace, "active-legacy");
      seedLegacyState(f, { [identity]: legacyConversation(identity, f.workspace, { dev: slot }) });
      const a = f.start("active-legacy", { threads: { [slot.threadId]: { status: { type: "active", activeFlags: [] } } } });
      const response = await tool(a, "codex_turn", turnArgs(f, "ALREADY_ACTIVE"));
      expectError(response, ["THREAD_BUSY"]);
      assert.equal(response.body.requires_reconcile, true);
      const job = f.state().jobs.entries[response.body.job_id];
      assert.equal(job.phase, "unknown");
      assert.equal(job.threadId, slot.threadId);
      assert.equal(a.method("turn/start").length, 0);
      const b = f.start("legacy-contender");
      expectError(await tool(b, "codex_session", {
        conversation_id: identity, action: "reset", role: "dev", confirm_reset: true,
      }), ["THREAD_BUSY"]);
      expectError(await tool(b, "codex_turn", turnArgs(f, "SAME_THREAD")), ["THREAD_BUSY"]);
      assert.equal(b.trace().length, 0);
      const peerResult = await tool(b, "codex_turn", turnArgs(f, "SAME_WORKSPACE", { conversation_id: "legacy-contender" }));
      assert.equal(peerResult.isError, false);
      assert.equal(peerResult.body.status, "completed");
    }],
    ...["reset", "attach", "fork"].map((action) => ["active-" + action, async (f) => {
      const c = f.start("active", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "ACTIVE");
      const response = await tool(c, "codex_session", {
        action, conversation_id: identity, role: "dev", confirm_reset: true,
        thread_id: "replacement", cwd: f.workspace,
      });
      assert.equal(c.method("thread/fork").length + c.method("thread/resume").length, 0,
        "Binding-changing RPC was dispatched during an active turn");
      expectError(response, ["THREAD_BUSY"]);
      assert.equal((await session(c, "status")).roles.dev.threadId, active.threadId);
    }]),
    ...[
      ["starting", "turn/start", "barrier", false],
      ["unknown", "turn/start", "drop", false],
      ["cancelling", "turn/interrupt", "ackOnly", true],
    ].map(([label, method, mode, interrupt]) => ["guard-" + label, async (f) => {
      const faults = { [method]: mode, ...(interrupt && { "turn/start": "hold" }) };
      const c = f.start("guard", { faults });
      const started = turn(c, f, "RESERVED");
      void started.catch(() => {});
      if (interrupt) {
        await started;
        await session(c, "interrupt");
      } else if (mode === "barrier") await c.barrier("turn/start#1");
      else {
        await c.seen("drop", (label) => label === "turn/start#1", "dropped start");
        await delay(500); // The mutation deadline has elapsed even though the mock never responded.
      }
      const response = await tool(c, "codex_session", { conversation_id: identity, action: "reset", confirm_reset: true });
      if (mode === "barrier") await c.release("turn/start#1");
      expectError(response, ["THREAD_BUSY"]);
    }]),
    ["cwd-check-and-realpath-alias", async (f) => {
      const c = f.start("cwd");
      const first = await turn(c, f, "BOUND");
      const alias = path.join(f.dir, "alias");
      linkDirectory(f.workspace, alias);
      const viaAlias = await turn(c, f, "SAME_CWD", { cwd: alias });
      assert.equal(viaAlias.threadId, first.threadId);
      const wrong = await tool(c, "codex_turn", turnArgs(f, "WRONG_CWD", { cwd: f.otherWorkspace }));
      expectError(wrong, ["WORKSPACE_MISMATCH"]);
      assert.equal(c.method("turn/start").length, 2);
    }],
    ["reset-confirmation", async (f) => {
      const c = f.start("reset");
      const first = await turn(c, f, "KEEP_HISTORY");
      expectError(await tool(c, "codex_session", { action: "reset", conversation_id: identity }),
        ["USER_CONFIRMATION_REQUIRED"]);
      expectError(await tool(c, "codex_session", { action: "reset", conversation_id: identity, confirm_reset: true, role: 1 }),
        ["INVALID_ARGUMENT"]);
      assert.equal((await session(c, "status")).roles.dev.threadId, first.threadId);
      const reset = await session(c, "reset", { role: "dev", confirm_reset: true });
      assert.equal(reset.roles.dev, undefined);
      assert.equal((await resultFor(c, jobId(first))).finalMessage, "KEEP_HISTORY");
      assert.equal(c.method("thread/archive").length + c.method("thread/delete").length, 0);
    }],
    ["attach-target-ownership", async (f) => {
      const c = f.start("owned");
      const first = await turn(c, f, "OWNED");
      const response = await tool(c, "codex_session", {
        conversation_id: "other-owner", action: "attach", thread_id: first.threadId, cwd: f.workspace,
      });
      assert.equal(c.method("thread/resume").length, 0, "Already-owned thread was resumed for a second owner");
      expectError(response, ["THREAD_ALREADY_BOUND"]);
    }],
    ["attach-target-active", async (f) => {
      const c = f.start("external", {
        threads: { external: { cwd: f.otherWorkspace, status: { type: "active", activeFlags: [] } } },
        faults: { "thread/read": ["normal", "barrier"] },
      });
      const response = await tool(c, "codex_session", {
        conversation_id: "active-target-owner", action: "attach", thread_id: "external", cwd: f.otherWorkspace,
      });
      assert.equal(c.method("thread/resume").length, 0, "An active external thread was resumed");
      expectError(response, ["THREAD_BUSY"]);
      assert.equal(response.body.requires_reconcile, true);
      const attach = session(c, "attach", { thread_id: "available", cwd: f.workspace });
      void attach.catch(() => {});
      await c.barrier("thread/read#2");
      const other = f.start("contender");
      expectError(await tool(other, "codex_turn", turnArgs(f, "MUST_NOT_DISPATCH")), ["THREAD_BUSY"]);
      assert.equal(other.method("turn/start").length, 0);
      await c.release("thread/read#2");
      assert.equal((await attach).attached.threadId, "available");
    }],
  ],
  F10: [
    ["overlapping-replies-cannot-claim-during-restoration", async (f) => {
      const c = f.start("reply-restore", { faults: { "turn/start": ["hold", "normal", "hold"], "model/list": "pauseStdin" } },
        { CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "600" });
      const active = await turn(c, f, "REPLY_TARGET");
      const filler = { conversation_id: "filler", cwd: f.otherWorkspace };
      await turn(c, f, "SEED", filler);
      await c.mcp.callTool("codex_models", {});
      await c.sendControl({ action: "question", ...activeIds(active), requestId: 92, label: "race-answer" });
      const pending = await session(c, "wait");
      const occupying = tool(c, "codex_turn", turnArgs(f, "x".repeat(700_000), { ...filler, request_id: "full" }));
      void occupying.catch(() => {});
      await until(() => Object.values(f.state().jobs.entries).some((job) => job.requestId === "full" && job.phase === "starting"), "large write queued");
      const answer = { conversation_id: identity, interaction_id: pending.interaction.interactionId,
        response: { answers: { "race-answer": "方案 A" } }, timeout_sec: 1 };
      const first = tool(c, "codex_reply", answer);
      void first.catch(() => {});
      await until(() => !f.state().conversations[identity].pendingInteractions.length, "first reply claimed");
      const lock = path.join(f.data, "state.lock");
      await until(() => {
        try {
          mkdirSync(lock);
          return true;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          // The projection rename can be observed just before the claim releases its lock.
          return false;
        }
      }, "test lock after the first claim", 300);
      try {
        // The queued reply expires while its restoration is blocked on the mutation lock.
        await delay(700);
        const competing = Promise.all([tool(c, "codex_reply", answer), tool(c, "codex_reply", answer)]);
        const refused = await Promise.race([competing, delay(300).then(() => null)]);
        assert.ok(refused, "A competing reply claimed the interaction before restoration completed");
        for (const response of refused) expectError(response, ["STALE_INTERACTION"]);
        assert.equal(wireReplies(c, 92).length, 0);
      } finally {
        rmSync(lock, { recursive: true });
      }
      const unsent = await first;
      expectError(unsent, ["RPC_TIMEOUT"]);
      assert.equal(unsent.body.requires_reconcile, false);
      expectError(await occupying, ["DISPATCH_UNKNOWN"]);
      await c.sendControl({ action: "resumeStdin" });
      const replies = [tool(c, "codex_reply", answer), tool(c, "codex_reply", answer)];
      await c.seen("in", (message) => message.id === 92 && !message.method, "restored reply on wire");
      await finish(c, active);
      const responses = await Promise.all(replies);
      assert.equal(responses.filter((response) => !response.isError).length, 1);
      expectError(responses.find((response) => response.isError), ["STALE_INTERACTION"]);
      const [sent] = wireReplies(c, 92);
      assert.equal(wireReplies(c, 92).length, 1);
      assert.equal(sent.message.error, undefined);
      assert.deepEqual(sent.message.result, { answers: { "race-answer": { answers: ["方案 A"] } } });
    }],
    ["oversized-reply-can-be-retried", async (f) => {
      const c = f.start("large-answer");
      const active = await turn(c, f, "TRIGGER_USER_INPUT");
      const args = { conversation_id: identity, interaction_id: active.interaction.interactionId, timeout_sec: 1 };
      const rejected = await tool(c, "codex_reply", {
        ...args, response: { answers: { plan_choice: "x".repeat(2 * 1024 * 1024) } },
      });
      expectError(rejected, ["PROTOCOL_ERROR"]);
      assert.equal(rejected.body.requires_reconcile, false);
      assert.equal(wireReplies(c, 9003).length, 0);
      const hook = await f.hook("pre-invocation", { conversationId: identity, invocationNum: 0 });
      assert.ok(hook.rawStdout.includes(args.interaction_id));
      const answer = await c.mcp.callTool("codex_reply", { ...args, response: { answers: { plan_choice: "方案 A" } } });
      assert.equal(answer.finalMessage, "USER_SELECTED:方案 A");
      assert.equal(wireReplies(c, 9003).length, 1);
    }],
    ["unsent-auto-approval-falls-back-to-manual", async (f) => {
      const c = f.start("approval-queue", { faults: { "turn/start": ["hold", "normal", "hold"], "model/list": "pauseStdin" } });
      const active = await turn(c, f, "APPROVAL_TARGET");
      const filler = { conversation_id: "filler", cwd: f.otherWorkspace };
      await turn(c, f, "SEED", filler);
      await c.mcp.callTool("codex_models", {});
      await c.seen("fault", (value) => value === "stdin paused", "stdin paused");
      const occupyingPipe = tool(c, "codex_turn", turnArgs(f, "x".repeat(700_000), { ...filler, request_id: "fill-pipe" }));
      void occupyingPipe.catch(() => {});
      await until(() => Object.values(f.state().jobs.entries).some((job) =>
        job.requestId === "fill-pipe" && job.phase === "starting"), "large frame dispatch");
      await c.sendControl({ action: "approval", ...activeIds(active), requestId: 91, command: "echo fixture" });
      const paused = await session(c, "wait", { job_id: jobId(active) });
      assert.equal(paused.status, "awaiting_interaction");
      assert.equal(paused.autoApprovedCount, 0);
      await c.sendControl({ action: "resumeStdin" });
      assert.equal((await occupyingPipe).body.requires_reconcile, true);
      await c.mcp.callTool("codex_reply", {
        conversation_id: identity, interaction_id: paused.interaction.interactionId, response: "decline", timeout_sec: 1,
      });
      assert.equal(wireReplies(c, 91).length, 1);
      assert.equal(wireReplies(c, 91)[0].message.result.decision, "decline");
      await finish(c, active);
      assert.equal((await resultFor(c, jobId(active))).autoApprovedCount, 0);
    }],
    ["pre-park-and-typed-resolutions", async (f) => {
      const c = f.start("resolve", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "INTERACTIONS");
      await c.sendControl({ action: "question", ...activeIds(active), label: "resolved-before-park", requestId: 21, mode: "prePark" });
      await c.sendControl({ action: "question", ...activeIds(active), label: "numeric-request", requestId: 42 });
      await c.sendControl({ action: "question", ...activeIds(active), label: "string-request", requestId: "42" });
      for (const requestId of [42, 42]) await c.sendControl({ action: "resolve", threadId: active.threadId, requestId });
      // Snapshot writes may finish after the notification was read from the wire.
      let hook;
      await until(async () => {
        hook = await f.hook("pre-invocation", { conversationId: identity, invocationNum: 0 });
        return hook.rawStdout.includes("string-request")
          && !hook.rawStdout.includes("resolved-before-park")
          && !hook.rawStdout.includes("numeric-request");
      }, "only the unresolved string request in Hook output", 700).catch((error) => {
        if (!error.message.startsWith("Timed out waiting for ")) throw error;
      });
      assert.ok(hook.rawStdout.includes("string-request"));
      assert.ok(!hook.rawStdout.includes("resolved-before-park"), "Pre-park resolution left a stale question");
      assert.ok(!hook.rawStdout.includes("numeric-request"), "Numeric resolution left a stale question");
      const waiting = await session(c, "wait");
      assert.equal(waiting.status, "awaiting_interaction");
      assert.equal(waiting.interaction.payload.questions[0].id, "string-request");
      const reply = { conversation_id: identity, interaction_id: waiting.interaction.interactionId, timeout_sec: 1 };
      expectError(await tool(c, "codex_reply", { ...reply, response: { answers: { wrong: "answer" } } }), ["INVALID_ARGUMENT"]);
      const answer = { ...reply, response: { answers: { "string-request": "方案 A" } } };
      const responses = await Promise.all([tool(c, "codex_reply", answer), tool(c, "codex_reply", answer)]);
      assert.equal(responses.filter((response) => !response.isError).length, 1);
      expectError(responses.find((response) => response.isError), ["STALE_INTERACTION"]);
      assert.equal(c.trace().filter((row) => row.direction === "in" && row.message.id === "42" && !row.message.method).length, 1);
    }],
    ["request-id-reused-after-restart", async (f) => {
      const c = f.start("reused", { faults: { "turn/start": "hold" } });
      const first = await turn(c, f, "BEFORE");
      const firstPid = (await c.seen("ready", () => true, "first generation ready")).pid;
      await c.sendControl({ action: "question", ...activeIds(first), label: "old-question", requestId: 42 });
      const old = await session(c, "wait");
      await c.sendControl({ action: "resolve", threadId: first.threadId, requestId: 42 });
      await finish(c, first);
      await c.mcp.callTool("codex_models", {});
      appendFileSync(path.join(f.dir, "reused-control.jsonl"), '{"action":"exit"}\n');
      await until(() => !processExists(firstPid), "first mock generation exit");
      const second = await turn(c, f, "AFTER");
      assert.notEqual(second.turnId, first.turnId);
      await c.sendControl({ action: "question", ...activeIds(second), label: "new-question", requestId: 42 });
      const stale = await tool(c, "codex_reply", {
        conversation_id: identity, interaction_id: old.interaction.interactionId, response: { answers: { "old-question": "方案 A" } },
        timeout_sec: 1,
      });
      await c.mcp.callTool("codex_models", {});
      const replies = c.trace().filter((row) => row.direction === "in" && row.message.id === 42 && !row.message.method);
      assert.equal(replies.length, 0, "A stale interaction response reached the new mock generation");
      expectError(stale, ["STALE_INTERACTION"]);
      assert.equal((await session(c, "wait")).interaction.payload.questions[0].id, "new-question");
    }],
    ["non-command-approvals-require-user", async (f) => {
      const c = f.start("non-command", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "WAIT_APPROVAL_KINDS");
      await c.sendControl({
        action: "approval", ...activeIds(active), requestId: 51, command: "ls",
        extra: { kind: "writeStdin", approvalId: "cb-1" },
      });
      await c.sendControl({
        action: "approval", ...activeIds(active), requestId: 52, command: "ls",
        extra: { kind: "humanCommand" },
      });
      const pending = await until(() => {
        const entries = f.state().conversations[identity].pendingInteractions;
        return entries.length === 2 && entries;
      }, "two non-command approvals parked");
      assert.equal(pending[0].payload.kind, "writeStdin");
      assert.equal(pending[0].payload.approvalId, "cb-1");
      assert.equal(pending[1].payload.kind, "humanCommand");
      assert.equal(wireReplies(c, 51).length, 0);
      assert.equal(wireReplies(c, 52).length, 0);
      await finish(c, active);
      assert.equal((await session(c, "wait")).autoApprovedCount, 0);
    }],
    ["null-turnid-elicitation-routing", async (f) => {
      const c = f.start("null-turn-elicit", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "WAIT_ELICITATION");
      await c.sendControl({
        action: "frames",
        messages: [{
          jsonrpc: "2.0",
          id: 77,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: active.threadId,
            turnId: null,
            serverName: "github",
            environmentId: null,
            mode: "form",
            _meta: null,
            message: "Confirm repository scope",
            requestedSchema: { type: "object", properties: { repo: { type: "string" } } },
          },
        }],
      });
      const paused = await session(c, "wait", { job_id: jobId(active), timeout_sec: 1 });
      assert.equal(paused.status, "awaiting_interaction");
      assert.equal(paused.interaction.kind, "elicitation");
      await c.sendControl({
        action: "frames",
        messages: [{
          jsonrpc: "2.0",
          id: 78,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: "unknown-thread-id",
            turnId: null,
            serverName: "github",
            environmentId: null,
            mode: "form",
            _meta: null,
            message: "Unbound request",
            requestedSchema: { type: "object", properties: {} },
          },
        }],
      });
      await until(() => wireReplies(c, 78).length === 1, "unbound null-turnId elicitation rejected");
      assert.equal(wireReplies(c, 78)[0].message.error?.code, -32601);
      const replyPromise = tool(c, "codex_reply", {
        conversation_id: identity,
        interaction_id: paused.interaction.interactionId,
        response: { action: "accept", content: { repo: "codex" } },
        timeout_sec: 1,
      });
      await until(() => wireReplies(c, 77).length === 1, "bound null-turnId elicitation reply sent");
      assert.deepEqual(wireReplies(c, 77)[0].message.result, { action: "accept", content: { repo: "codex" }, _meta: null });
      await finish(c, active, { text: "ELICITATION_DONE" });
      const done = await replyPromise;
      assert.equal(done.body.status, "completed");
      assert.equal(done.body.finalMessage, "ELICITATION_DONE");
    }],
    ["restricted-approval-options-and-permissions-null-fields", async (f) => {
      const c = f.start("restricted-options", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "RESTRICTED_OPTIONS");
      await c.sendControl({
        action: "approval", ...activeIds(active), requestId: 81, command: "git push origin main --force",
        extra: { availableDecisions: ["accept", "decline", "cancel"] },
      });
      const pausedCmd = await session(c, "wait", { job_id: jobId(active), timeout_sec: 1 });
      assert.equal(pausedCmd.status, "awaiting_interaction");
      const hook = await f.hook("pre-invocation", { conversationId: identity, invocationNum: 0 });
      assert.ok(hook.parsed?.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('offered=["accept","decline","cancel"]'));
      const badCmd = await tool(c, "codex_reply", {
        conversation_id: identity,
        interaction_id: pausedCmd.interaction.interactionId,
        response: "acceptForSession",
        timeout_sec: 1,
      });
      expectError(badCmd, ["INVALID_ARGUMENT"]);
      assert.match(badCmd.body.message, /kind=command_approval/);
      assert.ok(badCmd.body.message.includes('offered=["accept","decline","cancel"]'));
      assert.equal(wireReplies(c, 81).length, 0);
      await c.mcp.callTool("codex_reply", {
        conversation_id: identity,
        interaction_id: pausedCmd.interaction.interactionId,
        response: "accept",
        timeout_sec: 1,
      });
      assert.deepEqual(wireReplies(c, 81)[0].message.result, { decision: "accept" });

      const fsGrant = { read: null, write: [f.workspace] };
      await c.sendControl({
        action: "frames",
        messages: [{
          jsonrpc: "2.0",
          id: 82,
          method: "item/permissions/requestApproval",
          params: {
            threadId: active.threadId,
            turnId: active.turnId,
            itemId: "perm-82",
            environmentId: null,
            startedAtMs: Date.now(),
            cwd: f.workspace,
            reason: "Need workspace write access",
            permissions: { network: null, fileSystem: fsGrant },
          },
        }],
      });
      const pausedPerm = await session(c, "wait", { job_id: jobId(active), timeout_sec: 1 });
      assert.equal(pausedPerm.status, "awaiting_interaction");
      assert.equal(pausedPerm.interaction.kind, "permissions_approval");
      const badPerm = await tool(c, "codex_reply", {
        conversation_id: identity,
        interaction_id: pausedPerm.interaction.interactionId,
        response: "acceptForSession",
        timeout_sec: 1,
      });
      expectError(badPerm, ["INVALID_ARGUMENT"]);
      assert.match(badPerm.body.message, /kind=permissions_approval/);
      assert.match(badPerm.body.message, /scope/);
      const replyPerm = tool(c, "codex_reply", {
        conversation_id: identity,
        interaction_id: pausedPerm.interaction.interactionId,
        response: { permissions: { network: null, fileSystem: fsGrant }, scope: "session" },
        timeout_sec: 1,
      });
      await until(() => wireReplies(c, 82).length === 1, "permissions approval sent");
      assert.deepEqual(wireReplies(c, 82)[0].message.result, { permissions: { fileSystem: fsGrant }, scope: "session" });
      await finish(c, active, { text: "RESTRICTED_OK" });
      const done = await replyPerm;
      assert.equal(done.body.status, "completed");
      assert.equal(done.body.finalMessage, "RESTRICTED_OK");
    }],
  ],
  F11: [
    ["drain-terminal-frame-before-exit", async (f) => {
      const c = f.start("terminal-exit", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "TERMINAL_BEFORE_EXIT");
      await c.sendControl({ action: "completeAndExit", ...activeIds(active), text: "FINAL_FROM_PIPE" });
      const outcome = await session(c, "wait", { job_id: jobId(active) });
      assert.equal(outcome.status, "completed");
      assert.equal(outcome.finalMessage, "FINAL_FROM_PIPE");
      assert.equal((await resultFor(c, jobId(active))).finalMessage, "FINAL_FROM_PIPE");
      assert.equal(f.state().conversations[identity].roles.dev.turnCount, 1);
    }],
    ["app-server-stdout-eof-retires-generation", async (f) => {
      await f.withAppClient("stdout-eof", { stdoutFd: 3, faults: { "turn/start": "hold" } }, async (client, c) => {
        const active = await client.runTurn({ conversationId: identity, role: "dev", cwd: f.workspace, prompt: "NO_TERMINAL", timeoutSec: 1 });
        assert.equal(active.status, "running");
        const old = client.transport;
        let eofWhileAlive = false;
        old.child.stdout.prependOnceListener("end", () => {
          eofWhileAlive = old.child.exitCode === null && old.child.signalCode === null;
        });
        await c.sendControl({ action: "stdoutEof" });
        const failed = await until(() => {
          const job = f.state().jobs.entries[jobId(active)];
          return job.phase === "unknown" && job.failure;
        }, "real protocol stdout EOF persisted");
        assert.equal(eofWhileAlive, true);
        assert.equal(failed.code, "DISPATCH_UNKNOWN");
        assert.match(failed.message, /stdout reached EOF/);
        await assert.rejects(client.result(identity, jobId(active)), { code: "DISPATCH_UNKNOWN" });
        assert.ok((await client.listModels(true)).data.length);
        assert.ok(client.transport.generation > old.generation);
      });
    }],
    ["mcp-stdout-disconnect-shuts-down-cleanly", async (f) => {
      const c = f.start("mcp-stdout", { faults: { "turn/start": "hold" } });
      const active = await turn(c, f, "WAIT_ON_DISCONNECTED_OUTPUT");
      const waiting = session(c, "wait", { job_id: jobId(active) });
      void waiting.catch(() => {});
      c.mcp.child.stdout.destroy();
      await until(() => c.mcp.child.exitCode !== null || c.mcp.child.signalCode !== null, "clean MCP exit on output disconnect", 3200);
      assert.equal(c.mcp.child.signalCode, null);
      assert.equal(c.mcp.child.exitCode, 0);
      assert.equal(f.state().jobs.entries[jobId(active)].phase, "unknown");
      assert.equal(f.state().conversations[identity].roles.dev.turnCount, 0);
    }],
    ["mcp-stdout-disconnect-stops-remote-wait", async (f) => {
      const owner = f.start("remote-job-owner", { faults: { "turn/start": "hold" } });
      const active = await turn(owner, f, "WAIT_FROM_ANOTHER_PROCESS");
      const waiter = f.start("remote-waiter");
      const waiting = session(waiter, "wait", { job_id: jobId(active), timeout_sec: 20 });
      void waiting.catch(() => {});
      assert.deepEqual(await waiter.mcp.rpc("ping"), {});
      waiter.mcp.child.stdout.destroy();
      void waiter.mcp.rpc("ping").catch(() => {});
      await until(() => waiter.mcp.child.exitCode !== null || waiter.mcp.child.signalCode !== null, "remote waiter exit on output disconnect", 3200);
      assert.equal(waiter.mcp.child.signalCode, null);
      assert.equal(waiter.mcp.child.exitCode, 0);
      assert.equal(f.state().jobs.entries[jobId(active)].phase, "running");
      await finish(owner, active);
      assert.equal((await session(owner, "wait", { job_id: jobId(active) })).status, "completed");
    }],
    ["spawn-enoent", async (f) => {
      const c = f.start("enoent", {}, { CODEX_APP_SERVER_CMD: path.join(f.dir, "missing-executable") });
      expectError(await tool(c, "codex_models", {}), ["TRANSPORT_LOST", "APP_SERVER_START_FAILED"]);
      assert.deepEqual(await c.mcp.rpc("ping"), {});
    }],
    ["broken-stdin", async (f) => {
      const c = f.start("pipe", { faults: { "model/list": ["breakStdin"] } });
      const started = tool(c, "codex_models", {});
      void started.catch(() => {});
      await c.seen("fault", (value) => value === "stdin closed", "stdin closed");
      const second = tool(c, "codex_models", {});
      const responses = await Promise.all([started, second]);
      for (const response of responses) expectError(response, ["TRANSPORT_LOST", "RPC_TIMEOUT"]);
      assert.deepEqual(await c.mcp.rpc("ping"), {});
    }],
    ["exit-during-initialize", async (f) => {
      const c = f.start("exit", { faults: { initialize: "exit" } });
      expectError(await tool(c, "codex_models", {}), ["TRANSPORT_LOST", "APP_SERVER_START_FAILED"]);
      assert.deepEqual(await c.mcp.rpc("ping"), {});
    }],
    ["crash-after-turn-start", async (f) => {
      const c = f.start("crash", { faults: { "turn/start": "crash" } });
      expectError(await tool(c, "codex_turn", turnArgs(f, "MAY_HAVE_STARTED")), ["DISPATCH_UNKNOWN"]);
      assert.deepEqual(await c.mcp.rpc("ping"), {});
      expectError(await tool(c, "codex_turn", turnArgs(f, "SECOND")), ["THREAD_BUSY"]);
    }],
    ["malformed-frames", async (f) => {
      const c = f.start("malformed", { faults: { "model/list": ["malformed"] } });
      const response = await tool(c, "codex_models", {});
      if (response.isError) expectError(response, ["PROTOCOL_ERROR", "TRANSPORT_LOST"]);
      else assert.ok(response.body.models.length);
      assert.deepEqual(await c.mcp.rpc("ping"), {});
    }],
    ["backpressured-write", async (f) => {
      const c = f.start("paused", { faults: { "model/list": ["pauseStdin"] } });
      await turn(c, f, "WARM_THREAD");
      await c.mcp.callTool("codex_models", {});
      await c.seen("fault", (value) => value === "stdin paused", "stdin paused");
      const request = tool(c, "codex_turn", turnArgs(f, "large".repeat(100_000)));
      const response = await request;
      expectError(response, ["DISPATCH_UNKNOWN", "RPC_TIMEOUT", "TRANSPORT_LOST"]);
      assert.deepEqual(await c.mcp.rpc("ping"), {});
    }],
    ["retired-generation-frame", async (f) => {
      await f.withAppClient("retired", { faults: { "turn/start": "hold", "model/list": "exit" } }, async (client, c) => {
        const start = (prompt) => client.runTurn({ conversationId: identity, role: "dev", cwd: f.workspace, prompt, timeoutSec: 1 });
        const wait = (job) => client.waitOrInterrupt({ conversationId: identity, jobId: jobId(job), action: "wait", timeoutSec: 1 });
        const before = await start("TERMINAL_BEFORE_EXIT");
        const old = client.transport;
        await finish(c, before);
        assert.equal((await wait(before)).status, "completed");
        await assert.rejects(client.listModels(true), { code: "TRANSPORT_LOST" });
        await until(() => old.child.exitCode !== null || old.child.signalCode !== null, "old App Server exited");
        const after = await start("CURRENT");
        assert.notEqual(after.turnId, before.turnId);
        assert.ok(client.transport.generation > old.generation);
        assert.equal(after.status, "running");
        // Deliver an already-decoded late frame through the original transport callback.
        // It carries the new turn's IDs so only the retired generation distinguishes it.
        old.onMessage(completedFrame(after, "failed"));
        assert.equal((await wait(after)).status, "running", "A retired generation settled the current turn");
        assert.equal(f.state().jobs.entries[jobId(after)].phase, "running");
        await finish(c, after);
        assert.equal((await wait(after)).status, "completed");
        assert.equal((await client.result(identity, jobId(after))).status, "completed");
      });
    }],
  ],
  F12: [
    ...["wait", "result", "interrupt"].map((recovery) => ["rejected-interrupt-storage-recovery-via-" + recovery, async (f) => {
      const c = f.start("interrupt-storage", { faults: { "turn/interrupt": ["barrier", "reject"] } },
        { CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "1800" });
      const active = await turn(c, f, "TRIGGER_USER_INPUT");
      const scope = { conversation_id: identity, job_id: jobId(active) };
      const interrupt = tool(c, "codex_session", { ...scope, action: "interrupt", timeout_sec: 1 });
      void interrupt.catch(() => {});
      await c.barrier("turn/interrupt#1");
      const outage = path.join(f.data, "config.json");
      mkdirSync(outage);
      try {
        await c.release("turn/interrupt#1", "reject");
        const failed = await interrupt;
        expectError(failed, ["STORAGE_UNAVAILABLE"]);
        assert.equal(failed.body.requires_reconcile, false);
        assert.equal(f.state().jobs.entries[jobId(active)].phase, "cancelling");
        assert.equal(f.state().conversations[identity].pendingInteractions.length, 0);
      } finally {
        rmSync(outage, { recursive: true });
      }
      if (recovery === "result") {
        expectError(await tool(c, "codex_result", scope), ["RESULT_NOT_READY"]);
        const recovered = f.state();
        assert.equal(recovered.jobs.entries[jobId(active)].phase, "running");
        assert.deepEqual(recovered.conversations[identity].pendingInteractions.map((item) => item.interactionId),
          [active.interaction.interactionId]);
      }
      if (recovery === "interrupt") {
        expectError(await tool(c, "codex_session", { ...scope, action: "interrupt", timeout_sec: 1 }), ["PROTOCOL_ERROR"]);
      }
      const pending = await session(c, "wait", { job_id: jobId(active) });
      assert.equal(pending.status, "awaiting_interaction");
      assert.equal(pending.interaction.interactionId, active.interaction.interactionId);
      assert.equal(f.state().jobs.entries[jobId(active)].phase, "running");
      const answer = await c.mcp.callTool("codex_reply", {
        conversation_id: identity, interaction_id: pending.interaction.interactionId,
        response: { answers: { plan_choice: "方案 A" } }, timeout_sec: 1,
      });
      assert.equal(answer.finalMessage, "USER_SELECTED:方案 A");
      assert.equal(c.method("turn/interrupt").length, recovery === "interrupt" ? 2 : 1);
    }]),
    ["reject-interrupt-restores-pending-question", async (f) => {
      const c = f.start("rejected-interrupt", { faults: { "turn/interrupt": ["reject"] } });
      const active = await turn(c, f, "TRIGGER_USER_INPUT");
      const response = await tool(c, "codex_session", {
        conversation_id: identity, job_id: jobId(active), action: "interrupt", timeout_sec: 1,
      });
      expectError(response, ["PROTOCOL_ERROR"]);
      assert.equal(response.body.requires_reconcile, false);
      assert.equal(f.state().jobs.entries[jobId(active)].phase, "running");
      const hook = await f.hook("pre-invocation", { conversationId: identity, invocationNum: 0 });
      assert.ok(hook.rawStdout.includes(active.interaction.interactionId));
      const pending = await session(c, "wait", { job_id: jobId(active) });
      assert.equal(pending.interaction.interactionId, active.interaction.interactionId);
      const answer = await c.mcp.callTool("codex_reply", {
        conversation_id: identity, interaction_id: pending.interaction.interactionId, response: { answers: { plan_choice: "方案 B" } },
      });
      assert.equal(answer.finalMessage, "USER_SELECTED:方案 B");
      assert.equal(c.method("turn/interrupt").length, 1);
    }],
    ["question-during-rejected-interrupt-remains-answerable", async (f) => {
      const c = f.start("racing-question", { faults: { "turn/start": "hold", "turn/interrupt": "barrier" } },
        { CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS: "1800" });
      const active = await turn(c, f, "QUESTION_DURING_INTERRUPT");
      const interrupt = tool(c, "codex_session", {
        conversation_id: identity, job_id: jobId(active), action: "interrupt", timeout_sec: 1,
      });
      void interrupt.catch(() => {});
      await c.barrier("turn/interrupt#1");
      await c.sendControl({ action: "question", ...activeIds(active), requestId: 484, label: "racing-question" });
      const hook = await f.hook("pre-invocation", { conversationId: identity, invocationNum: 0 });
      assert.ok(!hook.rawStdout.includes("racing-question"));
      assert.equal(wireReplies(c, 484).length, 0);
      await c.release("turn/interrupt#1", "reject");
      expectError(await interrupt, ["PROTOCOL_ERROR"]);
      const waiting = await session(c, "wait", { job_id: jobId(active) });
      assert.equal(waiting.status, "awaiting_interaction");
      const restored = await f.hook("pre-invocation", { conversationId: identity, invocationNum: 0 });
      assert.ok(restored.rawStdout.includes(waiting.interaction.interactionId));
      const response = c.mcp.callTool("codex_reply", {
        conversation_id: identity, interaction_id: waiting.interaction.interactionId,
        response: { answers: { "racing-question": "方案 A" } }, timeout_sec: 1,
      });
      await c.seen("in", (message) => message.id === 484 && !message.method, "answer after interrupt rejection");
      await finish(c, active);
      assert.equal((await response).status, "completed");
      const replies = wireReplies(c, 484);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].message.error, undefined);
      assert.deepEqual(replies[0].message.result, { answers: { "racing-question": { answers: ["方案 A"] } } });
    }],
    ["explicit-role-must-match-job-selector", async (f) => {
      const c = f.start("role-selector", { faults: { "review/start": "hold" } });
      const active = await review(c, f);
      for (const action of ["wait", "interrupt"]) {
        expectError(await tool(c, "codex_session", {
          conversation_id: identity, role: "dev", job_id: jobId(active), action, timeout_sec: 1,
        }), ["INVALID_ARGUMENT"]);
      }
      assert.equal(c.method("turn/interrupt").length, 0);
      await finish(c, active, { text: "REVIEW_DONE" });
      assert.equal((await session(c, "wait", { job_id: jobId(active) })).role, "review");
    }],
    ...["drop", "ackOnly", "race"].map((mode) => ["interrupt-" + mode, async (f) => {
      const c = f.start("interrupt", { faults: { "turn/start": "hold", "turn/interrupt": mode } });
      const a = await turn(c, f, "ACTIVE");
      const response = await tool(c, "codex_session", { conversation_id: identity, action: "interrupt", timeout_sec: 1 });
      if (mode === "race") {
        assert.equal(response.body.status, "completed");
        assert.equal(response.body.turnId, a.turnId);
        return;
      }
      if (response.isError) expectError(response, ["RPC_TIMEOUT", "DISPATCH_UNKNOWN", "INTERRUPT_UNCONFIRMED"]);
      else assert.ok(["running", "cancelling", "unknown"].includes(response.body.status), "Interrupt claimed a terminal status");
      assert.equal(c.method("turn/interrupt").length, 1);
      expectError(await tool(c, "codex_turn", turnArgs(f, "STILL_OWNED")), ["THREAD_BUSY"]);
      await finish(c, a, { status: "interrupted", text: null });
      assert.equal((await session(c, "wait")).status, "interrupted");
    }]),
    ...["normal", "snapshotReview", "wrongReviewThread"].map((mode) => ["review-" + mode, async (f) => {
      const c = f.start("native", { faults: { "review/start": mode } });
      if (mode === "wrongReviewThread") {
        expectError(await tool(c, "codex_review", {
          conversation_id: identity, cwd: f.workspace, target_type: "uncommittedChanges", timeout_sec: 1,
        }), ["PROTOCOL_ERROR", "DISPATCH_UNKNOWN"]);
        return;
      }
      const value = await review(c, f);
      assert.equal(value.status, "completed");
      assert.equal(value.reviewText, "NATIVE_REVIEW_OUTPUT", "Native review text was not captured");
      assert.equal((await resultFor(c, jobId(value))).reviewText, value.reviewText);
    }]),
  ],
};

function activeIds(result) {
  return { threadId: result.threadId, turnId: result.turnId };
}

function crossDispatches(a, b) {
  return a.method("turn/start").length - 1 + b.method("turn/start").length; // Exclude the serial seed.
}

function runCase(id, root) {
  return new Promise((resolve) => {
    const dir = path.join(root, id);
    mkdirSync(dir);
    const processes = path.join(dir, "processes");
    mkdirSync(processes);
    const child = spawn(process.execPath, [script, "--case", id, dir], {
      stdio: ["ignore", "pipe", "pipe"], detached: groupSignals,
    });
    running.add(child);
    let output = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, caseLimit);
    child.on("error", (error) => { output += error.message; });
    child.once("close", (code) => {
      clearTimeout(timer);
      running.delete(child);
      for (const pid of readdirSync(processes)) killGroup(Number(pid));
      if (timedOut) output += "  FAIL external case timeout after " + caseLimit + " ms\n";
      resolve({ id, passed: code === 0 && !timedOut, output });
    });
  });
}

if (process.argv[2] === "--case") {
  const [, , , id, root] = process.argv;
  process.exitCode = (await subcases(root, tests[id])) ? 0 : 1;
} else {
  const filter = process.argv.slice(2);
  const ids = filter.length ? filter : Object.keys(tests);
  for (const id of ids) assert.ok(tests[id], "Unknown fault case " + id);
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-orch-reliability-")));
  try {
    let failures = 0;
    // Several independent workers keep a red baseline quick without flooding the machine.
    for (let offset = 0; offset < ids.length; offset += 3) {
      for (const { id, passed, output } of await Promise.all(ids.slice(offset, offset + 3).map((id) => runCase(id, root)))) {
        console.log(id + " " + (passed ? "PASS" : "FAIL"));
        process.stdout.write(output);
        if (!passed) failures++;
      }
    }
    console.log((ids.length - failures) + "/" + ids.length + " cases passed");
    process.exitCode = failures ? 1 : 0;
  } finally {
    for (const child of running) killGroup(child.pid);
    rmSync(root, { recursive: true, force: true });
  }
}
