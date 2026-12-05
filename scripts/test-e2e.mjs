import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { clampTurnTimeoutSec, DEFAULT_CONFIG, pruneDeadPendingInteractions } from "../dist/config.js";
import { samePath } from "../dist/filesystem-path.js";
import { JobStore } from "../dist/job-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const hookGuardPath = path.join(pluginRoot, "dist", "hook-guard.js");
const mcpServerPath = path.join(pluginRoot, "dist", "mcp-server.js");
const mockAppServerPath = path.join(pluginRoot, "scripts", "mock-app-server.mjs");

export function runHookRaw(stage, payload, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookGuardPath, stage], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.stdin.on("error", reject);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`hook-guard exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolve({ rawStdout: stdout, rawStderr: stderr, parsed: stdout.trim() ? JSON.parse(stdout) : {} });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

export function sameFileIdentity(a, b) {
  try {
    const first = statSync(a, { bigint: true });
    const second = statSync(b, { bigint: true });
    return first.dev === second.dev && first.ino === second.ino;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function linkDirectory(target, alias) {
  symlinkSync(path.resolve(target), alias, process.platform === "win32" ? "junction" : "dir");
}

function createFileSymlinkFixtures(artifactRoot) {
  const links = [["dangling", "../workspace/not-yet-created.ts"], ["chain", "dangling"], ["loop", "loop"]];
  // The first link also probes file-symlink capability on this volume.
  try {
    symlinkSync(links[0][1], path.join(artifactRoot, links[0][0]), "file");
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    console.log("  SKIP Hook file symlinks (dangling, chain, loop) — Windows file-symlink privilege unavailable (EPERM)");
    return [];
  }
  for (const [name, target] of links.slice(1)) symlinkSync(target, path.join(artifactRoot, name), "file");
  return links.map(([name]) => name);
}

async function runHook(stage, payload, env) {
  const res = await runHookRaw(stage, payload, env);
  return res.parsed;
}

class McpTimeoutError extends Error {}

export class McpClient {
  constructor(env, { cwd, detached = false, timeoutMs = 0, inheritEnv = true, diagnostics = true } = {}) {
    this.child = spawn(process.execPath, [mcpServerPath], {
      env: inheritEnv ? { ...process.env, ...env } : env,
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
      detached,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.timeoutMs = timeoutMs;
    this.stderr = "";
    this.closed = new Promise((resolve) => this.child.once("close", resolve));
    const rejectPending = (error) => {
      this.failure = error;
      for (const call of this.pending.values()) {
        clearTimeout(call.timer);
        call.reject(error);
      }
      this.pending.clear();
    };
    this.child.on("error", rejectPending);
    this.child.stdin.on("error", rejectPending);
    this.child.on("exit", (code, signal) => {
      const detail = this.stderr.trim().split("\n").find((line) => /Error|exited/.test(line));
      rejectPending(new Error(`MCP exited (${signal || code})${detail ? `: ${detail.trim()}` : ""}`));
    });
    this.child.stderr.on("data", (d) => {
      if (!diagnostics) return;
      const s = d.toString("utf8").trim();
      this.stderr = (this.stderr + d.toString("utf8")).slice(-8192);
      if (s && process.env.DEBUG_TEST) console.error("[mcp-stderr]", s);
    });
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (error) {
        rejectPending(error);
        return;
      }
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
  }

  rpc(method, params = {}) {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = this.timeoutMs && setTimeout(() => {
        this.pending.delete(id);
        reject(new McpTimeoutError(`No MCP response for ${params.name || method} within ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async toolResponse(name, args) {
    const res = await this.rpc("tools/call", { name, arguments: args });
    const text = res.content?.[0]?.text || "{}";
    return { isError: res.isError, body: JSON.parse(text) };
  }

  async callTool(name, args) {
    const { isError, body } = await this.toolResponse(name, args);
    if (isError) {
      throw new Error(`Tool ${name} error: ${JSON.stringify(body)}`);
    }
    return body;
  }

  async close() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 3000);
    try { await this.closed; } finally { clearTimeout(timer); }
  }
}

