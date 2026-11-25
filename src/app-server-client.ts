import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import readline from "node:readline";
import {
  type ApprovalPolicy,
  clampTurnTimeoutSec,
  getOrCreateConversation,
  isHighRiskCommand,
  loadConfig,
  loadState,
  type OrchestratorConfig,
  type PendingInteractionSummary,
  type RoleConfig,
  type RoleSlot,
  type SandboxMode,
  saveState,
  type TokenUsageSnapshot,
} from "./config.js";
import type { ApplyPatchApprovalParams } from "./protocol/ApplyPatchApprovalParams.js";
import type { ExecCommandApprovalParams } from "./protocol/ExecCommandApprovalParams.js";
import type { CommandExecutionRequestApprovalParams } from "./protocol/v2/CommandExecutionRequestApprovalParams.js";
import type { FileChangeRequestApprovalParams } from "./protocol/v2/FileChangeRequestApprovalParams.js";
import type { ItemCompletedNotification } from "./protocol/v2/ItemCompletedNotification.js";
import type { McpServerElicitationRequestParams } from "./protocol/v2/McpServerElicitationRequestParams.js";
import type { ModelListResponse } from "./protocol/v2/ModelListResponse.js";
import type { PermissionsRequestApprovalParams } from "./protocol/v2/PermissionsRequestApprovalParams.js";
import type { ReviewStartParams } from "./protocol/v2/ReviewStartParams.js";
import type { ReviewStartResponse } from "./protocol/v2/ReviewStartResponse.js";
import type { ReviewTarget } from "./protocol/v2/ReviewTarget.js";
import type { ThreadForkParams } from "./protocol/v2/ThreadForkParams.js";
import type { ThreadForkResponse } from "./protocol/v2/ThreadForkResponse.js";
import type { ThreadResumeParams } from "./protocol/v2/ThreadResumeParams.js";
import type { ThreadResumeResponse } from "./protocol/v2/ThreadResumeResponse.js";
import type { ThreadStartParams } from "./protocol/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./protocol/v2/ThreadStartResponse.js";
import type { ThreadTokenUsageUpdatedNotification } from "./protocol/v2/ThreadTokenUsageUpdatedNotification.js";
import type { ToolRequestUserInputParams } from "./protocol/v2/ToolRequestUserInputParams.js";
import type { TurnCompletedNotification } from "./protocol/v2/TurnCompletedNotification.js";
import type { TurnInterruptParams } from "./protocol/v2/TurnInterruptParams.js";
import type { TurnStartParams } from "./protocol/v2/TurnStartParams.js";
import type { TurnStartResponse } from "./protocol/v2/TurnStartResponse.js";

type JsonRpcId = number | string;

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface PendingServerInteraction {
  interactionId: string;
  rpcId: JsonRpcId;
  method: string;
  threadId: string;
  turnId: string;
  kind: PendingInteractionSummary["kind"];
  summary: string;
  payload: unknown;
}

interface TurnTracker {
  threadId: string;
  turnId: string;
  conversationId: string;
  role: string;
  agentMessages: string[];
  fileChanges: Array<{ path: string; kind: unknown }>;
  commands: Array<{ command: string; exitCode: number | null; status: string }>;
  autoApprovedCount: number;
  compacted: boolean;
  tokenUsage: TokenUsageSnapshot | null;
  completed: boolean;
  persisted: boolean;
  turnStatus?: string;
  turnError?: unknown;
  recentProgress: string[];
  waiters: Set<() => void>;
}

export interface TurnExecutionResult {
  status: "completed" | "awaiting_interaction" | "running" | "failed" | "interrupted";
  conversationId: string;
  role: string;
  threadId: string;
  turnId: string;
  model: string;
  reasoningEffort: string | null;
  finalMessage: string;
  fileChanges: Array<{ path: string; kind: unknown }>;
  fileChangesTotal?: number;
  commandsRun: Array<{ command: string; exitCode: number | null; status: string }>;
  commandsRunTotal?: number;
  autoApprovedCount: number;
  compacted: boolean;
  usage: TokenUsageSnapshot | null;
  effectiveTimeoutSec?: number;
  interaction?: PendingInteractionSummary;
  recentProgress?: string[];
  error?: unknown;
}

function buildUsageSnapshot(notif: ThreadTokenUsageUpdatedNotification): TokenUsageSnapshot {
  const last = notif.tokenUsage.last;
  const inputTokens = Number(last.inputTokens || 0);
  const cachedInputTokens = Number(last.cachedInputTokens || 0);
  const cacheHitRatePct =
    inputTokens > 0 ? Math.round((cachedInputTokens / inputTokens) * 1000) / 10 : 0;
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens: Number(last.cacheWriteInputTokens || 0),
    outputTokens: Number(last.outputTokens || 0),
    reasoningOutputTokens: Number(last.reasoningOutputTokens || 0),
    totalTokens: Number(last.totalTokens || 0),
    cacheHitRatePct,
    modelContextWindow: notif.tokenUsage.modelContextWindow ?? null,
  };
}

