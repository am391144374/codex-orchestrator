import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, readFileSync } from "node:fs";
import { Socket } from "node:net";
import readline from "node:readline";

const options = JSON.parse(process.env.CODEX_ORCH_MOCK_OPTIONS || "{}");
const { name = "mock", transcript, control, faults = {}, cwd, threads: seedThreads = {} } = options;
// The EOF fixture wires a separately closable OS pipe to the transport's stdout.
const stdout = options.stdoutFd ? new Socket({ fd: options.stdoutFd, readable: false, writable: true }) : process.stdout;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const threads = new Map(Object.entries(seedThreads));
const turns = new Map();
const pending = new Map();
const barriers = new Map();
const occurrences = new Map();
let threadSeq = 0;
let turnSeq = 0;
let controlCursor = control ? readFileSync(control, "utf8").split("\n").length - 1 : 0;

function trace(direction, message) {
  if (transcript) appendFileSync(transcript, JSON.stringify({ direction, message, pid: process.pid }) + "\n");
}

function send(...messages) {
  for (const message of messages) trace("out", message);
  stdout.write(messages.map((message) => JSON.stringify(message) + "\n").join(""));
}

function raw(line) {
  trace("raw", line);
  stdout.write(line + "\n");
}

const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });
const error = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, data } });
const event = (method, params) => ({ jsonrpc: "2.0", method, params });

function turnValue(turn, status = "inProgress", items = []) {
  return {
    id: turn.turnId,
    rootTurnId: null,
    items,
    itemsView: "full",
    status,
    error: null,
    startedAt: null,
    completedAt: null,
    durationMs: null,
  };
}

function itemEvent(turn, item, method = "item/completed") {
  return event(method, { threadId: turn.threadId, turnId: turn.turnId, item, completedAtMs: Date.now() });
}

function agentMessage(turn, text) {
  return {
    type: "agentMessage",
    id: `${turn.turnId}-message`,
    text,
    phase: "final_answer",
    moderation: null,
    memoryCitation: null,
    delivery: null,
    questions: null,
  };
}

function usageEvent(turn, inputTokens, cachedInputTokens, outputTokens) {
  const last = {
    inputTokens, cachedInputTokens, outputTokens, cacheWriteInputTokens: 0, reasoningOutputTokens: 0,
    totalTokens: inputTokens + outputTokens,
  };
  return event("thread/tokenUsage/updated", {
    threadId: turn.threadId, turnId: turn.turnId,
    tokenUsage: { last, total: last, modelContextWindow: 475000 },
  });
}

function complete(turn, { text = turn.text, status = "completed", items = [], usage, snapshot = false } = {}) {
  turn.active = false;
  const captured = text === null ? items : [agentMessage(turn, text), ...items];
  return [
    ...(snapshot ? [] : captured.map((item) => itemEvent(turn, item))),
    ...(usage ? [usageEvent(turn, ...usage)] : []),
    event("turn/completed", { threadId: turn.threadId, turn: turnValue(turn, status, snapshot ? captured : []) }),
  ];
}

function threadValue(id, overrides = {}) {
  const slot = threads.get(id) || {};
  const root = overrides.cwd || slot.cwd || cwd || process.cwd();
  const model = overrides.model || slot.model || "gpt-6.2-sol";
  const sandbox = overrides.sandbox || slot.sandbox || "danger-full-access";
  const approvalPolicy = overrides.approvalPolicy || slot.approvalPolicy || "untrusted";
  const reasoningEffort = overrides.config?.model_reasoning_effort || slot.reasoningEffort || "xhigh";
  const status = slot.status || ([...turns.values()].some((turn) => turn.threadId === id && turn.active)
    ? { type: "active", activeFlags: [] }
    : { type: "idle" });
  const sandboxType = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
  return {
    thread: { id, cwd: root, model, reasoningEffort, status, turns: [], ephemeral: false },
    cwd: root, model, reasoningEffort, approvalPolicy,
    sandbox: { type: sandboxType[sandbox], ...(sandbox === "workspace-write" && { writableRoots: [root] }) },
    activePermissionProfile: null, modelProvider: "openai", serviceTier: overrides.serviceTier ?? slot.serviceTier ?? null, runtimeWorkspaceRoots: [],
  };
}

