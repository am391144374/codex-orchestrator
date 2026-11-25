import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const hookGuardPath = path.join(pluginRoot, "dist", "hook-guard.js");
const mcpServerPath = path.join(pluginRoot, "dist", "mcp-server.js");
const mockAppServerPath = path.join(pluginRoot, "scripts", "mock-app-server.mjs");

const mode = process.argv[2] || "unit";

function runHookRaw(stage, payload, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookGuardPath, stage], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`hook-guard exited ${code}: ${stderr}`));
        return;
      }
      resolve({
        rawStdout: stdout,
        rawStderr: stderr,
        parsed: stdout.trim() ? JSON.parse(stdout) : {},
      });
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

async function runHook(stage, payload, env) {
  const res = await runHookRaw(stage, payload, env);
  return res.parsed;
}

class McpClient {
  constructor(env) {
    this.child = spawn(process.execPath, [mcpServerPath], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.child.stderr.on("data", (d) => {
      const s = d.toString("utf8").trim();
      if (s && process.env.DEBUG_TEST) console.error("[mcp-stderr]", s);
    });
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
  }

  rpc(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async callTool(name, args) {
    const res = await this.rpc("tools/call", { name, arguments: args });
    const text = res.content?.[0]?.text || "{}";
    const parsed = JSON.parse(text);
    if (res.isError) {
      throw new Error(`Tool ${name} error: ${text}`);
    }
    return parsed;
  }

  close() {
    this.child.kill();
  }
}

async function runSuite1Hooks() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "codex-orch-hooks-"));
  const env = { CODEX_ORCHESTRATOR_DATA_DIR: dataDir };
  try {
    // 1. Enabled by default: workspace write should be denied on fresh dataDir
    const resDefaultEnabled = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: ["/Volumes/extend/code/lzfun"],
        toolCall: { name: "write_file", args: { Path: "/Volumes/extend/code/lzfun/foo.ts" } },
      },
      env
    );
    assert.equal(resDefaultEnabled.decision, "deny");

    // 2. Disable conv-1 via MCP server and verify pass-through with empty stdout
    const mcp = new McpClient(env);
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities: {} });
    mcp.notify("notifications/initialized");
    const disabled = await mcp.callTool("codex_session", {
      conversation_id: "conv-1",
      action: "disable",
      cwd: "/Volumes/extend/code/lzfun",
    });
    assert.equal(disabled.enabled, false);

    const resDisabled = await runHookRaw(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: ["/Volumes/extend/code/lzfun"],
        toolCall: { name: "write_file", args: { Path: "/Volumes/extend/code/lzfun/foo.ts" } },
      },
      env
    );
    assert.equal(resDisabled.rawStdout, "");
    assert.equal(resDisabled.rawStderr, "");
    assert.deepEqual(resDisabled.parsed, {});

    // Re-enable conv-1 via MCP server
    const enabled = await mcp.callTool("codex_session", {
      conversation_id: "conv-1",
      action: "enable",
      cwd: "/Volumes/extend/code/lzfun",
    });
    assert.equal(enabled.enabled, true);
    mcp.close();

    // 3. Enabled: workspace write_file & edit_file denied
    for (const toolName of ["write_file", "edit_file"]) {
      const denied = await runHook(
        "pre-tool-use",
        {
          conversationId: "conv-1",
          workspacePaths: ["/Volumes/extend/code/lzfun"],
          toolCall: { name: toolName, args: { Path: "/Volumes/extend/code/lzfun/src/a.ts" } },
        },
        env
      );
      assert.equal(denied.decision, "deny", `${toolName} should be denied`);
    }

    // 4. Enabled: read_file NOT denied (per 2A)
    const readAllowed = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: ["/Volumes/extend/code/lzfun"],
        toolCall: { name: "read_file", args: { Path: "/Volumes/extend/code/lzfun/src/a.ts" } },
      },
      env
    );
    assert.deepEqual(readAllowed, {});

    // 5. Enabled: artifactDirectoryPath write allowed
    const artifactAllowed = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: ["/Volumes/extend/code/lzfun"],
        artifactDirectoryPath: "/tmp/artifacts-1",
        toolCall: { name: "write_file", args: { Path: "/tmp/artifacts-1/plan.md" } },
      },
      env
    );
    assert.deepEqual(artifactAllowed, {});

    // 6. conversationId overwrite on direct codex_turn and call_mcp_tool
    const owDirect = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        toolCall: { name: "codex_turn", args: { prompt: "hi", conversation_id: "wrong" } },
      },
      env
    );
    assert.equal(owDirect.decision, "allow");
    assert.equal(owDirect.overwrite.conversation_id, "conv-1");

    const owMcp = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "codex-orchestrator",
            ToolName: "codex_turn",
            Arguments: { prompt: "hi" },
          },
        },
      },
      env
    );
    assert.equal(owMcp.decision, "allow");
    assert.equal(owMcp.overwrite.Arguments.conversation_id, "conv-1");

    // 7. SessionStart injects message when enabled
    const ss = await runHook(
      "session-start",
      { conversationId: "conv-1", workspacePaths: ["/Volumes/extend/code/lzfun"] },
      env
    );
    assert.ok(Array.isArray(ss.injectSteps) && ss.injectSteps.length === 1);

    console.log("SUITE 1 (Hooks): PASS");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function runSuite2MockInteractions() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "codex-orch-mock-"));
  const env = {
    CODEX_ORCHESTRATOR_DATA_DIR: dataDir,
    CODEX_APP_SERVER_CMD: process.execPath,
    CODEX_APP_SERVER_ARGS: JSON.stringify([mockAppServerPath]),
  };
  const mcp = new McpClient(env);
  try {
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities: {} });
    mcp.notify("notifications/initialized");

    // 1. Trigger safe command (auto-approved) -> high-risk command (paused)
    const turn1 = await mcp.callTool("codex_turn", {
      conversation_id: "conv-mock",
      role: "dev",
      prompt: "TRIGGER_APPROVAL_FLOW",
      cwd: "/Volumes/extend/code/lzfun",
    });
    assert.equal(turn1.status, "awaiting_interaction");
    assert.equal(turn1.interaction.kind, "command_approval");
    assert.equal(turn1.autoApprovedCount, 1);

    // PreInvocation hook at invocationNum=0 should remind about pending interaction, and skip at invocationNum=1
    const pre0 = await runHook("pre-invocation", { conversationId: "conv-mock", invocationNum: 0 }, env);
    assert.ok(pre0.injectSteps?.[0]?.systemMessage?.systemMessage.includes(turn1.interaction.interactionId));
    const pre1 = await runHook("pre-invocation", { conversationId: "conv-mock", invocationNum: 1 }, env);
    assert.deepEqual(pre1, {});

    // Reply decline to high-risk command and resume in place
    const resumed1 = await mcp.callTool("codex_reply", {
      conversation_id: "conv-mock",
      interaction_id: turn1.interaction.interactionId,
      response: "decline",
    });
    assert.equal(resumed1.status, "completed");
    assert.equal(resumed1.finalMessage, "HIGH_RISK_DECISION:decline");

    // 2. Trigger Plan A vs Plan B user_input pause -> reply with friendly answer map
    const turn2 = await mcp.callTool("codex_turn", {
      conversation_id: "conv-mock",
      role: "dev",
      prompt: "TRIGGER_USER_INPUT",
    });
    assert.equal(turn2.status, "awaiting_interaction");
    assert.equal(turn2.interaction.kind, "user_input");
    assert.equal(turn2.interaction.payload.questions[0].options.length, 2);

    const resumed2 = await mcp.callTool("codex_reply", {
      conversation_id: "conv-mock",
      interaction_id: turn2.interaction.interactionId,
      response: { answers: { plan_choice: "方案 B" } },
    });
    assert.equal(resumed2.status, "completed");
    assert.equal(resumed2.finalMessage, "USER_SELECTED:方案 B");
    assert.equal(resumed2.usage.cacheHitRatePct, 80);

    // 3. Verify timeout clamping (300 -> 90, default 60) + between-slice completion recovery
    const { clampTurnTimeoutSec, DEFAULT_CONFIG } = await import(
      path.join(pluginRoot, "dist", "config.js")
    );
    assert.equal(DEFAULT_CONFIG.defaultTurnTimeoutSec, 60);
    assert.equal(clampTurnTimeoutSec(300, 60), 90);
    assert.equal(clampTurnTimeoutSec(undefined, 60), 60);

    const slowSlice = await mcp.callTool("codex_turn", {
      conversation_id: "conv-mock",
      role: "dev",
      prompt: "TRIGGER_SLOW_TURN",
      timeout_sec: 1,
    });
    assert.equal(slowSlice.status, "running");
    assert.equal(slowSlice.effectiveTimeoutSec, 1);

    // Wait until mock turn finishes BETWEEN slices (no active wait attached)
    await new Promise((r) => setTimeout(r, 1000));

    const waited = await mcp.callTool("codex_session", {
      conversation_id: "conv-mock",
      action: "wait",
      role: "dev",
      timeout_sec: 300,
    });
    assert.equal(waited.status, "completed");
    assert.equal(waited.finalMessage, "SLOW_TURN_DONE");
    assert.equal(waited.effectiveTimeoutSec, 90);

    const statusAfterSlow = await mcp.callTool("codex_session", {
      conversation_id: "conv-mock",
      action: "status",
    });
    assert.equal(statusAfterSlow.roles.dev.turnCount, 3);

    // 4. Verify codex_session(action="attach") binds an existing persisted thread via thread/resume
    const attached = await mcp.callTool("codex_session", {
      conversation_id: "conv-attach-test",
      action: "attach",
      role: "dev",
      thread_id: "thr_persisted_999",
    });
    assert.equal(attached.attached.threadId, "thr_persisted_999");
    assert.equal(attached.attached.model, "gpt-6.2-sol");
    assert.equal(attached.attached.reasoningEffort, "xhigh");
    assert.equal(attached.attached.cwd, "/Volumes/extend/code/lzfun/remdev");

    // 5. Verify dead-PID pendingInteractions are ignored by PreInvocation and pruned on cleanup
    const { cleanupDeadPendingInteractions, loadState, saveState } = await import(
      path.join(pluginRoot, "dist", "config.js")
    );
    const prevEnvDir = process.env.CODEX_ORCHESTRATOR_DATA_DIR;
    process.env.CODEX_ORCHESTRATOR_DATA_DIR = dataDir;
    try {
      const st = loadState();
      st.conversations["conv-pid-test"] = {
        conversationId: "conv-pid-test",
        roles: {},
        pendingInteractions: [
          {
            interactionId: "int_dead_1",
            threadId: "thr_1",
            turnId: "turn_1",
            role: "dev",
            kind: "command_approval",
            summary: "Dead process approval",
            payload: {},
            ownerPid: 99999999,
            createdAt: new Date().toISOString(),
          },
          {
            interactionId: "int_alive_1",
            threadId: "thr_2",
            turnId: "turn_2",
            role: "dev",
            kind: "user_input",
            summary: "Alive process question",
            payload: {},
            ownerPid: process.pid,
            createdAt: new Date().toISOString(),
          },
        ],
        updatedAt: new Date().toISOString(),
      };
      saveState(st);

      const preHook = await runHook("pre-invocation", { conversationId: "conv-pid-test", invocationNum: 0 }, env);
      const msg = preHook.injectSteps?.[0]?.systemMessage?.systemMessage || "";
      assert.ok(msg.includes("int_alive_1"), "Live-PID pending interaction must be injected");
      assert.ok(!msg.includes("int_dead_1"), "Dead-PID pending interaction must be filtered out");

      const removed = cleanupDeadPendingInteractions();
      assert.equal(removed, 1);
      const afterClean = loadState().conversations["conv-pid-test"].pendingInteractions;
      assert.equal(afterClean.length, 1);
      assert.equal(afterClean[0].interactionId, "int_alive_1");
    } finally {
      if (prevEnvDir === undefined) delete process.env.CODEX_ORCHESTRATOR_DATA_DIR;
      else process.env.CODEX_ORCHESTRATOR_DATA_DIR = prevEnvDir;
    }

    console.log("SUITE 2 (Mock Approvals, Plan Choice, Sliced Wait, Attach & PID Cleanup): PASS");
  } finally {
    mcp.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function runSuite3LiveE2E() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "codex-orch-live-"));
  const env = {
    CODEX_ORCHESTRATOR_DATA_DIR: dataDir,
    CODEX_BIN: "/usr/local/bin/codex",
  };
  const mcp = new McpClient(env);
  try {
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "live-e2e", version: "1" }, capabilities: {} });
    mcp.notify("notifications/initialized");

    const toolsRes = await mcp.rpc("tools/list", {});
    assert.equal(toolsRes.tools.length, 6);

    const modelsRes = await mcp.callTool("codex_models", {});
    const ids = modelsRes.models.map((m) => m.model);
    assert.ok(ids.includes("gpt-6.2-sol"), "Expected gpt-6.2-sol in model/list");
    assert.ok(ids.includes("gpt-6.2-astra"), "Expected gpt-6.2-astra in model/list");

    // Case-insensitive normalization check: gpt-6.2-Astra -> gpt-6.2-astra
    const cfgRes = await mcp.callTool("codex_config", {
      action: "set_role",
      role: "review",
      model: "gpt-6.2-Astra",
      reasoning_effort: "high",
      sandbox: "read-only",
      approval_policy: "never",
    });
    assert.equal(cfgRes.roleConfig.model, "gpt-6.2-astra");

    // Dev role Turn 1
    const dev1 = await mcp.callTool("codex_turn", {
      conversation_id: "conv-live",
      role: "dev",
      cwd: "/Volumes/extend/code/lzfun",
      prompt: "Do not run any tools or modify any files. Remember secret tag: ALPHA-909 and reply exactly: DEV_1_OK",
    });
    assert.equal(dev1.status, "completed");
    assert.equal(dev1.model, "gpt-6.2-sol");
    assert.ok(dev1.threadId);

    // Dev role Turn 2 (must reuse threadId, recall ALPHA-909, and hit prompt cache)
    const dev2 = await mcp.callTool("codex_turn", {
      conversation_id: "conv-live",
      role: "dev",
      prompt: "Do not run any tools. Repeat the secret tag from my previous message concisely.",
    });
    assert.equal(dev2.status, "completed");
    assert.equal(dev2.threadId, dev1.threadId);
    assert.ok(dev2.finalMessage.includes("ALPHA-909"), `Expected ALPHA-909, got: ${dev2.finalMessage}`);
    assert.ok(dev2.usage && dev2.usage.cachedInputTokens > 0, `Expected cachedInputTokens > 0, got: ${JSON.stringify(dev2.usage)}`);

    // Review role Turn 1 (must use gpt-6.2-astra and separate threadId)
    const rev1 = await mcp.callTool("codex_turn", {
      conversation_id: "conv-live",
      role: "review",
      cwd: "/Volumes/extend/code/lzfun",
      prompt: "Do not run any tools or modify any files. Reply exactly: REVIEW_READY",
    });
    assert.equal(rev1.status, "completed");
    assert.equal(rev1.model, "gpt-6.2-astra");
    assert.notEqual(rev1.threadId, dev1.threadId);

    const status = await mcp.callTool("codex_session", {
      conversation_id: "conv-live",
      action: "status",
    });
    assert.ok(status.roles.dev.threadId === dev1.threadId);
    assert.ok(status.roles.review.threadId === rev1.threadId);

    console.log(
      `SUITE 3 (Live Codex E2E): PASS | dev_turn2_cache_hit=${dev2.usage.cacheHitRatePct}% (${dev2.usage.cachedInputTokens}/${dev2.usage.inputTokens}) | dev_thread=${dev1.threadId} | review_thread=${rev1.threadId}`
    );
  } finally {
    mcp.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

if (mode === "unit") {
  await runSuite1Hooks();
  await runSuite2MockInteractions();
} else if (mode === "live") {
  await runSuite3LiveE2E();
} else {
  await runSuite1Hooks();
  await runSuite2MockInteractions();
  await runSuite3LiveE2E();
}