export class CodexAppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextRpcId = 1;
  private nextInteractionSeq = 1;
  private pendingRpc = new Map<JsonRpcId, PendingRpcCall>();
  private loadedThreads = new Set<string>();
  private threadToContext = new Map<string, { conversationId: string; role: string }>();
  private activeTurns = new Map<string, TurnTracker>();
  private pendingInteractions = new Map<string, PendingServerInteraction>();

  private spawnChild(config: OrchestratorConfig): ChildProcessWithoutNullStreams {
    const cmd = process.env.CODEX_APP_SERVER_CMD || config.codexBin || "/usr/local/bin/codex";
    let args = ["app-server", "--listen", "stdio://"];
    if (process.env.CODEX_APP_SERVER_ARGS) {
      try {
        const parsed = JSON.parse(process.env.CODEX_APP_SERVER_ARGS);
        if (Array.isArray(parsed)) args = parsed.map(String);
      } catch {
        // Fallback to default args
      }
    }
    return spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
  }

  public async ensureStarted(): Promise<void> {
    if (this.child && !this.child.killed && this.startPromise) {
      return this.startPromise;
    }
    const config = loadConfig();
    this.startPromise = (async () => {
      const child = this.spawnChild(config);
      this.child = child;
      this.loadedThreads.clear();

      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim();
        if (text) {
          process.stderr.write(`[codex-app-server] ${text}\n`);
        }
      });

      child.on("exit", (code, signal) => {
        process.stderr.write(`[codex-app-server] exited code=${code} signal=${signal}\n`);
        const err = new Error(`codex app-server exited (code=${code}, signal=${signal})`);
        for (const call of this.pendingRpc.values()) {
          call.reject(err);
        }
        this.pendingRpc.clear();
        this.loadedThreads.clear();
        this.child = null;
        this.startPromise = null;
        for (const tracker of this.activeTurns.values()) {
          if (!tracker.completed) {
            tracker.completed = true;
            tracker.turnStatus = "failed";
            tracker.turnError = { message: err.message };
            this.notifyWaiters(tracker);
          }
        }
      });

      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => this.handleLine(line));

      await this.sendRpc("initialize", {
        clientInfo: { name: "codex-orchestrator", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.sendNotify("initialized", {});
    })();

    return this.startPromise;
  }

  public async shutdown(): Promise<void> {
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    this.child = null;
    this.startPromise = null;
  }

  private writeMessage(payload: unknown): void {
    if (!this.child || this.child.killed) {
      throw new Error("codex app-server process is not running");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  private sendRpc<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = this.nextRpcId++;
    return new Promise<T>((resolve, reject) => {
      this.pendingRpc.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotify(method: string, params: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private sendResponse(id: JsonRpcId, result: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", id, result });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      process.stderr.write(`[codex-orchestrator] non-JSON stdout from app-server: ${trimmed}\n`);
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      const id = msg.id as JsonRpcId;
      const pending = this.pendingRpc.get(id);
      if (pending) {
        this.pendingRpc.delete(id);
        if (msg.error) {
          pending.reject(new Error(JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    if (hasId && hasMethod) {
      this.handleServerRequest(msg.id as JsonRpcId, msg.method as string, msg.params);
      return;
    }

    if (hasMethod) {
      this.handleNotification(msg.method as string, msg.params);
    }
  }

  private notifyWaiters(tracker: TurnTracker): void {
    for (const wake of tracker.waiters) {
      wake();
    }
  }

  private findTracker(
    threadId?: string | null,
    turnId?: string | null,
    includeCompleted = false
  ): TurnTracker | undefined {
    if (threadId && turnId) {
      const exact = this.activeTurns.get(`${threadId}:${turnId}`);
      if (exact) return exact;
    }
    if (threadId) {
      let completedFallback: TurnTracker | undefined;
      for (const tracker of this.activeTurns.values()) {
        if (tracker.threadId !== threadId) continue;
        if (!tracker.completed) return tracker;
        if (includeCompleted) completedFallback = tracker;
      }
      return completedFallback;
    }
    return undefined;
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === "item/completed") {
      const notif = params as ItemCompletedNotification;
      const tracker = this.findTracker(notif.threadId, notif.turnId);
      if (!tracker) return;
      const item = notif.item;
      if (item.type === "agentMessage" && item.text) {
        tracker.agentMessages.push(item.text);
      } else if (item.type === "fileChange") {
        for (const ch of item.changes || []) {
          tracker.fileChanges.push({ path: ch.path, kind: ch.kind });
        }
        tracker.recentProgress.push(`fileChange (${(item.changes || []).length} files)`);
      } else if (item.type === "commandExecution") {
        tracker.commands.push({
          command: item.command,
          exitCode: item.exitCode ?? null,
          status: String(item.status),
        });
        tracker.recentProgress.push(`cmd[${item.status}]: ${item.command}`);
      }
      if (tracker.recentProgress.length > 15) {
        tracker.recentProgress.shift();
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const notif = params as ThreadTokenUsageUpdatedNotification;
      const tracker = this.findTracker(notif.threadId, notif.turnId);
      if (tracker) {
        tracker.tokenUsage = buildUsageSnapshot(notif);
      }
      return;
    }

    if (method === "thread/compacted") {
      const notif = params as { threadId?: string; turnId?: string };
      const tracker = this.findTracker(notif.threadId, notif.turnId);
      if (tracker) {
        tracker.compacted = true;
      }
      return;
    }

    if (method === "turn/completed") {
      const notif = params as TurnCompletedNotification;
      const tracker = this.findTracker(notif.threadId, notif.turn?.id);
      if (!tracker) return;
      tracker.completed = true;
      tracker.turnStatus = String(notif.turn?.status || "completed");
      tracker.turnError = notif.turn?.error ?? null;
      this.persistTrackerOutcome(tracker);
      this.notifyWaiters(tracker);
    }
  }

  private handleServerRequest(rpcId: JsonRpcId, method: string, params: unknown): void {
    const config = loadConfig();

    if (method === "item/commandExecution/requestApproval") {
      const p = params as CommandExecutionRequestApprovalParams;
      const risk = isHighRiskCommand(p.command, config.highRiskCommandPatterns);
      if (config.autoApproveNonHighRisk && !risk.highRisk && p.kind !== "humanCommand") {
        this.sendResponse(rpcId, { decision: "accept" });
        const tracker = this.findTracker(p.threadId, p.turnId);
        if (tracker) {
          tracker.autoApprovedCount += 1;
          tracker.recentProgress.push(`auto-approved cmd: ${p.command || "(unknown)"}`);
        }
        return;
      }
      this.parkInteraction({
        rpcId,
        method,
        threadId: p.threadId,
        turnId: p.turnId,
        kind: "command_approval",
        summary: `Command approval required${risk.highRisk ? " [HIGH RISK]" : ""}: ${p.command || "(no command text)"}`,
        payload: {
          command: p.command ?? null,
          cwd: p.cwd ?? null,
          reason: p.reason ?? null,
          kind: p.kind,
          highRiskMatched: risk.matchedPattern ?? null,
          availableDecisions: p.availableDecisions ?? ["accept", "acceptForSession", "decline", "cancel"],
        },
      });
      return;
    }

    if (method === "execCommandApproval") {
      const p = params as ExecCommandApprovalParams;
      const cmdStr = Array.isArray(p.command) ? p.command.join(" ") : "";
      const risk = isHighRiskCommand(cmdStr, config.highRiskCommandPatterns);
      if (config.autoApproveNonHighRisk && !risk.highRisk) {
        this.sendResponse(rpcId, { decision: "approved" });
        const tracker = this.findTracker(p.conversationId, null);
        if (tracker) tracker.autoApprovedCount += 1;
        return;
      }
      this.parkInteraction({
        rpcId,
        method,
        threadId: p.conversationId,
        turnId: "",
        kind: "command_approval",
        summary: `Legacy command approval required: ${cmdStr}`,
        payload: { command: cmdStr, cwd: p.cwd, reason: p.reason ?? null },
      });
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      const p = params as FileChangeRequestApprovalParams;
      if (config.autoApproveNonHighRisk && !p.grantRoot) {
        this.sendResponse(rpcId, { decision: "accept" });
        const tracker = this.findTracker(p.threadId, p.turnId);
        if (tracker) tracker.autoApprovedCount += 1;
        return;
      }
      this.parkInteraction({
        rpcId,
        method,
        threadId: p.threadId,
        turnId: p.turnId,
        kind: "file_approval",
        summary: `File change approval required${p.grantRoot ? ` (grantRoot: ${p.grantRoot})` : ""}`,
        payload: { itemId: p.itemId, reason: p.reason ?? null, grantRoot: p.grantRoot ?? null },
      });
      return;
    }

    if (method === "applyPatchApproval") {
      const p = params as ApplyPatchApprovalParams;
      if (config.autoApproveNonHighRisk && !p.grantRoot) {
        this.sendResponse(rpcId, { decision: "approved" });
        return;
      }
      this.parkInteraction({
        rpcId,
        method,
        threadId: p.conversationId,
        turnId: "",
        kind: "file_approval",
        summary: `Patch approval required${p.grantRoot ? ` (grantRoot: ${p.grantRoot})` : ""}`,
        payload: { reason: p.reason ?? null, grantRoot: p.grantRoot ?? null },
      });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      const p = params as ToolRequestUserInputParams;
      this.parkInteraction({
        rpcId,
        method,
        threadId: p.threadId,
        turnId: p.turnId,
        kind: "user_input",
        summary: `Codex asks user input (${p.questions.length} question(s)): ${p.questions.map((q) => q.header || q.question).join("; ")}`,
        payload: {
          isBlocking: p.isBlocking,
          itemId: p.itemId,
          questions: p.questions,
        },
      });
      return;
    }

    if (method === "item/permissions/requestApproval") {
      const p = params as PermissionsRequestApprovalParams;
      this.parkInteraction({
        rpcId,
        method,
        threadId: p.threadId,
        turnId: p.turnId,
        kind: "permissions_approval",
        summary: `Extra permissions requested: ${p.reason || JSON.stringify(p.permissions)}`,
        payload: {
          cwd: p.cwd,
          reason: p.reason,
          permissions: p.permissions,
        },
      });
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      const p = params as McpServerElicitationRequestParams;
      this.parkInteraction({
        rpcId,
        method,
        threadId: p.threadId,
        turnId: p.turnId || "",
        kind: "elicitation",
        summary: `MCP elicitation from ${p.serverName}: ${"message" in p ? p.message : p.title}`,
        payload: p,
      });
      return;
    }

    // Fallback: reject unsupported interactive server requests rather than hanging forever.
    this.writeMessage({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Unsupported server request method: ${method}` },
    });
  }

  private parkInteraction(input: {
    rpcId: JsonRpcId;
    method: string;
    threadId: string;
    turnId: string;
    kind: PendingInteractionSummary["kind"];
    summary: string;
    payload: unknown;
  }): void {
    const interactionId = `int_${Date.now()}_${this.nextInteractionSeq++}`;
    const ctx = this.threadToContext.get(input.threadId);
    const tracker = this.findTracker(input.threadId, input.turnId);
    const conversationId = ctx?.conversationId || tracker?.conversationId || "";
    const role = ctx?.role || tracker?.role || "dev";

    const entry: PendingServerInteraction = {
      interactionId,
      rpcId: input.rpcId,
      method: input.method,
      threadId: input.threadId,
      turnId: input.turnId,
      kind: input.kind,
      summary: input.summary,
      payload: input.payload,
    };
    this.pendingInteractions.set(interactionId, entry);

    if (conversationId) {
      const state = loadState();
      const conv = getOrCreateConversation(state, conversationId);
      conv.pendingInteractions = conv.pendingInteractions.filter(
        (item) => item.interactionId !== interactionId
      );
      conv.pendingInteractions.push({
        interactionId,
        threadId: input.threadId,
        turnId: input.turnId,
        role,
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        ownerPid: process.pid,
        createdAt: new Date().toISOString(),
      });
      conv.updatedAt = new Date().toISOString();
      saveState(state);
    }

    if (tracker) {
      this.notifyWaiters(tracker);
    }
  }

  private resolveRoleConfig(config: OrchestratorConfig, role: string): RoleConfig {
    const found = config.roles[role];
    if (!found) {
      throw new Error(
        `Unknown role "${role}". Available roles: ${Object.keys(config.roles).join(", ")}`
      );
    }
    return found;
  }

  private async ensureRoleThread(
    conversationId: string,
    role: string,
    cwdInput?: string
  ): Promise<RoleSlot> {
    await this.ensureStarted();
    const config = loadConfig();
    const roleCfg = this.resolveRoleConfig(config, role);
    const state = loadState();
    const conv = getOrCreateConversation(state, conversationId);
    const existing = conv.roles[role];
    const effectiveCwd = cwdInput || existing?.cwd || conv.cwd || process.cwd();

    if (existing) {
      this.threadToContext.set(existing.threadId, { conversationId, role });
      if (!this.loadedThreads.has(existing.threadId)) {
        const resumeParams: ThreadResumeParams = {
          threadId: existing.threadId,
        };
        await this.sendRpc("thread/resume", resumeParams);
        this.loadedThreads.add(existing.threadId);
      }
      return existing;
    }

    const startParams: ThreadStartParams = {
      model: roleCfg.model,
      cwd: effectiveCwd,
      sandbox: roleCfg.sandbox,
      approvalPolicy: roleCfg.approvalPolicy,
      ephemeral: false,
      config: roleCfg.reasoningEffort
        ? { model_reasoning_effort: roleCfg.reasoningEffort }
        : undefined,
    };
    const started = await this.sendRpc<ThreadStartResponse>("thread/start", startParams);
    const threadId = started.thread.id;
    this.loadedThreads.add(threadId);
    this.threadToContext.set(threadId, { conversationId, role });

    const slot: RoleSlot = {
      role,
      threadId,
      model: started.model || roleCfg.model,
      reasoningEffort: started.reasoningEffort ?? roleCfg.reasoningEffort ?? null,
      sandbox: roleCfg.sandbox,
      approvalPolicy: roleCfg.approvalPolicy,
      cwd: started.cwd || effectiveCwd,
      turnCount: 0,
      compactedCount: 0,
      lastUsage: null,
      totalInputTokens: 0,
      totalCachedInputTokens: 0,
      totalOutputTokens: 0,
      updatedAt: new Date().toISOString(),
    };
    conv.cwd = conv.cwd || slot.cwd;
    conv.roles[role] = slot;
    conv.updatedAt = new Date().toISOString();
    saveState(state);
    return slot;
  }

  private createTracker(conversationId: string, role: string, threadId: string, turnId: string): TurnTracker {
    // Drop any older uncollected completed trackers for this thread when starting a new turn.
    for (const [key, existing] of this.activeTurns.entries()) {
      if (existing.threadId === threadId && existing.completed) {
        this.activeTurns.delete(key);
      }
    }
    const tracker: TurnTracker = {
      threadId,
      turnId,
      conversationId,
      role,
      agentMessages: [],
      fileChanges: [],
      commands: [],
      autoApprovedCount: 0,
      compacted: false,
      tokenUsage: null,
      completed: false,
      persisted: false,
      recentProgress: [],
      waiters: new Set(),
    };
    this.activeTurns.set(`${threadId}:${turnId}`, tracker);
    return tracker;
  }

  private getPendingForThread(threadId: string): PendingServerInteraction | undefined {
    for (const item of this.pendingInteractions.values()) {
      if (item.threadId === threadId) return item;
    }
    return undefined;
  }

  private persistTrackerOutcome(tracker: TurnTracker, fallbackSlot?: RoleSlot): void {
    if (!tracker.completed || tracker.persisted) return;
    tracker.persisted = true;
    const state = loadState();
    const conv = getOrCreateConversation(state, tracker.conversationId);
    const stored = conv.roles[tracker.role] || fallbackSlot;
    if (!stored) return;
    stored.turnCount += 1;
    if (tracker.compacted) stored.compactedCount += 1;
    if (tracker.tokenUsage) {
      stored.lastUsage = tracker.tokenUsage;
      stored.totalInputTokens += tracker.tokenUsage.inputTokens;
      stored.totalCachedInputTokens += tracker.tokenUsage.cachedInputTokens;
      stored.totalOutputTokens += tracker.tokenUsage.outputTokens;
    }
    stored.updatedAt = new Date().toISOString();
    conv.roles[tracker.role] = stored;
    conv.updatedAt = new Date().toISOString();
    saveState(state);
  }

  private summarizeTrackerOutputs(tracker: TurnTracker): {
    fileChanges: Array<{ path: string; kind: unknown }>;
    fileChangesTotal: number;
    commandsRun: Array<{ command: string; exitCode: number | null; status: string }>;
    commandsRunTotal: number;
  } {
    const dedupFiles = new Map<string, { path: string; kind: unknown }>();
    for (const fc of tracker.fileChanges) {
      dedupFiles.set(fc.path, fc);
    }
    const allFiles = Array.from(dedupFiles.values());
    const fileChanges = allFiles.slice(-50);
    const commandsRun = tracker.commands.slice(-15);
    return {
      fileChanges,
      fileChangesTotal: allFiles.length,
      commandsRun,
      commandsRunTotal: tracker.commands.length,
    };
  }

  private async waitForTurnSlice(
    tracker: TurnTracker,
    slot: RoleSlot,
    timeoutSec: number
  ): Promise<TurnExecutionResult> {
    const effectiveTimeoutSec = clampTurnTimeoutSec(timeoutSec, loadConfig().defaultTurnTimeoutSec);
    const deadline = Date.now() + effectiveTimeoutSec * 1000;

    while (true) {
      const pending = this.getPendingForThread(tracker.threadId);
      if (pending) {
        const summary = this.summarizeTrackerOutputs(tracker);
        return {
          status: "awaiting_interaction",
          conversationId: tracker.conversationId,
          role: tracker.role,
          threadId: tracker.threadId,
          turnId: tracker.turnId,
          model: slot.model,
          reasoningEffort: slot.reasoningEffort,
          finalMessage: tracker.agentMessages[tracker.agentMessages.length - 1] || "",
          fileChanges: summary.fileChanges,
          fileChangesTotal: summary.fileChangesTotal,
          commandsRun: summary.commandsRun,
          commandsRunTotal: summary.commandsRunTotal,
          autoApprovedCount: tracker.autoApprovedCount,
          compacted: tracker.compacted,
          usage: tracker.tokenUsage,
          effectiveTimeoutSec,
          interaction: {
            interactionId: pending.interactionId,
            threadId: pending.threadId,
            turnId: pending.turnId,
            role: tracker.role,
            kind: pending.kind,
            summary: pending.summary,
            payload: pending.payload,
            createdAt: new Date().toISOString(),
          },
          recentProgress: [...tracker.recentProgress],
        };
      }

      if (tracker.completed) {
        this.persistTrackerOutcome(tracker, slot);
        this.activeTurns.delete(`${tracker.threadId}:${tracker.turnId}`);
        const summary = this.summarizeTrackerOutputs(tracker);
        const mappedStatus =
          tracker.turnStatus === "failed"
            ? "failed"
            : tracker.turnStatus === "interrupted"
              ? "interrupted"
              : "completed";
        return {
          status: mappedStatus,
          conversationId: tracker.conversationId,
          role: tracker.role,
          threadId: tracker.threadId,
          turnId: tracker.turnId,
          model: slot.model,
          reasoningEffort: slot.reasoningEffort,
          finalMessage: tracker.agentMessages[tracker.agentMessages.length - 1] || "",
          fileChanges: summary.fileChanges,
          fileChangesTotal: summary.fileChangesTotal,
          commandsRun: summary.commandsRun,
          commandsRunTotal: summary.commandsRunTotal,
          autoApprovedCount: tracker.autoApprovedCount,
          compacted: tracker.compacted,
          usage: tracker.tokenUsage,
          effectiveTimeoutSec,
          error: tracker.turnError ?? undefined,
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const summary = this.summarizeTrackerOutputs(tracker);
        return {
          status: "running",
          conversationId: tracker.conversationId,
          role: tracker.role,
          threadId: tracker.threadId,
          turnId: tracker.turnId,
          model: slot.model,
          reasoningEffort: slot.reasoningEffort,
          finalMessage: tracker.agentMessages[tracker.agentMessages.length - 1] || "",
          fileChanges: summary.fileChanges,
          fileChangesTotal: summary.fileChangesTotal,
          commandsRun: summary.commandsRun,
          commandsRunTotal: summary.commandsRunTotal,
          autoApprovedCount: tracker.autoApprovedCount,
          compacted: tracker.compacted,
          usage: tracker.tokenUsage,
          effectiveTimeoutSec,
          recentProgress: [...tracker.recentProgress],
        };
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          tracker.waiters.delete(wake);
          resolve();
        }, Math.min(remaining, 1000));
        const wake = () => {
          clearTimeout(timer);
          tracker.waiters.delete(wake);
          resolve();
        };
        tracker.waiters.add(wake);
      });
    }
  }

  public async listModels(includeHidden = false): Promise<ModelListResponse> {
    await this.ensureStarted();
    return this.sendRpc<ModelListResponse>("model/list", { includeHidden });
  }

  public async runTurn(input: {
    conversationId: string;
    role: string;
    prompt: string;
    cwd?: string;
    timeoutSec?: number;
  }): Promise<TurnExecutionResult> {
    const config = loadConfig();
    const slot = await this.ensureRoleThread(input.conversationId, input.role, input.cwd);

    // Prevent starting a second concurrent turn on a thread that already has one active.
    const existingActive = this.findTracker(slot.threadId, null);
    if (existingActive && !existingActive.completed) {
      return this.waitForTurnSlice(
        existingActive,
        slot,
        input.timeoutSec ?? config.defaultTurnTimeoutSec
      );
    }

    const params: TurnStartParams = {
      threadId: slot.threadId,
      input: [{ type: "text", text: input.prompt, text_elements: [] }],
      effort: slot.reasoningEffort ?? undefined,
    };
    const started = await this.sendRpc<TurnStartResponse>("turn/start", params);
    const tracker = this.createTracker(input.conversationId, input.role, slot.threadId, started.turn.id);
    return this.waitForTurnSlice(tracker, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
  }

  public async runReview(input: {
    conversationId: string;
    targetType: "uncommittedChanges" | "baseBranch" | "commit" | "custom";
    branch?: string;
    commitSha?: string;
    instructions?: string;
    cwd?: string;
    timeoutSec?: number;
  }): Promise<TurnExecutionResult> {
    const config = loadConfig();
    const role = "review";
    const slot = await this.ensureRoleThread(input.conversationId, role, input.cwd);

    let target: ReviewTarget;
    if (input.targetType === "uncommittedChanges") {
      target = { type: "uncommittedChanges" };
    } else if (input.targetType === "baseBranch") {
      if (!input.branch) throw new Error("branch is required when target_type=baseBranch");
      target = { type: "baseBranch", branch: input.branch };
    } else if (input.targetType === "commit") {
      if (!input.commitSha) throw new Error("commit_sha is required when target_type=commit");
      target = { type: "commit", sha: input.commitSha, title: null };
    } else {
      if (!input.instructions) throw new Error("instructions is required when target_type=custom");
      target = { type: "custom", instructions: input.instructions };
    }

    const params: ReviewStartParams = {
      threadId: slot.threadId,
      target,
      delivery: "inline",
    };
    const res = await this.sendRpc<ReviewStartResponse>("review/start", params);
    const tracker = this.createTracker(
      input.conversationId,
      role,
      res.reviewThreadId || slot.threadId,
      res.turn.id
    );
    return this.waitForTurnSlice(tracker, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
  }

  private normalizeInteractionResponse(
    interaction: PendingServerInteraction,
    rawResponse: unknown
  ): unknown {
    if (interaction.kind === "command_approval") {
      if (typeof rawResponse === "string") {
        if (interaction.method === "execCommandApproval") {
          const legacyMap: Record<string, string> = {
            accept: "approved",
            acceptForSession: "approved_for_session",
            decline: "denied",
            cancel: "abort",
          };
          return { decision: legacyMap[rawResponse] || rawResponse };
        }
        return { decision: rawResponse };
      }
      return rawResponse;
    }

    if (interaction.kind === "file_approval") {
      if (typeof rawResponse === "string") {
        if (interaction.method === "applyPatchApproval") {
          const legacyMap: Record<string, string> = {
            accept: "approved",
            acceptForSession: "approved_for_session",
            decline: "denied",
            cancel: "abort",
          };
          return { decision: legacyMap[rawResponse] || rawResponse };
        }
        return { decision: rawResponse };
      }
      return rawResponse;
    }

    if (interaction.kind === "user_input") {
      if (rawResponse && typeof rawResponse === "object") {
        const obj = rawResponse as Record<string, unknown>;
        const answersObj = (obj.answers && typeof obj.answers === "object" ? obj.answers : obj) as Record<
          string,
          unknown
        >;
        const normalized: Record<string, { answers: string[] }> = {};
        for (const [qId, val] of Object.entries(answersObj)) {
          if (typeof val === "string") {
            normalized[qId] = { answers: [val] };
          } else if (Array.isArray(val)) {
            normalized[qId] = { answers: val.map(String) };
          } else if (val && typeof val === "object" && Array.isArray((val as { answers?: unknown }).answers)) {
            normalized[qId] = { answers: ((val as { answers: unknown[] }).answers).map(String) };
          }
        }
        return { answers: normalized };
      }
      return rawResponse;
    }

    if (interaction.kind === "permissions_approval") {
      if (typeof rawResponse === "string") {
        return {
          permissions: {},
          scope: rawResponse === "session" ? "session" : "turn",
        };
      }
      return rawResponse;
    }

    if (interaction.kind === "elicitation") {
      if (typeof rawResponse === "string") {
        return { action: rawResponse, content: null, _meta: null };
      }
      return rawResponse;
    }

    return rawResponse;
  }

  public async replyInteraction(input: {
    conversationId: string;
    interactionId: string;
    response: unknown;
    timeoutSec?: number;
  }): Promise<TurnExecutionResult> {
    await this.ensureStarted();
    const interaction = this.pendingInteractions.get(input.interactionId);
    if (!interaction) {
      throw new Error(
        `Pending interaction "${input.interactionId}" not found in active app-server process.`
      );
    }

    const payload = this.normalizeInteractionResponse(interaction, input.response);
    this.sendResponse(interaction.rpcId, payload);
    this.pendingInteractions.delete(input.interactionId);

    const state = loadState();
    const conv = getOrCreateConversation(state, input.conversationId);
    conv.pendingInteractions = conv.pendingInteractions.filter(
      (item) => item.interactionId !== input.interactionId
    );
    conv.updatedAt = new Date().toISOString();
    saveState(state);

    const tracker = this.findTracker(interaction.threadId, interaction.turnId);
    const slot = conv.roles[this.threadToContext.get(interaction.threadId)?.role || "dev"];
    if (!tracker || !slot) {
      throw new Error(`Active turn tracker not found for thread ${interaction.threadId}`);
    }
    const config = loadConfig();
    return this.waitForTurnSlice(tracker, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
  }

  public async waitOrInterrupt(input: {
    conversationId: string;
    role: string;
    action: "wait" | "interrupt";
    timeoutSec?: number;
  }): Promise<TurnExecutionResult> {
    await this.ensureStarted();
    const state = loadState();
    const conv = state.conversations[input.conversationId];
    const slot = conv?.roles?.[input.role];
    if (!slot) {
      throw new Error(`No active thread for role "${input.role}" in conversation ${input.conversationId}`);
    }
    const tracker = this.findTracker(slot.threadId, null, input.action === "wait");
    if (!tracker) {
      throw new Error(`No in-flight turn found for role "${input.role}" (thread ${slot.threadId})`);
    }
    if (input.action === "interrupt" && !tracker.completed) {
      const params: TurnInterruptParams = {
        threadId: tracker.threadId,
        turnId: tracker.turnId,
      };
      await this.sendRpc("turn/interrupt", params);
    }
    const config = loadConfig();
    return this.waitForTurnSlice(tracker, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
  }

  public async forkRoleThread(conversationId: string, role: string): Promise<RoleSlot> {
    await this.ensureStarted();
    const state = loadState();
    const conv = getOrCreateConversation(state, conversationId);
    const existing = conv.roles[role];
    if (!existing) {
      throw new Error(`Cannot fork role "${role}": no existing thread in conversation ${conversationId}`);
    }
    const params: ThreadForkParams = {
      threadId: existing.threadId,
      ephemeral: false,
    };
    const forked = await this.sendRpc<ThreadForkResponse>("thread/fork", params);
    this.loadedThreads.add(forked.thread.id);
    this.threadToContext.set(forked.thread.id, { conversationId, role });
    const nextSlot: RoleSlot = {
      ...existing,
      threadId: forked.thread.id,
      updatedAt: new Date().toISOString(),
    };
    conv.roles[role] = nextSlot;
    conv.updatedAt = new Date().toISOString();
    saveState(state);
    return nextSlot;
  }

  public async attachRoleThread(input: {
    conversationId: string;
    role: string;
    threadId: string;
    cwd?: string;
  }): Promise<RoleSlot> {
    await this.ensureStarted();
    const config = loadConfig();
    const roleCfg = config.roles[input.role] || config.roles.dev;
    const resumeParams: ThreadResumeParams = {
      threadId: input.threadId,
    };
    const resumed = await this.sendRpc<ThreadResumeResponse>("thread/resume", resumeParams);
    const resolvedThreadId = resumed.thread?.id || input.threadId;
    this.loadedThreads.add(resolvedThreadId);
    this.threadToContext.set(resolvedThreadId, {
      conversationId: input.conversationId,
      role: input.role,
    });

    const sandboxType =
      resumed.sandbox && typeof resumed.sandbox === "object" && "type" in resumed.sandbox
        ? resumed.sandbox.type
        : "";
    const resolvedSandbox: SandboxMode =
      sandboxType === "readOnly"
        ? "read-only"
        : sandboxType === "workspaceWrite"
          ? "workspace-write"
          : sandboxType === "dangerFullAccess"
            ? "danger-full-access"
            : roleCfg.sandbox;

    const resolvedApproval: ApprovalPolicy =
      typeof resumed.approvalPolicy === "string"
        ? (resumed.approvalPolicy as ApprovalPolicy)
        : roleCfg.approvalPolicy;

    const state = loadState();
    const conv = getOrCreateConversation(state, input.conversationId);
    const slot: RoleSlot = {
      role: input.role,
      threadId: resolvedThreadId,
      model: resumed.model || roleCfg.model,
      reasoningEffort: resumed.reasoningEffort ?? roleCfg.reasoningEffort ?? null,
      sandbox: resolvedSandbox,
      approvalPolicy: resolvedApproval,
      cwd: resumed.cwd || input.cwd || conv.cwd || process.cwd(),
      turnCount: 0,
      compactedCount: 0,
      lastUsage: null,
      totalInputTokens: 0,
      totalCachedInputTokens: 0,
      totalOutputTokens: 0,
      updatedAt: new Date().toISOString(),
    };
    conv.cwd = conv.cwd || slot.cwd;
    conv.roles[input.role] = slot;
    conv.pendingInteractions = conv.pendingInteractions.filter((item) => item.role !== input.role);
    conv.updatedAt = new Date().toISOString();
    saveState(state);
    return slot;
  }
}