function approval(turn, id, command, reply, extra = {}) {
  request(turn, id, "item/commandExecution/requestApproval", {
    itemId: `command-${id}`, kind: "command", command, cwd: threadValue(turn.threadId).cwd,
    availableDecisions: ["accept", "acceptForSession", "decline", "cancel"], ...extra,
  }, reply);
}

function request(turn, id, method, params, reply) {
  pending.set(id, { turn, reply });
  send({ ...event(method, { threadId: turn.threadId, turnId: turn.turnId, ...params }), id });
}

function question(turn, id, label, reply) {
  request(turn, id, "item/tool/requestUserInput", {
    itemId: `question-${label}`, isBlocking: true, autoResolutionMs: null,
    questions: [{
      id: label, header: label, question: "请选择实施方案", isOther: true, isSecret: false,
      options: [{ label: "方案 A", description: "兼容层" }, { label: "方案 B", description: "彻底重构" }],
    }],
  }, reply);
}

function resolved(threadId, requestId) {
  pending.delete(requestId);
  send(event("serverRequest/resolved", { threadId, requestId }));
}

function startTurn({ id, method, params }, mode) {
  const review = method === "review/start";
  const turn = {
    threadId: params.threadId, turnId: `${name}-${process.pid}-turn-${++turnSeq}`, active: true,
    text: review ? null : params.input[0].text,
  };
  turns.set(turn.turnId, turn);
  const started = () => event("turn/started", { threadId: turn.threadId, turn: turnValue(turn) });
  const response = result(id, { turn: turnValue(turn), ...(review && { reviewThreadId: turn.threadId }) });

  if (mode === "early" || mode === "earlySameChunk") {
    const messages = [started(), ...complete(turn)];
    if (mode === "earlySameChunk") send(...messages, response);
    else {
      send(...messages);
      setTimeout(() => send(response), 25);
    }
    return;
  }
  if (mode === "earlyOverflow") {
    for (let i = 0; i < 128; i++) {
      send(itemEvent(turn, { ...agentMessage(turn, `early-${i}`), id: `early-${i}` }));
    }
    send(response, ...complete(turn));
    return;
  }
  if (mode === "earlyContradiction") {
    const wrong = { ...turn, turnId: turn.turnId + "-unrelated" };
    send(started(), ...complete(wrong, { text: "WRONG_TURN" }),
      result(id, { ...response.result, turn: turnValue({ ...turn, turnId: turn.turnId + "-conflict" }) }));
    return;
  }
  if (mode === "wrongReviewThread") {
    response.result.reviewThreadId = turn.threadId + "-unrelated";
  }
  send(response);
  // Keep the happy path separate from the deliberate same-chunk race.
  setTimeout(() => {
    send(started());
    if (mode === "hold" || mode === "wrongReviewThread") return;
    if (review) {
      const items = [
        { type: "enteredReviewMode", id: "review-entered", review: "uncommitted changes" },
        { type: "exitedReviewMode", id: "review-exited", review: options.reviewText ?? "NATIVE_REVIEW_OUTPUT" },
      ];
      send(itemEvent(turn, items[0], "item/started"));
      const output = mode === "noReviewOutput" ? items.slice(0, 1) : items;
      send(...complete(turn, { items: output, snapshot: mode === "snapshotReview" }));
    } else if (turn.text.includes("TRIGGER_APPROVAL_FLOW")) {
      approval(turn, 9001, "npm test", () => {
        approval(turn, 9002, "git push origin main --force", (reply) => {
          send(...complete(turn, { text: `HIGH_RISK_DECISION:${reply?.decision}`, usage: [1000, 0, 50] }));
        });
      });
    } else if (turn.text.includes("TRIGGER_USER_INPUT")) {
      question(turn, 9003, "plan_choice", (reply) => {
        const selected = reply?.answers?.plan_choice?.answers?.[0] || "NONE";
        send(...complete(turn, { text: `USER_SELECTED:${selected}`, usage: [1200, 960, 40] }));
      });
    } else if (turn.text.includes("TRIGGER_FAILED_TURN")) {
      send(...complete(turn, { text: "failed fixture", status: "failed" }));
    } else if (turn.text.includes("TRIGGER_SLOW_TURN")) {
      setTimeout(() => send(...complete(turn, { text: "SLOW_TURN_DONE", usage: [1500, 1200, 60] })), options.slowTurnMs ?? 1500);
    } else {
      send(...complete(turn, { items: options.commandEvidence ? [{
        type: "commandExecution", id: turn.turnId + "-cmd", command: options.commandEvidence, exitCode: 0, status: "completed",
      }] : [] }));
    }
  }, 25);
}