async function runSuite1Hooks() {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "codex-orch-hooks-"));
  const dataDir = path.join(fixture, "data");
  const workspace = path.join(fixture, "workspace");
  mkdirSync(workspace);
  const env = { CODEX_ORCHESTRATOR_DATA_DIR: dataDir, PLUGIN_DATA: dataDir };
  let mcp;
  try {
    // 1. Enabled by default: workspace write should be denied on fresh dataDir
    const resDefaultEnabled = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: [workspace],
        toolCall: { name: "write_file", args: { Path: path.join(workspace, "foo.ts") } },
      },
      env
    );
    assert.equal(resDefaultEnabled.decision, "deny");

    // 2. Disable conv-1 via MCP server and verify pass-through with empty stdout
    mcp = new McpClient(env);
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities: {} });
    mcp.notify("notifications/initialized");
    const disabled = await mcp.callTool("codex_session", {
      conversation_id: "conv-1",
      action: "disable",
      cwd: workspace,
    });
    assert.equal(disabled.enabled, false);

    const resDisabled = await runHookRaw(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: [workspace],
        toolCall: { name: "write_file", args: { Path: path.join(workspace, "foo.ts") } },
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
      cwd: workspace,
    });
    assert.equal(enabled.enabled, true);
    await mcp.close();
    mcp = undefined;

    // 3. Enabled: workspace write_file & edit_file denied for code, allowed for Markdown docs (and symlink .md -> .ts denied)
    for (const toolName of ["write_file", "edit_file"]) {
      const denied = await runHook(
        "pre-tool-use",
        {
          conversationId: "conv-1",
          workspacePaths: [workspace],
          toolCall: { name: toolName, args: { Path: path.join(workspace, "src", "a.ts") } },
        },
        env
      );
      assert.equal(denied.decision, "deny", `${toolName} should be denied`);
      const mdAllowed = await runHookRaw(
        "pre-tool-use",
        {
          conversationId: "conv-1",
          workspacePaths: [workspace],
          toolCall: { name: toolName, args: { Path: path.join(workspace, toolName === "write_file" ? "README.md" : "docs/design.mdx") } },
        },
        env
      );
      assert.equal(mdAllowed.rawStdout, "", `${toolName} on Markdown doc should be allowed`);
    }
    mkdirSync(path.join(workspace, "docs"), { recursive: true });
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    writeFileSync(path.join(workspace, "src", "a.ts"), "export {};\n");
    try {
      symlinkSync("../src/a.ts", path.join(workspace, "docs", "sneaky.md"), "file");
      const symlinkDenied = await runHook(
        "pre-tool-use",
        {
          conversationId: "conv-1",
          workspacePaths: [workspace],
          toolCall: { name: "write_file", args: { Path: path.join(workspace, "docs", "sneaky.md") } },
        },
        env
      );
      assert.equal(symlinkDenied.decision, "deny", "Symlink from .md to .ts must stay denied");
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      console.log("  SKIP Hook markdown-to-code symlink guard (EPERM)");
    }
    const upperWorkspace = path.join(fixture, "WORKSPACE");
    if (sameFileIdentity(workspace, upperWorkspace)) {
      mkdirSync(path.join(workspace, "src"), { recursive: true });
      const denied = await runHook("pre-tool-use", {
        conversationId: "conv-1", workspacePaths: [workspace],
        toolCall: { name: "write_file", args: { Path: path.join(upperWorkspace, "SRC", "new.ts") } },
      }, env);
      assert.equal(denied.decision, "deny");
      const allowed = await runHookRaw("pre-tool-use", {
        conversationId: "conv-1", workspacePaths: [workspace], artifactDirectoryPath: path.join(workspace, "OUTPUT"),
        toolCall: { name: "write_file", args: { Path: path.join(upperWorkspace, "output", "new.md") } },
      }, env);
      assert.equal(allowed.rawStdout, "");
      console.log("  PASS Hook case-insensitive workspace and missing artifact paths");
    } else {
      console.log("  SKIP Hook case-insensitive workspace (test volume is case-sensitive)");
    }

    // 4. Enabled: read_file NOT denied (per 2A)
    const readAllowed = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: [workspace],
        toolCall: { name: "read_file", args: { Path: path.join(workspace, "src", "a.ts") } },
      },
      env
    );
    assert.deepEqual(readAllowed, {});

    // 5. Enabled: artifactDirectoryPath write allowed
    const artifactAllowed = await runHook(
      "pre-tool-use",
      {
        conversationId: "conv-1",
        workspacePaths: [workspace],
        artifactDirectoryPath: "/tmp/artifacts-1",
        toolCall: { name: "write_file", args: { Path: "/tmp/artifacts-1/plan.md" } },
      },
      env
    );
    assert.deepEqual(artifactAllowed, {});
    const artifactRoot = path.join(fixture, "artifacts");
    mkdirSync(artifactRoot);
    linkDirectory(workspace, path.join(artifactRoot, "workspace-link"));
    const escapedArtifact = await runHook("pre-tool-use", {
      conversationId: "conv-1", workspacePaths: [workspace], artifactDirectoryPath: artifactRoot,
      toolCall: { name: "write_file", args: { Path: path.join(artifactRoot, "workspace-link", "new", "source.ts") } },
    }, env);
    assert.equal(escapedArtifact.decision, "deny");
    for (const name of createFileSymlinkFixtures(artifactRoot)) {
      const denied = await runHook("pre-tool-use", {
        conversationId: "conv-1", workspacePaths: [workspace], artifactDirectoryPath: artifactRoot,
        toolCall: { name: "write_file", args: { Path: path.join(artifactRoot, name) } },
      }, env);
      assert.equal(denied.decision, "deny", "Artifact write through " + name);
    }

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
    for (const [serverName, own] of [
      ["codex-orchestrator_codex-orchestrator", true], ["unrelated-server", false], [["codex-orchestrator"], false], [undefined, false],
    ]) {
      const wrapped = await runHookRaw("pre-tool-use", {
        conversationId: "conv-1",
        toolCall: { name: "call_mcp_tool", args: { ServerName: serverName, ToolName: "codex_turn", Arguments: { prompt: "hi" } } },
      }, env);
      if (own) assert.equal(wrapped.parsed.overwrite.Arguments.conversation_id, "conv-1");
      else {
        assert.deepEqual(wrapped.parsed, {});
        assert.equal(wrapped.rawStdout, "");
      }
    }
    const unrelatedTool = await runHookRaw("pre-tool-use", {
      conversationId: "conv-1",
      toolCall: { name: "call_mcp_tool", args: { ServerName: "codex-orchestrator", ToolName: ["codex_turn"] } },
    }, env);
    assert.equal(unrelatedTool.rawStdout, "");
    for (const conversationId of [undefined, "default"]) {
      const args = { conversation_id: "foreign-conversation", job_id: "fixture" };
      for (const toolCall of [
        { name: "codex_result", args },
        { name: "call_mcp_tool", args: { ServerName: "codex-orchestrator", ToolName: "codex_result", Arguments: args } },
      ]) {
        const denied = await runHook("pre-tool-use", { conversationId, toolCall }, env);
        assert.equal(denied.decision, "deny");
      }
    }
    assert.equal((await runHookRaw("pre-tool-use", {
      conversationId: "conv-1",
      toolCall: { name: "codex_result", args: { conversation_id: "conv-1", job_id: "fixture" } },
    }, env)).rawStdout, "");

    for (const name of ["codex_steer", "codex_result"]) {
      const base = { conversationId: "conv-1" };
      const direct = await runHook("pre-tool-use", { ...base, toolCall: { name, args: {} } }, env);
      assert.equal(direct.overwrite.conversation_id, "conv-1");
      const wrapped = await runHook("pre-tool-use", {
        ...base,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "codex-orchestrator", ToolName: name, Arguments: { job_id: "fixture" } },
        },
      }, env);
      assert.deepEqual(wrapped.overwrite.Arguments, { job_id: "fixture", conversation_id: "conv-1" });
    }

    // 7. SessionStart injects message when enabled
    const ss = await runHook(
      "session-start",
      { conversationId: "conv-1", workspacePaths: [workspace] },
      env
    );
    assert.ok(Array.isArray(ss.injectSteps) && ss.injectSteps.length === 1);

    console.log("SUITE 1 (Hooks): PASS");
  } finally {
    await mcp?.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}

