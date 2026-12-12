import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { linkSync, unlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { startBrokerServer } from "../dist/broker.js";
import { brokerRequest } from "../dist/broker-client.js";
import { DEFAULT_CONFIG } from "../dist/config.js";
import { HANDOFF_TOOL_NAME } from "../dist/dynamic-handoff.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockAppServerPath = path.join(__dirname, "mock-app-server.mjs");

function readTrace(file) {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export async function runStageCTests(McpClient) {
  // Verify experimental Stage C flags are opt-in (default OFF)
  assert.equal(DEFAULT_CONFIG.experimental?.dynamicToolsHandoff, false);
  assert.equal(DEFAULT_CONFIG.experimental?.adaptiveModelRouting, false);

  const fixture = mkdtempSync(path.join(os.tmpdir(), "codex-orch-stage-c-"));
  const dataDir = path.join(fixture, "data");
  const workspace = path.join(fixture, "workspace");
  const traceFile = path.join(fixture, "trace.jsonl");
  const controlFile = path.join(fixture, "control.jsonl");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(controlFile, "");

  const baseEnv = {
    CODEX_ORCHESTRATOR_DATA_DIR: dataDir,
    PLUGIN_DATA: dataDir,
    CODEX_APP_SERVER_CMD: process.execPath,
    CODEX_APP_SERVER_ARGS: JSON.stringify([mockAppServerPath]),
    CODEX_ORCH_MOCK_OPTIONS: JSON.stringify({
      name: "stage-c",
      cwd: workspace,
      transcript: traceFile,
      control: controlFile,
      faults: { "turn/start": ["normal", "normal", "normal", "hold", "exit"] },
    }),
  };

  const mcp = new McpClient(baseEnv);
  try {
    await mcp.rpc("initialize", {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "stage-c-test", version: "1" },
      capabilities: {},
    });
    mcp.notify("notifications/initialized");

    // Exact 8 MCP tools preserved
    const { tools } = await mcp.rpc("tools/list");
    assert.equal(tools.length, 8, "Stage C must preserve the 8 existing MCP tool names");

    const conv = "conv-stage-c";

    // 1. Multi-task lifecycle: register TASK-C1 (simple) and TASK-C2 (complex)
    const c1 = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "set_contract",
      cwd: workspace,
      task_id: "TASK-C1",
      version: 1,
      risk_tier: "simple",
      goal: "Quick config tweak",
      acceptance: ["config updated"],
      expected_scope: ["config.json"],
    });
    assert.equal(c1.task.phase, "planning");
    assert.equal(c1.task.risk_tier, "simple");

    const c2 = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "set_contract",
      cwd: workspace,
      task_id: "TASK-C2",
      version: 1,
      risk_tier: "complex",
      goal: "Concurrency fix",
      acceptance: ["race test passes"],
      expected_scope: ["src/worker.ts"],
    });
    assert.equal(c2.task.phase, "planning");
    assert.equal(c2.task.risk_tier, "complex");

    const listed = await mcp.callTool("codex_session", { conversation_id: conv, action: "list_tasks" });
    assert.equal(listed.activeTaskId, "TASK-C2");
    assert.equal(listed.tasks.length, 2);

    // Switch back to TASK-C1
    const switched = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "switch_task",
      task_id: "TASK-C1",
    });
    assert.equal(switched.activeTaskId, "TASK-C1");
    assert.equal(switched.contract_ref.content_hash, c1.contract_ref.content_hash);

    // A lifecycle note alone cannot bypass the acceptance gates
    const updated1 = await mcp.toolResponse("codex_session", {
      conversation_id: conv,
      action: "update_task",
      phase: "completed",
      note: "All checks green",
    });
    assert.equal(updated1.body.code, "EVIDENCE_REQUIRED");

    // Reopen TASK-C1 to planning succeeds
    const reopened = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "update_task",
      phase: "planning",
      note: "Reopened for follow-up",
    });
    assert.equal(reopened.phase, "planning");

    // 2. Adaptive model/effort routing (opt-in via codex_config action=set_experimental)
    const expEnabled = await mcp.callTool("codex_config", {
      action: "set_experimental",
      adaptive_model_routing: true,
      dynamic_tools_handoff: true,
      routing_tiers: {
        simple: { reasoningEffort: "low" },
        complex: { reasoningEffort: "xhigh" },
      },
    });
    assert.equal(expEnabled.experimental.adaptiveModelRouting, true);
    assert.equal(expEnabled.experimental.dynamicToolsHandoff, true);

    // Turn #1 on TASK-C1 (simple -> effort="low"), also starts fresh dev thread WITH dynamicTools
    const simpleTurn = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "implement",
      contract_ref: c1.contract_ref,
      prompt: JSON.stringify({
        task_version: "TASK-C1 v1",
        outcome: "COMPLETED",
        verification: [{ criterion: "config updated", status: "passed", evidence_ref: "config.json diff" }],
      }),
    });
    assert.equal(simpleTurn.status, "completed");

    // Verify wire thread/start carried dynamicTools and turn/start carried effort="low"
    const trace1 = readTrace(traceFile);
    const threadStart1 = trace1.find((r) => r.direction === "in" && r.message?.method === "thread/start");
    assert.ok(
      Array.isArray(threadStart1?.message?.params?.dynamicTools) &&
        threadStart1.message.params.dynamicTools.some((t) => t.name === HANDOFF_TOOL_NAME),
      "Fresh dev thread/start must include orchestrator_handoff dynamic tool when enabled"
    );
    const turnStarts1 = trace1.filter((r) => r.direction === "in" && r.message?.method === "turn/start");
    assert.equal(turnStarts1[0]?.message?.params?.effort, "low", "Simple tier must route to effort=low");

    // TASK-C1 phase automatically moved to 'verifying' after COMPLETED implement turn
    const afterSimple = await mcp.callTool("codex_session", { conversation_id: conv, action: "list_tasks" });
    assert.equal(afterSimple.tasks.find((t) => t.task_id === "TASK-C1").phase, "verifying");

    // Switch to TASK-C2 (complex -> effort="xhigh"), settle with REPLAN_REQUIRED -> auto phase='blocked'
    await mcp.callTool("codex_session", { conversation_id: conv, action: "switch_task", task_id: "TASK-C2" });
    const complexTurn = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "implement",
      contract_ref: c2.contract_ref,
      prompt: JSON.stringify({
        task_version: "TASK-C2 v1",
        outcome: "REPLAN_REQUIRED",
        handoff: { reason_code: "ASSUMPTION_INVALID", decision_required: "Choose new lock strategy" },
      }),
    });
    assert.equal(complexTurn.status, "completed");
    const turnStarts2 = readTrace(traceFile).filter((r) => r.direction === "in" && r.message?.method === "turn/start");
    assert.equal(turnStarts2[1]?.message?.params?.effort, "xhigh", "Complex tier must route to effort=xhigh");

    const afterComplex = await mcp.callTool("codex_session", { conversation_id: conv, action: "list_tasks" });
    assert.equal(afterComplex.tasks.find((t) => t.task_id === "TASK-C2").phase, "blocked");

    // 3. Review thread must NEVER receive dynamicTools even when dynamicToolsHandoff is enabled
    await mcp.callTool("codex_review", {
      conversation_id: conv,
      target_type: "custom",
      instructions: "Review TASK-C2",
      contract_ref: c2.contract_ref,
    });
    const threadStartsAfterReview = readTrace(traceFile).filter((r) => r.direction === "in" && r.message?.method === "thread/start");
    assert.equal(threadStartsAfterReview.length, 2);
    assert.equal(threadStartsAfterReview[1]?.message?.params?.dynamicTools, undefined);

    // 4. Dynamic tools mid-turn handoff (item/tool/call -> awaiting_interaction -> codex_reply resumes in place!)
    // Turn #3 is normal (consumes index 2), Turn #4 is held (index 3)
    await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "implement",
      contract_ref: c2.contract_ref,
      prompt: JSON.stringify({ task_version: "TASK-C2 v1", outcome: "COMPLETED", verification: ["ok"] }),
    });
    const held = await mcp.callTool("codex_turn", {
      conversation_id: conv,
      role: "dev",
      purpose: "implement",
      contract_ref: c2.contract_ref,
      prompt: "HELD_FOR_DYNAMIC_HANDOFF",
      timeout_sec: 1,
    });
    assert.equal(held.status, "running");
    const activeCompletion = await mcp.toolResponse("codex_session", { conversation_id: conv, action: "update_task", phase: "completed" });
    assert.match(activeCompletion.body.code, /BUSY/);

    // Inject item/tool/call mid-turn server request from mock app-server
    appendFileSync(
      controlFile,
      JSON.stringify({
        action: "frames",
        messages: [
          {
            jsonrpc: "2.0",
            id: 501,
            method: "item/tool/call",
            params: {
              threadId: held.threadId,
              turnId: held.turnId,
              callId: "call_handoff_1",
              namespace: null,
              tool: HANDOFF_TOOL_NAME,
              arguments: {
                reason_code: "ASSUMPTION_INVALID",
                decision_required: "Use option A or B?",
              },
            },
          },
        ],
      }) + "\n"
    );

    const paused = await mcp.callTool("codex_session", {
      conversation_id: conv,
      action: "wait",
      job_id: held.job_id,
      timeout_sec: 2,
    });
    assert.equal(paused.status, "awaiting_interaction");
    assert.equal(paused.interaction.kind, "dynamic_handoff");
    assert.equal(paused.interaction.payload.tool, HANDOFF_TOOL_NAME);

    // Reply via codex_reply and complete the turn in place
    const replyPromise = mcp.callTool("codex_reply", {
      conversation_id: conv,
      interaction_id: paused.interaction.interactionId,
      response: { success: true, text: "Proceed with Option A" },
      timeout_sec: 2,
    });
    await delay(80);
    appendFileSync(
      controlFile,
      JSON.stringify({
        action: "complete",
        threadId: held.threadId,
        turnId: held.turnId,
        text: JSON.stringify({ task_version: "TASK-C2 v1", outcome: "COMPLETED", verification: [{ criterion: "race test passes", status: "passed", evidence_ref: "Mock race report" }] }),
      }) + "\n"
    );
    const resumed = await replyPromise;
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.reportValidation.status, "valid");

    // Verify wire DynamicToolCallResponse was sent with id=501
    const toolReply = readTrace(traceFile).find((r) => r.direction === "in" && r.message?.id === 501 && !r.message?.method);
    assert.deepEqual(toolReply?.message?.result, {
      success: true,
      contentItems: [{ type: "inputText", text: "Proceed with Option A" }],
    });

    const unknownArgs = { conversation_id: conv, purpose: "implement", contract_ref: c2.contract_ref,
      request_id: "unknown-routing", risk_tier: "complex", prompt: "Unknown dispatch fixture" };
    const unknown = await mcp.toolResponse("codex_turn", unknownArgs);
    assert.equal(unknown.body.code, "DISPATCH_UNKNOWN");
    const resumedUnknown = await mcp.toolResponse("codex_turn", unknownArgs);
    assert.equal(resumedUnknown.body.job_id, unknown.body.job_id);
    assert.equal(resumedUnknown.body.code, "DISPATCH_UNKNOWN");
    const changedTier = await mcp.toolResponse("codex_turn", { ...unknownArgs, risk_tier: "simple" });
    assert.equal(changedTier.body.code, "IDEMPOTENCY_CONFLICT");
    const unknownCompletion = await mcp.toolResponse("codex_session", { conversation_id: conv, action: "update_task", phase: "completed" });
    assert.match(unknownCompletion.body.code, /BUSY/);
    assert.equal(readTrace(traceFile).filter((entry) => entry.direction === "in" && entry.message?.method === "turn/start").length, 5);

    await mcp.close();

    // 5. Standalone Broker survives MCP stdio disconnect without interrupting active turns
    const brokerDir = path.join(fixture, "broker-data");
    const brokerWs = path.join(fixture, "broker-ws");
    const brokerControl = path.join(fixture, "broker-control.jsonl");
    mkdirSync(brokerDir, { recursive: true });
    mkdirSync(brokerWs, { recursive: true });
    writeFileSync(brokerControl, "");
    const socketPath = process.platform === "win32"
      ? "\\\\.\\pipe\\" + path.basename(fixture)
      : path.join(fixture, "broker.sock");

    const prevEnv = {
      CODEX_ORCHESTRATOR_DATA_DIR: process.env.CODEX_ORCHESTRATOR_DATA_DIR,
      PLUGIN_DATA: process.env.PLUGIN_DATA,
      CODEX_APP_SERVER_CMD: process.env.CODEX_APP_SERVER_CMD,
      CODEX_APP_SERVER_ARGS: process.env.CODEX_APP_SERVER_ARGS,
      CODEX_ORCH_MOCK_OPTIONS: process.env.CODEX_ORCH_MOCK_OPTIONS,
    };
    process.env.CODEX_ORCHESTRATOR_DATA_DIR = brokerDir;
    process.env.PLUGIN_DATA = brokerDir;
    process.env.CODEX_APP_SERVER_CMD = process.execPath;
    process.env.CODEX_APP_SERVER_ARGS = JSON.stringify([mockAppServerPath]);
    process.env.CODEX_ORCH_MOCK_OPTIONS = JSON.stringify({
      name: "broker-mock",
      cwd: brokerWs,
      control: brokerControl,
      faults: { "turn/start": "hold" },
    });

    let broker;
    try {
      broker = await startBrokerServer(socketPath);
    } catch (err) {
      if (err?.code !== "EPERM") throw err;
      console.log("  SKIP live Unix-socket broker listen (sandbox EPERM); running in-process broker stream disconnect test");
    }

    try {
      if (broker) {
        const ping = await brokerRequest(socketPath, "ping");
        assert.equal(ping.ok, true);
        if (process.platform !== "win32") {
          await assert.rejects(() => startBrokerServer(socketPath), { code: "BROKER_ALREADY_RUNNING" });
          assert.equal((await brokerRequest(socketPath, "ping")).ok, true);
        }

        const proxyEnv = {
          CODEX_ORCHESTRATOR_DATA_DIR: brokerDir,
          PLUGIN_DATA: brokerDir,
          CODEX_ORCHESTRATOR_BROKER_SOCKET: socketPath,
        };

        // MCP client #1 dispatches an async turn via broker, then disconnects!
        const mcp1 = new McpClient(proxyEnv);
        await mcp1.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "p1", version: "1" }, capabilities: {} });
        mcp1.notify("notifications/initialized");
        const started = await mcp1.callTool("codex_turn", {
          conversation_id: "conv-broker",
          role: "dev",
          cwd: brokerWs,
          prompt: "SURVIVE_MCP_DISCONNECT",
          async: true,
        });
        assert.equal(started.status, "running");
        await mcp1.close(); // Client #1 exits completely!

        // The returned shell command must reach the broker without inheriting its PLUGIN_DATA.
        const background = promisify(exec)(started.waitCommand, { timeout: 5000 });
        // Complete turn in mock app-server while NO MCP stdio process is connected
        appendFileSync(
          brokerControl,
          JSON.stringify({
            action: "complete",
            threadId: started.threadId,
            turnId: started.turnId,
            text: "BROKER_SURVIVED_DISCONNECT",
          }) + "\n"
        );

        const { stdout } = await background;
        assert.equal(JSON.parse(stdout).finalMessage, "BROKER_SURVIVED_DISCONNECT");
        // Fresh MCP client #2 connects to the same broker and reads the completed result
        const mcp2 = new McpClient(proxyEnv);
        try {
          await mcp2.rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "p2", version: "1" }, capabilities: {} });
          mcp2.notify("notifications/initialized");
          const waited = await mcp2.callTool("codex_session", {
            conversation_id: "conv-broker",
            action: "wait",
            job_id: started.job_id,
            timeout_sec: 3,
          });
          assert.equal(waited.status, "completed");
          assert.equal(waited.finalMessage, "BROKER_SURVIVED_DISCONNECT");
        } finally {
          await mcp2.close();
        }
        if (process.platform !== "win32") {
          const privateTestPath = path.join(fixture, "stale-src.sock");
          const stalePath = path.join(fixture, "stale.sock");
          const fixtureServer = createServer();
          await new Promise((resolve, reject) => fixtureServer.once("error", reject).listen(privateTestPath, resolve));
          linkSync(privateTestPath, stalePath);
          await new Promise((resolve) => fixtureServer.close(resolve));
          const recovered = await startBrokerServer(stalePath);
          try {
            assert.equal((await brokerRequest(stalePath, "ping")).ok, true);
            unlinkSync(stalePath);
            const replacement = await startBrokerServer(stalePath);
            try {
              await recovered.close();
              assert.equal((await brokerRequest(stalePath, "ping")).ok, true);
            } finally {
              await replacement.close();
            }
          } finally {
            await recovered.close();
          }
          const foreignPath = path.join(fixture, "foreign.sock");
          writeFileSync(foreignPath, "preserve");
          await assert.rejects(() => startBrokerServer(foreignPath), { code: "BROKER_ENDPOINT_UNVERIFIED" });
          assert.equal(readFileSync(foreignPath, "utf8"), "preserve");
        }
      } else {
        // In-process Duplex pair fallback verifying broker RPC framing + disconnect survival
        const { Duplex } = await import("node:stream");
        const { CodexAppServerClient } = await import("../dist/app-server-client.js");
        const { attachBrokerStream } = await import("../dist/broker.js");
        const brokerClient = new CodexAppServerClient();
        const makePair = () => {
          const clientSide = new Duplex({ read() {}, write(chunk, _enc, cb) { serverSide.push(chunk); cb(); } });
          const serverSide = new Duplex({ read() {}, write(chunk, _enc, cb) { clientSide.push(chunk); cb(); } });
          attachBrokerStream(serverSide, brokerClient);
          const rpc = (method, params = {}) =>
            new Promise((resolve) => {
              const id = Math.floor(Math.random() * 1e9);
              let buf = "";
              const onData = (chunk) => {
                buf += chunk.toString("utf8");
                const idx = buf.indexOf("\n");
                if (idx >= 0) {
                  clientSide.off("data", onData);
                  resolve(JSON.parse(buf.slice(0, idx)).result);
                }
              };
              clientSide.on("data", onData);
              clientSide.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
            });
          return { clientSide, serverSide, rpc };
        };
        try {
          const conn1 = makePair();
          assert.equal((await conn1.rpc("ping")).ok, true);
          const dispatched = await conn1.rpc("tools/call", {
            name: "codex_turn",
            arguments: { conversation_id: "conv-broker", role: "dev", cwd: brokerWs, prompt: "SURVIVE_STREAM_DISCONNECT", async: true },
          });
          assert.equal(dispatched.isError, false);
          assert.equal(dispatched.body.status, "running");
          conn1.clientSide.destroy();
          conn1.serverSide.destroy();

          appendFileSync(
            brokerControl,
            JSON.stringify({
              action: "complete",
              threadId: dispatched.body.threadId,
              turnId: dispatched.body.turnId,
              text: "BROKER_SURVIVED_STREAM_DISCONNECT",
            }) + "\n"
          );

          const conn2 = makePair();
          const waited = await conn2.rpc("tools/call", {
            name: "codex_session",
            arguments: { conversation_id: "conv-broker", action: "wait", job_id: dispatched.body.job_id, timeout_sec: 3 },
          });
          assert.equal(waited.isError, false);
          assert.equal(waited.body.status, "completed");
          assert.equal(waited.body.finalMessage, "BROKER_SURVIVED_STREAM_DISCONNECT");
          conn2.clientSide.destroy();
          conn2.serverSide.destroy();
        } finally {
          await brokerClient.shutdown();
        }
      }
    } finally {
      await broker?.close();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    console.log("SUITE 6 (Stage C Multi-Task, Adaptive Routing, Dynamic Handoff & Broker): PASS");
  } finally {
    await mcp.close().catch(() => {});
    rmSync(fixture, { recursive: true, force: true });
  }
}

if (path.resolve(process.argv[1] || "") === path.resolve(fileURLToPath(import.meta.url))) {
  const { McpClient } = await import("./test-e2e.mjs");
  await runStageCTests(McpClient);
}