function dispatch(message, mode) {
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      send(result(id, { userAgent: "codex-orchestrator/0.177.3 (mock) test (codex-orchestrator; 0.1.1)", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" }));
      break;
    case "initialized":
      break;
    case "model/list": {
      const data = ["gpt-6.2-sol", "gpt-6.2-astra"].map((model, index) => ({
        id: model, model, displayName: model, hidden: false, isDefault: index === 0,
        serviceTiers: (index ? ["priority"] : ["priority", "ultrafast"]).map(id => ({ id, name:id, description:id })),
        defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra",
          ...(index ? ["persistent"] : [])].map(reasoningEffort => ({ reasoningEffort, description:reasoningEffort })),
        upgrade: null, upgradeInfo: null,
      }));
      if (mode === "paginated") {
        if (!params?.cursor) send(result(id, { data: [data[0]], nextCursor: "page-2" }));
        else if (params.cursor === "page-2") send(result(id, { data: [data[1]], nextCursor: null }));
        else send(error(id, -32602, "Unknown cursor"));
      } else {
        send(result(id, { data, nextCursor: null }));
      }
      break;
    }
    case "thread/start": {
      const threadId = `${name}-${process.pid}-thread-${++threadSeq}`;
      threads.set(threadId, { ...params, reasoningEffort: params.config?.model_reasoning_effort });
      send(result(id, threadValue(threadId)));
      break;
    }
    case "thread/read": {
      const thread = threadValue(params.threadId).thread;
      if (params.includeTurns) {
        thread.turns = [...turns.values()].filter((turn) => turn.threadId === thread.id)
          .map((turn) => turnValue(turn, turn.active ? "inProgress" : "completed"));
      }
      send(result(id, { thread, readState: null }));
      break;
    }
    case "thread/resume": {
      const response = threadValue(params.threadId, params);
      if (mode === "missingStatus") delete response.thread.status;
      send(result(id, response));
      break;
    }
    case "thread/fork": {
      const forkId = "01900000-0000-7000-8000-" + randomBytes(6).toString("hex");
      threads.set(forkId, { ...threads.get(params.threadId) });
      const response = threadValue(forkId);
      response.thread.forkedFromId = params.threadId;
      send(result(id, response));
      break;
    }
    case "turn/start":
    case "review/start":
      startTurn(message, mode);
      break;
    case "turn/steer": {
      const turn = turns.get(params.expectedTurnId);
      if (mode === "unsupported") send(error(id, -32601, "Unknown method turn/steer"));
      else if (mode === "stale" || !turn?.active || turn.threadId !== params.threadId) {
        send(error(id, -32602, "Expected turn is not active", { expectedTurnId: params.expectedTurnId }));
      } else send(result(id, { turnId: turn.turnId }));
      break;
    }
    case "turn/interrupt": {
      const turn = turns.get(params.turnId);
      if (mode === "reject") {
        send(error(id, -32602, "Fixture rejected interrupt"));
      } else if (mode === "race") {
        if (turn?.active) send(...complete(turn));
        setTimeout(() => send(result(id, {})), 25);
      } else {
        send(result(id, {}));
        if (turn?.active && mode !== "ackOnly") send(...complete(turn, { text: null, status: "interrupted" }));
      }
      break;
    }
    default:
      send(error(id, -32601, `Unknown method ${method}`));
  }
}

function receive(message) {
  trace("in", message);
  if (message.method === undefined) {
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (entry) {
      resolved(entry.turn.threadId, message.id);
      entry.reply?.(message.result);
    }
    return;
  }
  const method = message.method;
  const count = (occurrences.get(method) || 0) + 1;
  occurrences.set(method, count);
  const rule = faults[method];
  const mode = Array.isArray(rule) ? rule[count - 1] : rule;
  const label = `${method}#${count}`;
  if (mode === "barrier") {
    barriers.set(label, message);
    trace("barrier", label);
  } else if (mode === "drop" || (mode === "dropFirstGeneration" &&
      readFileSync(transcript, "utf8").split("\n").filter((line) => line.includes('"direction":"ready"')).length === 1)) {
    trace("drop", label);
  } else if (mode === "crash") {
    process.kill(process.pid, "SIGKILL");
  } else if (mode === "exit") {
    process.exit(42);
  } else if (mode === "breakStdin") {
    process.stdin.once("close", () => {
      // Node can leave inherited descriptors open after destroying the stream.
      try {
        closeSync(0);
      } catch (error) {
        if (error.code !== "EBADF") throw error;
      }
      trace("fault", "stdin closed");
    });
    process.stdin.destroy();
    // Keep the process alive long enough for the client's next write to hit the closed pipe.
    setTimeout(() => process.exit(42), 1500);
  } else if (mode === "pauseStdin") {
    dispatch(message);
    rl.pause();
    trace("fault", "stdin paused");
  } else {
    if (mode === "malformed") {
      raw("{bad JSON");
      raw("null");
    }
    dispatch(message, mode);
  }
}

function applyControl(command) {
  const { action, label, mode, threadId, turnId, requestId } = command;
  if (action === "release") {
    const message = barriers.get(label);
    if (!message) throw new Error(`No barrier named ${label}`);
    barriers.delete(label);
    dispatch(message, mode);
  } else if (action === "complete") {
    const turn = turns.get(turnId);
    if (!turn) throw new Error(`No turn named ${turnId}`);
    send(...complete(turn, command));
  } else if (action === "completeAndExit") {
    const turn = turns.get(turnId);
    if (!turn) throw new Error(`No turn named ${turnId}`);
    send(...complete(turn, command));
    stdout.write("", () => process.exit(0));
  } else if (action === "stdoutEof") {
    if (!options.stdoutFd) throw new Error("stdoutEof requires a dedicated protocol pipe");
    // Close the writer but keep stdin and the control loop alive until the transport stops us.
    stdout.end(() => stdout.destroy());
  } else if (action === "resolve") {
    resolved(threadId, requestId);
  } else if (action === "question") {
    const turn = turns.get(turnId);
    const ask = () => question(turn, requestId, label);
    if (mode === "prePark") resolved(turn.threadId, requestId);
    ask();
  } else if (action === "approval") {
    const turn = turns.get(turnId);
    if (!turn) throw new Error(`No turn named ${turnId}`);
    approval(turn, requestId, command.command, undefined, command.extra);
  } else if (action === "frames") {
    send(...command.messages);
  } else if (action === "raw") {
    raw(command.line);
  } else if (action === "resumeStdin") {
    rl.resume();
  } else if (action === "exit") {
    process.exit(command.code ?? 42);
  } else {
    throw new Error(`Unknown control action ${action}`);
  }
  trace("control", command);
}

function pollControl(apply) {
  const lines = readFileSync(control, "utf8").split("\n");
  for (; controlCursor < lines.length - 1; controlCursor++) {
    if (lines[controlCursor]) apply(JSON.parse(lines[controlCursor]));
  }
}

const poll = control && setInterval(() => pollControl(applyControl), 10);
rl.on("line", (line) => {
  if (line.trim()) receive(JSON.parse(line));
});
rl.on("close", () => clearInterval(poll));
trace("ready", name);