async function runSuite2MockInteractions() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "codex-orch-mock-"));
  const workspace = path.join(dataDir, "workspace");
  const attachWorkspace = path.join(dataDir, "attached");
  mkdirSync(workspace);
  mkdirSync(attachWorkspace);
  const env = {
    CODEX_ORCHESTRATOR_DATA_DIR: dataDir,
    PLUGIN_DATA: dataDir,
    CODEX_APP_SERVER_CMD: process.execPath,
    CODEX_APP_SERVER_ARGS: JSON.stringify([mockAppServerPath]),
    CODEX_ORCH_MOCK_OPTIONS: JSON.stringify({ cwd: workspace, threads: { thr_persisted_999: { cwd: attachWorkspace } } }),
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
      cwd: workspace,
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
    assert.ok(samePath(attached.attached.cwd, attachWorkspace));

    // 5. Verify dead-PID pendingInteractions are ignored by PreInvocation and pruned on cleanup
    const prevEnvDir = process.env.CODEX_ORCHESTRATOR_DATA_DIR;
    process.env.CODEX_ORCHESTRATOR_DATA_DIR = dataDir;
    try {
      const store = new JobStore();
      await store.mutate((st) => {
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
      });

      const preHook = await runHook("pre-invocation", { conversationId: "conv-pid-test", invocationNum: 0 }, env);
      const msg = preHook.injectSteps?.[0]?.systemMessage?.systemMessage || "";
      assert.ok(!msg.includes("int_alive_1"), "A legacy projection without a matching job is not answerable");
      assert.ok(!msg.includes("int_dead_1"), "Dead-PID pending interaction must be filtered out");

      const removed = await store.mutate(pruneDeadPendingInteractions, (count) => count > 0);
      assert.equal(removed, 1);
      const afterClean = store.read().conversations["conv-pid-test"].pendingInteractions;
      assert.equal(afterClean.length, 1);
      assert.equal(afterClean[0].interactionId, "int_alive_1");
    } finally {
      if (prevEnvDir === undefined) delete process.env.CODEX_ORCHESTRATOR_DATA_DIR;
      else process.env.CODEX_ORCHESTRATOR_DATA_DIR = prevEnvDir;
    }

    console.log("SUITE 2 (Mock Approvals, Plan Choice, Sliced Wait, Attach & PID Cleanup): PASS");
  } finally {
    await mcp.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

class LiveSmokeError extends Error {}

function liveCheck(condition, message) {
  if (!condition) throw new LiveSmokeError(message);
}

function diagnosticKind(value) {
  const detail = typeof value === "string" ? value : JSON.stringify(value ?? "");
  const status = detail.match(/\b(401|403|404|429|5[0-9][0-9])\b/)?.[1];
  if (status) return "HTTP_" + status;
  if (/not logged in|authentication|expired token|missing .*api key/i.test(detail)) return "AUTHENTICATION";
  if (/model.*(?:not found|not supported|unavailable)|unknown model/i.test(detail)) return "MODEL_UNAVAILABLE";
  if (/thread settings differ/i.test(detail)) return "ROLE_SETTINGS_MISMATCH";
  if (/different working directory|workspace.*mismatch/i.test(detail)) return "WORKSPACE_MISMATCH";
  if (/different thread id|unexpected turn id/i.test(detail)) return "ID_MISMATCH";
  if (/connection|timed out|deadline exceeded/i.test(detail)) return "CONNECTION_OR_DEADLINE";
  return "unclassified";
}

function sanitizedRoleMismatch(value) {
  const detail = typeof value === "string" ? value : "";
  if (!/thread settings differ from the role binding/i.test(detail)) return "";
  const valuePattern = "(?:missing|other|configured|readOnly|workspaceWrite|dangerFullAccess|externalSandbox|read-only|workspace-write|danger-full-access|untrusted|on-request|never|none|minimal|low|medium|high|xhigh|max|ultra)";
  const pattern = new RegExp(`\\b(model|sandbox|approvalPolicy|reasoningEffort) expected=(${valuePattern}) actual=(${valuePattern})`, "g");
  const fields = [...detail.matchAll(pattern)].slice(0, 4).map((match) =>
    `${match[1]} expected=${match[2]} actual=${match[3]}`);
  return fields.length ? fields.join(", ") : "sanitized detail unavailable";
}

function liveErrorDetail(value) {
  const mismatch = sanitizedRoleMismatch(value);
  return mismatch ? `ROLE_SETTINGS_MISMATCH ${mismatch}` : diagnosticKind(value);
}

const tracedMethods = new Set(["initialize", "initialized", "model/list", "thread/start", "thread/read",
  "thread/resume", "thread/fork", "turn/start", "turn/steer", "turn/interrupt", "review/start", "turn/completed", "exitedReviewMode"]);
const traceStatuses = ["inProgress", "interrupted", "completed", "failed", "idle", "notLoaded", "active", "systemError"];
const terminalStatuses = ["completed", "interrupted", "failed"];

function traceLiveAppServer(codexBin, traceFile, stopFile, processFile) {
  const lifecycle = (event, cliPid) => appendFileSync(processFile, JSON.stringify({ event, proxyPid: process.pid, cliPid }) + "\n");
  lifecycle("registered");
  process.once("exit", () => lifecycle("closed"));
  if (existsSync(stopFile)) return;

  const child = spawn(codexBin, ["app-server", "--listen", "stdio://"], { stdio: ["pipe", "pipe", "ignore"] });
  if (child.pid) lifecycle("cli_spawned", child.pid);
  child.once("exit", () => lifecycle("cli_closed", child.pid));
  const rpc = new Map();
  const trace = (record) => appendFileSync(traceFile, JSON.stringify({ atMs: Date.now(), ...record }) + "\n");
  const parse = (line, observe) => {
    try { observe(JSON.parse(line)); } catch { /* The runtime handles malformed frames. */ }
  };

  readline.createInterface({ input: process.stdin }).on("line", (line) => parse(line, (msg) => {
    if (!tracedMethods.has(msg?.method)) return;
    if (msg.id !== undefined) rpc.set(msg.id, msg.method);
    trace({ direction: "request", method: msg.method,
      threadId: msg.params?.threadId,
      ...(msg.method === "thread/read" && { includeTurns: msg.params?.includeTurns }),
      ...(msg.method === "turn/steer" && { expectedTurnId: msg.params?.expectedTurnId }),
    });
  }));
  readline.createInterface({ input: child.stdout }).on("line", (line) => parse(line, (msg) => {
    if (!msg) return;
    const method = rpc.get(msg.id);
    if (method && !msg.method) {
      rpc.delete(msg.id);
      const result = msg.result;
      trace({
        direction: "response", method,
        ...(msg.error && { rpcCode: Number.isInteger(msg.error.code) ? msg.error.code : undefined,
          diagnostic: diagnosticKind(msg.error.message) }),
        ...(method === "initialize" && result && {
          homeMatches: sameLivePath(result.codexHome, process.env.CODEX_HOME),
          userAgentPresent: typeof result.userAgent === "string" && result.userAgent.length > 0,
          platform: ["macos", "linux", "windows"].includes(result.platformOs) ? result.platformOs : "unknown",
        }),
        ...((method === "thread/start" || method === "thread/resume" || method === "thread/read" || method === "thread/fork") && result && {
          threadId: result.thread?.id,
          ...(method === "thread/fork" && { forkedFromId: result.thread?.forkedFromId }),
          status: ["idle", "notLoaded", "active", "systemError"].includes(result.thread?.status?.type)
            ? result.thread.status.type : undefined,
          ...(method !== "thread/read" && {
            sandbox: ["readOnly", "workspaceWrite", "dangerFullAccess", "externalSandbox"].includes(result.sandbox?.type)
              ? result.sandbox.type : undefined,
            requestedCwdMatches: sameLivePath(result.cwd, process.cwd()) && sameLivePath(result.thread?.cwd, process.cwd()),
          }),
        }),
        ...(method === "turn/steer" && typeof result?.turnId === "string" && { turnId: result.turnId }),
        ...(result?.turn && traceStatuses.includes(result.turn.status) && { turnId: result.turn.id, status: result.turn.status }),
      });
    } else if (msg.method === "turn/completed" && terminalStatuses.includes(msg.params?.turn?.status)) {
      const { threadId, turn } = msg.params;
      trace({ direction: "event", method: msg.method, threadId, turnId: turn.id, status: turn.status,
        reviewTextPresent: Array.isArray(turn.items) && turn.items.some((item) => item?.type === "exitedReviewMode" &&
          typeof item.review === "string" && item.review.trim().length > 0),
        ...(turn.error && { diagnostic: diagnosticKind(turn.error) }) });
    } else if (msg.method === "item/completed" && msg.params?.item?.type === "exitedReviewMode") {
      trace({ direction: "event", method: "exitedReviewMode", threadId: msg.params.threadId, turnId: msg.params.turnId,
        reviewTextPresent: typeof msg.params.item.review === "string" && msg.params.item.review.trim().length > 0 });
    }
  }));

  let forceStop;
  const stop = () => {
    if (forceStop) return;
    child.stdin.end();
    forceStop = setTimeout(() => child.kill("SIGKILL"), 1500);
  };
  // Ask the proxy to join its CLI before MCP shutdown. SIGTERM can kill the proxy outright on Windows.
  const poll = setInterval(() => { if (existsSync(stopFile)) stop(); }, 25);
  child.stdin.on("error", () => process.stdin.unpipe(child.stdin));
  process.stdin.on("end", stop);
  process.stdout.on("error", stop);
  process.on("SIGTERM", stop);
  child.on("error", () => { process.exitCode = 1; });
  child.on("close", (code) => {
    clearInterval(poll);
    clearTimeout(forceStop);
    process.stdin.destroy();
    process.exitCode = code ?? 1;
  });
  process.stdin.pipe(child.stdin, { end: false });
  // Keep the proxy's stdout open until its CLI close handler has run.
  child.stdout.pipe(process.stdout, { end: false });
}

function sameLivePath(a, b) {
  return typeof a === "string" && a.length > 0 && typeof b === "string" && b.length > 0 && samePath(a, b);
}

function validateLiveBinary(codexBin, platform = process.platform) {
  if (platform === "win32" && path.extname(codexBin).toLowerCase() !== ".exe") {
    throw new LiveSmokeError("--codex-bin must point to a native Windows .exe (not a .cmd or .bat wrapper); use where.exe codex to locate it");
  }
}

function delayCommand(seconds, suffix = "") {
  return process.platform === "win32" ? `powershell.exe -NoProfile -NonInteractive -Command "Start-Sleep -Seconds ${seconds}"` :
    `sleep ${seconds}${suffix}`;
}

function prepareLiveAuth(codexHome, authSource, platform = process.platform) {
  try {
    copyFileSync(path.join(authSource, "auth.json"), path.join(codexHome, "auth.json"), constants.COPYFILE_EXCL);
    chmodSync(path.join(codexHome, "auth.json"), 0o600);
  } catch (error) {
    if (error.code !== "ENOENT") throw new LiveSmokeError("Could not copy the authentication file to the isolated home");
  }
  const config = 'cli_auth_credentials_store = "file"\ncheck_for_update_on_startup = false\nweb_search = "disabled"\n' +
    (platform === "win32" ? '\n[windows]\nsandbox = "unelevated"\n' : "");
  writeFileSync(path.join(codexHome, "config.toml"), config, { mode: 0o600 });
}

function validateDevSandbox(value = "workspace-write") {
  if (value !== "workspace-write" && value !== "danger-full-access") {
    throw new LiveSmokeError("Invalid --dev-sandbox. Expected workspace-write or danger-full-access");
  }
  return value;
}

function validateLiveOptIn(allowLive = false, env = process.env) {
  const ci = /^(?:1|true)$/i.test(String(env.CI ?? "").trim());
  const envOptIn = String(env.CODEX_ORCHESTRATOR_ALLOW_LIVE ?? "").trim() === "1";
  if (ci && !envOptIn) {
    throw new LiveSmokeError("Refusing to run live E2E inside CI; run offline npm test for automated regression, or set CODEX_ORCHESTRATOR_ALLOW_LIVE=1 for an intentional manual check");
  }
  if (!allowLive && !envOptIn) {
    throw new LiveSmokeError("Live E2E sends real upstream Codex requests and is low-frequency manual-only. Run offline npm test for daily regression, or pass --allow-live (or CODEX_ORCHESTRATOR_ALLOW_LIVE=1) for an intentional manual run");
  }
}

function liveAuthSource() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

const cliVersionPattern = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;

function assertLiveVersion(version, expected) {
  const prefix = "codex-cli ";
  liveCheck(version.startsWith(prefix) && cliVersionPattern.test(version.slice(prefix.length)), "Codex returned an unexpected version");
  if (expected !== undefined) {
    liveCheck(cliVersionPattern.test(expected), "Invalid --expected-version");
    liveCheck(version === prefix + expected, "Expected codex-cli " + expected + ", observed " + version);
  }
}

function hasSteerEvidence(outcome, turnId, trace) {
  const events = trace.filter((event) => event.method === "turn/steer");
  return events.some((event) => event.direction === "request" && event.expectedTurnId === turnId) &&
    events.some((event) => event.direction === "response" &&
      ((outcome === "accepted" && event.turnId === turnId) ||
       (outcome === "UNSUPPORTED_CAPABILITY" && event.rpcCode === -32601)));
}

function testLiveFixtureHelpers() {
  assert.doesNotThrow(() => assertLiveVersion("codex-cli 0.171.0", "0.171.0"));
  assert.doesNotThrow(() => assertLiveVersion("codex-cli 0.174.0", "0.174.0"));
  assert.doesNotThrow(() => assertLiveVersion("codex-cli 0.171.0"));
  assert.throws(() => assertLiveVersion("codex-cli 0.172.0", "0.171.0"), /Expected codex-cli 0\.171\.0/);
  assert.throws(() => validateLiveBinary("codex.CMD", "win32"), /native Windows \.exe/);
  assert.throws(() => validateLiveBinary("codex.bat", "win32"), /native Windows \.exe/);
  assert.doesNotThrow(() => validateLiveBinary("codex.EXE", "win32"));
  assert.throws(() => assertLiveVersion("codex-cli 0.171.0", ""), /Invalid --expected-version/);
  assert.equal(validateDevSandbox(), "workspace-write");
  assert.equal(validateDevSandbox("danger-full-access"), "danger-full-access");
  assert.throws(() => validateDevSandbox("read-only"), /Invalid --dev-sandbox/);
  assert.throws(() => validateLiveOptIn(false, {}), /manual-only.*npm test.*--allow-live.*CODEX_ORCHESTRATOR_ALLOW_LIVE=1/);
  assert.doesNotThrow(() => validateLiveOptIn(true, {}));
  assert.doesNotThrow(() => validateLiveOptIn(false, { CODEX_ORCHESTRATOR_ALLOW_LIVE: "1" }));
  assert.throws(() => validateLiveOptIn(true, { CI: "true" }), /CI.*npm test/);
  assert.throws(() => validateLiveOptIn(true, { CI: "1" }), /CI.*npm test/);
  assert.doesNotThrow(() => validateLiveOptIn(false, { CI: "true", CODEX_ORCHESTRATOR_ALLOW_LIVE: "1" }));
  const gateEnv = { ...process.env };
  delete gateEnv.CODEX_ORCHESTRATOR_ALLOW_LIVE;
  delete gateEnv.CI;
  const blockedLive = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "live", "--codex-bin", "/nonexistent/codex"], {
    env: gateEnv, encoding: "utf8",
  });
  assert.notEqual(blockedLive.status, 0);
  assert.match(blockedLive.stderr, /SUITE 3 FAIL/);
  assert.match(blockedLive.stderr, /--allow-live/);
  assert.equal(sanitizedRoleMismatch(
    "App Server thread settings differ from the role binding (sandbox expected=workspace-write actual=readOnly, approvalPolicy expected=never actual=other)"),
  "sandbox expected=workspace-write actual=readOnly, approvalPolicy expected=never actual=other");
  assert.equal(liveErrorDetail("App Server thread settings differ from the role binding (sandbox expected=workspace-write actual=readOnly)"),
    "ROLE_SETTINGS_MISMATCH sandbox expected=workspace-write actual=readOnly");
  assert.equal(sanitizedRoleMismatch("App Server thread settings differ from the role binding (reasoningEffort expected=ultra actual=high)"),
    "reasoningEffort expected=ultra actual=high");
  assert.doesNotMatch(sanitizedRoleMismatch("App Server thread settings differ from the role binding (sandbox expected=workspace-write actual=secret-token)"),
    /secret-token/);
  assert.doesNotMatch(sanitizedRoleMismatch("App Server thread settings differ from the role binding (model expected=configured actual=gpt-sk_live_secret-token)"),
    /gpt-sk_live_secret-token|sk_live/);
  const request = { direction: "request", method: "turn/steer", expectedTurnId: "probe" };
  const ack = { direction: "response", method: "turn/steer", turnId: "probe" };
  const unsupported = { direction: "response", method: "turn/steer", rpcCode: -32601 };
  assert.ok(!hasSteerEvidence("accepted", "probe", [ack]));
  assert.ok(!hasSteerEvidence("accepted", "probe", [request]));
  assert.ok(!hasSteerEvidence("TURN_NOT_ACTIVE", "probe", [request, ack]));
  assert.ok(!hasSteerEvidence("UNSUPPORTED_CAPABILITY", "probe", [request, { ...unsupported, rpcCode: -32602 }]));
  assert.ok(hasSteerEvidence("accepted", "probe", [request, ack]));
  assert.ok(hasSteerEvidence("UNSUPPORTED_CAPABILITY", "probe", [request, unsupported]));
  const registered = { event: "registered", proxyPid: 101 };
  const spawned = { event: "cli_spawned", proxyPid: 101, cliPid: 102 };
  const alive = () => true;
  assert.deepEqual(proxyProcesses([], false, alive), { startupPending: false, pids: [] });
  assert.deepEqual(proxyProcesses([], true, alive), { startupPending: true, pids: [] });
  assert.deepEqual(proxyProcesses([registered], true, () => false), { startupPending: true, pids: [] });
  assert.deepEqual(proxyProcesses([registered, spawned], true, alive), { startupPending: false, pids: [101, 102] });
  const cliExit = { ...spawned, event: "cli_closed" };
  assert.deepEqual(proxyProcesses([registered, spawned, cliExit], true, alive), { startupPending: false, pids: [101] });
  const proxyExit = { ...spawned, event: "closed" };
  assert.deepEqual(proxyProcesses([registered, spawned, cliExit, proxyExit], true, alive), { startupPending: false, pids: [] });
  assert.deepEqual(proxyProcesses([registered, spawned, proxyExit], true, alive), { startupPending: false, pids: [102] });
  assert.deepEqual(proxyProcesses([registered, proxyExit], true, alive), { startupPending: false, pids: [] });
  assert.equal(formatLiveWait([{ atMs: 1000, direction: "response", method: "turn/start", status: "inProgress", prompt: "private" }], "running", 1250),
    "last frame age=250 ms, direction=response, method=turn/start, status=inProgress; last MCP status=running");
  assert.equal(formatLiveWait([{ atMs: 1000, direction: "private", method: "private", status: "private" }], "private", 1250),
    "last frame age=250 ms, direction=unobserved, method=unobserved, status=unobserved; last MCP status=unobserved");
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-orch-auth-fixture-"));
  const prior = process.env.CODEX_HOME;
  try {
    const source = path.join(root, "custom-home");
    const destination = path.join(root, "isolated-home");
    mkdirSync(source);
    mkdirSync(destination);
    const dummyAuth = "synthetic offline fixture\n";
    writeFileSync(path.join(source, "auth.json"), dummyAuth);
    writeFileSync(path.join(source, "session-fixture"), "must not be copied");
    process.env.CODEX_HOME = source;
    prepareLiveAuth(destination, liveAuthSource(), "darwin");
    assert.equal(readFileSync(path.join(destination, "auth.json"), "utf8"), dummyAuth);
    assert.doesNotMatch(readFileSync(path.join(destination, "config.toml"), "utf8"), /\[windows\]/);
    if (process.platform !== "win32") assert.equal(statSync(path.join(destination, "auth.json")).mode & 0o777, 0o600);
    assert.throws(() => statSync(path.join(destination, "session-fixture")), { code: "ENOENT" });
    const windowsDestination = path.join(root, "windows-home");
    mkdirSync(windowsDestination);
    prepareLiveAuth(windowsDestination, liveAuthSource(), "win32");
    assert.match(readFileSync(path.join(windowsDestination, "config.toml"), "utf8"), /\[windows\]\s*sandbox = "unelevated"/);
  } finally {
    if (prior === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  }
  console.log("SUITE 3 (Offline Live Fixture Helpers): PASS");
}

function readJsonLines(file) {
  try {
    // A concurrent append may have written only part of the last record.
    return readFileSync(file, "utf8").split("\n").slice(0, -1).filter(Boolean).map(JSON.parse);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function processRunning(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function proxyProcesses(entries, expected, isRunning = processRunning) {
  const proxies = new Map();
  for (const { event, proxyPid, cliPid } of entries) {
    if (event === "registered") proxies.set(proxyPid, {});
    const proxy = proxies.get(proxyPid);
    if (!proxy) continue;
    if (event === "cli_spawned") proxy.cliPid = cliPid;
    else if (event === "cli_closed") proxy.cliClosed = true;
    else if (event === "closed") proxy.proxyClosed = true;
  }
  return {
    // A missing registration or an unfinished spawn carries no proof that the CLI is gone.
    startupPending: (expected && !entries.length) || [...proxies.values()].some(({ cliPid, cliClosed, proxyClosed }) =>
      !cliPid && !cliClosed && !proxyClosed),
    pids: [...proxies].flatMap(([proxyPid, { cliPid, cliClosed, proxyClosed }]) =>
      [!proxyClosed && proxyPid, !cliClosed && cliPid].filter((pid) => pid && isRunning(pid))),
  };
}

function formatLiveWait(trace, status, now = Date.now()) {
  const last = trace.at(-1);
  const direction = ["request", "response", "event"].includes(last?.direction) ? last.direction : "unobserved";
  const method = tracedMethods.has(last?.method) ? last.method : "unobserved";
  const frameStatus = traceStatuses.includes(last?.status) ? last.status : "unobserved";
  const age = Number.isSafeInteger(last?.atMs) ? Math.max(0, now - last.atMs) + " ms" : "unobserved";
  const mcpStatus = [...terminalStatuses, "running", "awaiting_interaction", "cancelling"].includes(status) ? status : "unobserved";
  return `last frame age=${age}, direction=${direction}, method=${method}, status=${frameStatus}; last MCP status=${mcpStatus}`;
}

async function waitForProxyExit(mcp, timeoutMs) {
  const pending = () => {
    const { startupPending, pids } = proxyProcesses(readJsonLines(mcp.processFile), mcp.proxyExpected);
    return startupPending || pids.length > 0;
  };
  const deadline = performance.now() + timeoutMs;
  while (pending() && performance.now() < deadline) await delay(25);
  return !pending();
}

async function stopLiveClient(mcp) {
  writeFileSync(mcp.stopFile, "");
  if (!await waitForProxyExit(mcp, 2500) && process.platform !== "win32") {
    const { pid, exitCode, signalCode } = mcp.child;
    // Only force the group we started. Journal PIDs can be reused after exit.
    if (pid && exitCode === null && signalCode === null) {
      try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
  // Windows stops through the file, stdin EOF, and owned ChildProcess handles. Never kill a journal PID.
  await mcp.close();
  liveCheck(await waitForProxyExit(mcp, 2500), "Live proxy or CLI exit could not be verified; fixture retained");
}

async function runSuite3LiveE2E(codexBin, expectedVersion, devSandbox = "workspace-write") {
  validateDevSandbox(devSandbox);
  validateLiveBinary(codexBin);
  const authSource = liveAuthSource();
  const fixture = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-orch-live-")));
  const dataDir = path.join(fixture, "plugin-data");
  const codexHome = path.join(fixture, "codex-home");
  const workspace = path.join(fixture, "repo");
  const traceFile = path.join(fixture, "protocol.jsonl");
  const gitConfig = path.join(fixture, "gitconfig");
  const gitHooks = path.join(fixture, "hooks");
  const conversationId = "conv-live";
  const cliScript = fileURLToPath(import.meta.url);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|CODEX_|PLUGIN_DATA$|ANTIGRAVITY_)/i.test(name))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfig,
    CODEX_ORCHESTRATOR_DATA_DIR: dataDir,
    PLUGIN_DATA: dataDir,
    CODEX_HOME: codexHome,
    CODEX_BIN: codexBin,
    CODEX_APP_SERVER_CMD: process.execPath,
  };
  let mcp;
  let lastMcpStatus;
  let primaryError;
  let interrupted = false;
  const abort = () => {
    interrupted = true;
    if (mcp) writeFileSync(mcp.stopFile, "");
  };
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  let step = "fixture";
  const report = (message) => console.log("LIVE " + message);
  const journal = () => readJsonLines(traceFile);
  const count = (method) => journal().filter((event) => event.direction === "request" && event.method === method).length;
  const safely = async (name, args) => {
    if (name === "codex_models" || name === "codex_turn" || name === "codex_review") mcp.proxyExpected = true;
    const response = await mcp.toolResponse(name, args);
    if (response.isError) {
      const code = response.body?.code;
      const safeCode = typeof code === "string" && /^[A-Z_]{2,45}$/.test(code) ? code : "TOOL_ERROR";
      const kind = liveErrorDetail(response.body?.message ?? response.body?.error);
      throw new LiveSmokeError(name + " " + safeCode + " (" + kind + ")");
    }
    if (response.body?.status !== undefined) lastMcpStatus = response.body.status;
    return response.body;
  };
  const scoped = (tool, args) => safely(tool, { conversation_id: conversationId, ...args });
  const session = (action, args = {}) => scoped("codex_session", { action, ...args });
  const submit = (requestId, prompt, timeoutSec = 15) => scoped("codex_turn", {
    request_id: requestId, cwd: workspace, role: "dev", prompt, timeout_sec: timeoutSec,
  });
  const savedResult = (jobId) => scoped("codex_result", { job_id: jobId });
  const awaitTerminal = async (value) => {
    lastMcpStatus = value.status;
    liveCheck(value.job_id && value.turnId, "Submission did not return a job and turn ID");
    // Remote model queues can outlast the offline timing budget. Keep each wait bounded.
    for (let slice = 0; !terminalStatuses.includes(value.status) && slice < 16; slice++) {
      liveCheck(value.status !== "awaiting_interaction", "Fixture turn unexpectedly needs approval or user input");
      value = await session("wait", { job_id: value.job_id, timeout_sec: 15 });
    }
    if (!terminalStatuses.includes(value.status)) {
      throw new McpTimeoutError("No terminal result after the bounded wait");
    }
    return value;
  };
  const completed = (value) => {
    liveCheck(value.status === "completed", "Turn ended " + value.status + " (" + diagnosticKind(value.error) + ")");
    return value;
  };
  const startMcp = async (label) => {
    liveCheck(!interrupted, "Interrupted");
    const stopFile = path.join(fixture, label + "-stop");
    const processFile = path.join(fixture, label + "-processes.jsonl");
    mcp = new McpClient({ ...env, CODEX_APP_SERVER_ARGS: JSON.stringify([cliScript, "__live_app_server", codexBin, traceFile, stopFile, processFile]) },
    { cwd: workspace, timeoutMs: 160_000, inheritEnv: false, diagnostics: false,
      detached: process.platform !== "win32" });
    Object.assign(mcp, { stopFile, processFile });
    lastMcpStatus = undefined;
    const init = await mcp.rpc("initialize", {
      protocolVersion: "2025-06-18", clientInfo: { name: "live-e2e", version: "1" }, capabilities: {},
    });
    liveCheck(init.serverInfo?.version === "0.1.1" && init.protocolVersion === "2025-06-18", "Unexpected MCP handshake");
    mcp.notify("notifications/initialized");
    const names = new Set((await mcp.rpc("tools/list")).tools.map(({ name }) => name));
    for (const name of ["codex_turn", "codex_review", "codex_reply", "codex_session", "codex_models", "codex_config", "codex_steer", "codex_result"]) {
      liveCheck(names.has(name), "Missing MCP tool " + name);
    }
    report(label + " MCP initialize 2025-06-18, server 0.1.1, eight tools");
  };
  const checkAppHandshake = () => {
    const entries = journal();
    const handshake = entries.findLast((item) => item.direction === "response" && item.method === "initialize");
    liveCheck(handshake?.homeMatches && handshake.userAgentPresent && count("initialized") > 0,
      "App Server did not confirm initialization and the isolated Codex home");
    report("App Server initialize ACK and initialized notification, home verified, platform=" + handshake.platform);
  };
  const terminalEvidence = (value) => journal().some((item) => item.turnId === value.turnId &&
    item.status === value.status && (item.method === "turn/completed" || item.method === "turn/start"));
  try {
    for (const dir of [dataDir, codexHome, workspace, gitHooks]) mkdirSync(dir, { mode: 0o700 });
    writeFileSync(traceFile, "", { mode: 0o600 });
    writeFileSync(gitConfig, "", { mode: 0o600 });

    const git = (...args) => {
      const command = ["-c", "core.hooksPath=" + gitHooks, ...args];
      try {
        return execFileSync("git", command, { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        throw new LiveSmokeError(`git ${command.map((arg) => JSON.stringify(arg)).join(" ")} failed ` +
          `(exit ${error.status ?? error.signal ?? error.code ?? "unavailable"}): ${error.stderr?.toString().trim() || "no stderr"}`);
      }
    };
    git("init", "--quiet");
    const fixtureFile = path.join(workspace, "fixture.js");
    writeFileSync(fixtureFile, "export function double(value) { return value * 2; }\n");
    git("add", "fixture.js");
    git("-c", "user.name=Codex Smoke", "-c", "user.email=codex-smoke@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "--quiet", "-m", "Initialize disposable smoke fixture");
    writeFileSync(fixtureFile, "export function double(value) { return value + 2; }\n");
    liveCheck(git("diff", "--name-only").toString().trim() === "fixture.js", "Fixture has no uncommitted review diff");

    step = "version and handshake";
    const version = execFileSync(codexBin, ["--version"], { cwd: workspace, env, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    assertLiveVersion(version, expectedVersion);
    report("binary=" + codexBin + " version=" + version + (expectedVersion ? " (exact version verified)" : ""));
    prepareLiveAuth(codexHome, authSource, process.platform);
    await startMcp("initial");

    step = "model discovery and config";
    const catalog = (await safely("codex_models", {})).models;
    liveCheck(Array.isArray(catalog) && catalog.length > 0, "model/list returned an empty catalog");
    checkAppHandshake();
    const devModel = catalog.find((model) => model.model === "gpt-6.2-sol")
      ?? catalog.find((model) => model.isDefault) ?? catalog[0];
    const reviewModel = catalog.find((model) => model.model === "gpt-6.2-astra") ?? devModel;
    for (const [role, model, sandbox] of [["dev", devModel, devSandbox], ["review", reviewModel, "read-only"]]) {
      const effort = model.supportedReasoningEfforts.find(({ effort }) => effort === "low")?.effort ?? model.defaultReasoningEffort;
      const updated = await safely("codex_config", {
        action: "set_role", role, model: model.model.toUpperCase(), sandbox, approval_policy: "never",
        ...(effort && { reasoning_effort: effort }),
      });
      liveCheck(updated.catalogInfo?.matchedFromCatalog && updated.roleConfig.model === model.model &&
        updated.roleConfig.sandbox === sandbox, "Case-insensitive model normalization or fixture sandbox mismatch");
    }
    report("model/list discovered " + catalog.length + " models; case-insensitive set_role verified for Dev and Review; Dev sandbox=" + devSandbox +
      (devSandbox === "danger-full-access" ? " (workspace-write coverage omitted)" : ""));

    step = "Dev turns and result";
    const tag = "ALPHA-909";
    const dev1 = completed(await awaitTerminal(await submit("dev-1",
      "Use no tools and edit nothing. Remember the public fixture label " + tag + ". Reply exactly DEV_1_OK.")));
    const devStart = journal().find((item) => item.direction === "response" && item.method === "thread/start" && item.threadId === dev1.threadId);
    liveCheck(["idle", "notLoaded"].includes(devStart?.status), "Dev thread/start did not report an explicitly startable status");
    liveCheck(devStart?.sandbox === (devSandbox === "workspace-write" ? "workspaceWrite" : "dangerFullAccess"),
      "Dev thread/start returned an unexpected sandbox mode");
    report("Dev thread/start status=" + devStart.status);
    liveCheck(dev1.finalMessage.includes("DEV_1_OK"), "Dev 1 did not return the fixture label");
    const dev2 = completed(await awaitTerminal(await submit("dev-2",
      "Use no tools and edit nothing. Repeat the public fixture label from my preceding message.")));
    liveCheck(dev2.threadId === dev1.threadId && dev2.finalMessage.includes(tag), "Dev 2 failed thread reuse or tag recall");
    const devResult = await savedResult(dev2.job_id);
    liveCheck(isDeepStrictEqual(devResult, await savedResult(dev2.job_id)), "Dev result changed across reads");
    report("Dev 1 and 2 completed, thread reused, tag recalled, saved result repeatable; cache_hit_pct=" +
      (Number.isFinite(dev2.usage?.cacheHitRatePct) ? dev2.usage.cacheHitRatePct : "unreported"));

    step = "MCP restart and resume";
    await stopLiveClient(mcp);
    mcp = undefined;
    await startMcp("restarted");
    liveCheck(isDeepStrictEqual(devResult, await savedResult(dev2.job_id)), "Saved Dev result changed after MCP restart");
    const dev3 = completed(await awaitTerminal(await submit("dev-3", "Use no tools and edit nothing. Reply exactly DEV_3_OK.")));
    liveCheck(dev3.threadId === dev1.threadId && dev3.finalMessage.includes("DEV_3_OK"), "Dev 3 failed to resume the fixture thread");
    checkAppHandshake();
    liveCheck(journal().some((item) => item.direction === "response" && item.method === "thread/resume" &&
      item.threadId === dev3.threadId && item.requestedCwdMatches), "No matching Dev resume on the wire");
    report("saved result survived MCP restart; Dev 3 resumed the same thread");

    step = "native review";
    const review = completed(await awaitTerminal(await scoped("codex_review", {
      request_id: "review-1", cwd: workspace, target_type: "uncommittedChanges", timeout_sec: 15,
    })));
    const roleState = await session("status");
    const reviewStart = journal().find((item) => item.direction === "response" && item.method === "thread/start" && item.threadId === review.threadId);
    liveCheck(review.threadId !== dev1.threadId && roleState.roles.review?.sandbox === "read-only" &&
      reviewStart?.sandbox === "readOnly" && ["idle", "notLoaded"].includes(reviewStart.status),
      "Native review did not use an independent read-only thread with an explicitly startable status");
    report("Review thread/start status=" + reviewStart.status);
    const reviewResult = await savedResult(review.job_id);
    liveCheck(isDeepStrictEqual(reviewResult, await savedResult(review.job_id)) &&
      reviewResult.reviewText === review.reviewText, "Native review result changed across reads");
    const reviewEvent = journal().some((event) => event.method === "exitedReviewMode" && event.turnId === review.turnId);
    const wireReviewText = journal().some((event) => event.turnId === review.turnId && event.reviewTextPresent);
    liveCheck(!wireReviewText || !!reviewResult.reviewText, "Native review text on the wire was lost before settlement");
    liveCheck(!!review.reviewText || !!review.reviewEvidenceGap, "Native review returned neither output nor an evidence gap");
    report("native review completed on a distinct read-only thread; repeatable result; reviewText=" +
      (review.reviewText ? "present" : "absent, reviewEvidenceGap reported") + "; exitedReviewMode=" + (reviewEvent ? "observed" : "unobserved"));

    step = "confirmed reset and attach";
    const attachAt = journal().length;
    const cleared = await session("reset", { role: "dev", confirm_reset: true });
    liveCheck(!cleared.roles.dev && !!cleared.roles.review, "Reset did not clear only the Dev binding");
    const attached = await session("attach", { role: "dev", thread_id: dev1.threadId, cwd: workspace });
    const attachWire = journal().slice(attachAt).filter((item) => item.direction === "request");
    const readAt = attachWire.findIndex((event) => event.method === "thread/read" && event.threadId === dev1.threadId &&
      event.includeTurns === false);
    const resumeAt = attachWire.findIndex((event) => event.method === "thread/resume" && event.threadId === dev1.threadId);
    liveCheck(attached.attached?.threadId === dev1.threadId && sameLivePath(attached.attached.cwd, workspace) &&
      readAt >= 0 && resumeAt > readAt, "Metadata-only read and resume did not verify the attached binding");
    const readStatus = journal().slice(attachAt).find((event) => event.direction === "response" && event.method === "thread/read")?.status;
    const resumedStatus = journal().slice(attachAt).find((event) => event.direction === "response" && event.method === "thread/resume")?.status;
    liveCheck(readStatus === "idle" || readStatus === "notLoaded", "The attachment target was not verified idle");
    liveCheck(resumedStatus === "idle" || resumedStatus === "notLoaded", "The resumed attachment target was not verified idle");
    liveCheck(isDeepStrictEqual(devResult, await savedResult(dev2.job_id)), "Reset or attach changed the saved Dev result");
    report("confirmed Dev reset preserved results; thread/read(includeTurns=false) status=" + readStatus +
      " preceded thread/resume status=" + resumedStatus + " and verified attach");

    step = "steer probe";
    const steerStarts = count("turn/start");
    const steerSteers = count("turn/steer");
    let steerOutcome;
    let evidence = false;
    let probes = 0;
    while (probes < 3 && !evidence) {
      probes++;
      const from = journal().length;
      const command = probes === 1 ? delayCommand(process.platform === "win32" ? 12 : 8) : delayCommand(12, " && printf STEER_READY");
      const steerTurn = await submit("steer-turn-" + probes,
        `In this disposable workspace run exactly the safe command ${command} once, wait for it, then reply STEER_BASE. Do not edit files.`, 1);
      const steer = await mcp.toolResponse("codex_steer", {
        conversation_id: conversationId, job_id: steerTurn.job_id, expected_turn_id: steerTurn.turnId,
        request_id: "steer-" + probes, prompt: "After the existing operation, reply STEER_UPDATED. Do not edit files.",
      });
      steerOutcome = steer.isError ? steer.body.code : "accepted";
      liveCheck(["accepted", "UNSUPPORTED_CAPABILITY", "TURN_NOT_ACTIVE"].includes(steerOutcome),
        "Unexpected steer outcome (" + diagnosticKind(steer.body?.message ?? steer.body?.error) + ")");
      if (!steer.isError) liveCheck(steer.body.turnId === steerTurn.turnId, "Steer acknowledged a different turn");
      const steered = completed(await awaitTerminal(steerTurn));
      const trace = journal().slice(from);
      liveCheck(steered.turnId === steerTurn.turnId && count("turn/start") === steerStarts + probes &&
        trace.filter((event) => event.direction === "request" && event.method === "turn/steer").length <= 1,
      "Steer dispatched a duplicate request or changed the turn ID");
      evidence = hasSteerEvidence(steerOutcome, steerTurn.turnId, trace);
    }
    const sentSteers = count("turn/steer") - steerSteers;
    liveCheck(evidence && sentSteers >= 1, "No acknowledged or explicitly unsupported wire turn/steer after " + probes + " probe turns");
    report("steer=" + steerOutcome + ", wire turn/steer count=" + sentSteers + ", probe turns=" + probes + ", duplicate starts=0");

    step = "interrupt terminal evidence";
    const priorInterrupts = count("turn/interrupt");
    const interruptTurn = await submit("interrupt-turn",
      `In this disposable workspace run exactly the safe command ${delayCommand(12)} once, wait for it, then reply INTERRUPT_DONE. Do not edit files.`, 1);
    let requested = interruptTurn;
    if (!terminalStatuses.includes(interruptTurn.status)) {
      const response = await mcp.toolResponse("codex_session", {
        conversation_id: conversationId, action: "interrupt", job_id: interruptTurn.job_id, timeout_sec: 1,
      });
      if (response.isError) {
        liveCheck(["INTERRUPT_UNCONFIRMED", "RPC_TIMEOUT", "DISPATCH_UNKNOWN"].includes(response.body.code),
          "Unexpected interrupt outcome (" + diagnosticKind(response.body?.message ?? response.body?.error) + ")");
      } else requested = response.body;
    }
    const result = await awaitTerminal(requested);
    liveCheck(["interrupted", "completed"].includes(result.status) && result.turnId === interruptTurn.turnId &&
      terminalEvidence(result), "Interrupt lacks authoritative terminal evidence for the expected turn");
    liveCheck((await savedResult(result.job_id)).status === result.status, "Saved interrupt status differs from terminal evidence");
    const sent = count("turn/interrupt") - priorInterrupts;
    liveCheck(sent <= 1, "Duplicate interrupt RPCs");
    report("interrupt wire count=" + sent + "; authoritative terminal status=" + result.status +
      (sent === 0 ? " (turn completed before dispatch)" : ""));
    liveCheck(sent === 1, "Live interrupt RPC was not observed");

    step = "fork child lifecycle";
    const forkAt = journal().length;
    const forkArgs = { conversation_id: conversationId, action: "fork", role: "dev", cwd: workspace, request_id: "fork-lifecycle" };
    const fork = await mcp.toolResponse("codex_session", forkArgs);
    const forkWire = journal().slice(forkAt).filter((item) => item.method === "thread/fork");
    const requests = forkWire.filter((item) => item.direction === "request");
    const child = forkWire.find((item) => item.direction === "response");
    const childStatus = child?.status ?? "unobserved";
    liveCheck(childStatus === "idle" || childStatus === "notLoaded", "Fork returned child status " + childStatus);
    liveCheck(requests.length === 1 && requests[0].threadId === dev1.threadId, "Fork wire request did not target the expected parent");
    const id = child?.threadId;
    const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    liveCheck(typeof id === "string" && id.trim() === id && uuidV7.test(id) && id.toLowerCase() !== requests[0].threadId.toLowerCase(),
      "Fork wire response did not contain a distinct UUIDv7 child");
    const lineage = child.forkedFromId;
    liveCheck(lineage == null || (typeof lineage === "string" && lineage.toLowerCase() === requests[0].threadId.toLowerCase()),
      "Fork wire response claimed a different parent");
    liveCheck(!fork.isError && id.toLowerCase() === fork.body.forked?.threadId && child.requestedCwdMatches &&
      sameLivePath(fork.body.forked?.cwd, workspace),
    "Fork did not commit the distinct idle child observed on the wire");
    liveCheck(isDeepStrictEqual(fork.body, await session("fork", { role: "dev", cwd: workspace, request_id: "fork-lifecycle" })) &&
      journal().slice(forkAt).filter((item) => item.direction === "request" && item.method === "thread/fork").length === 1,
    "Fork replay sent another RPC or changed the saved binding");
    report("thread/fork parent and distinct UUIDv7 child verified, child status=" + childStatus +
      ", lineage=" + (lineage == null ? "unreported" : "matched") + ", one wire fork, replay preserved the result");

    report("SUITE 3 PASS");
  } catch (error) {
    primaryError = error;
    const timeoutTrace = () => { try { return journal(); } catch { return []; } };
    const message = interrupted ? "Interrupted" : error instanceof McpTimeoutError ?
      error.message + " (" + formatLiveWait(timeoutTrace(), lastMcpStatus) + ")" :
      error instanceof LiveSmokeError ? error.message : "Unexpected harness or process failure";
    primaryError = new LiveSmokeError(step + " — " + message);
    throw primaryError;
  } finally {
    try {
      if (mcp) await stopLiveClient(mcp);
      rmSync(fixture, { recursive: true, force: true });
    } catch (error) {
      if (!primaryError) throw error;
      const detail = error instanceof LiveSmokeError ? error.message : "Unexpected cleanup failure";
      console.error("SUITE 3 CLEANUP FAIL — " + detail);
    } finally {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    }
  }
}

if (sameLivePath(process.argv[1], fileURLToPath(import.meta.url))) {
  if (process.argv[2] === "__live_app_server") {
    traceLiveAppServer(...process.argv.slice(3));
  } else {
    await main();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { "codex-bin": { type: "string" }, "expected-version": { type: "string" }, "dev-sandbox": { type: "string" }, "allow-live": { type: "boolean" } },
    allowPositionals: true,
  });
  const [mode = "unit"] = positionals;
  if (positionals.length > 1 || !["unit", "live"].includes(mode) || (mode === "unit" && Object.keys(values).length)) {
    throw new Error("Usage: node scripts/test-e2e.mjs unit | live [--allow-live] [--codex-bin /absolute/path/to/codex] [--expected-version X.Y.Z] [--dev-sandbox workspace-write|danger-full-access]");
  }
  if (mode === "unit") {
    await runSuite1Hooks();
    await runSuite2MockInteractions();
    testLiveFixtureHelpers();
    const { runStorageRecoveryTests } = await import("./test-storage-recovery.mjs");
    await runStorageRecoveryTests();
    const { runConvergenceRuleTests } = await import("./test-convergence-rules.mjs");
    runConvergenceRuleTests();
    const { runStageBTests } = await import("./test-stage-b.mjs");
    await runStageBTests(McpClient);
    const { runStageCTests } = await import("./test-stage-c.mjs");
    await runStageCTests(McpClient);
  } else {
    try {
      validateLiveOptIn(Boolean(values["allow-live"]));
      await runSuite3LiveE2E(path.resolve(values["codex-bin"] || "/usr/local/bin/codex"), values["expected-version"],
        validateDevSandbox(values["dev-sandbox"]));
    } catch (error) {
      console.error("SUITE 3 FAIL — " + (error instanceof LiveSmokeError ? error.message : "Unexpected cleanup failure"));
      process.exitCode = 1;
    }
  }
}
