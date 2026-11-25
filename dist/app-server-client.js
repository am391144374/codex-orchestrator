import { spawn } from "node:child_process";
import readline from "node:readline";
import { clampTurnTimeoutSec, getOrCreateConversation, isHighRiskCommand, loadConfig, loadState, saveState, } from "./config.js";
function buildUsageSnapshot(notif) {
    const last = notif.tokenUsage.last;
    const inputTokens = Number(last.inputTokens || 0);
    const cachedInputTokens = Number(last.cachedInputTokens || 0);
    const cacheHitRatePct = inputTokens > 0 ? Math.round((cachedInputTokens / inputTokens) * 1000) / 10 : 0;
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
    child = null;
    startPromise = null;
    nextRpcId = 1;
    nextInteractionSeq = 1;
    pendingRpc = new Map();
    loadedThreads = new Set();
    threadToContext = new Map();
    activeTurns = new Map();
    pendingInteractions = new Map();
    spawnChild(config) {
        const cmd = process.env.CODEX_APP_SERVER_CMD || config.codexBin || "/usr/local/bin/codex";
        let args = ["app-server", "--listen", "stdio://"];
        if (process.env.CODEX_APP_SERVER_ARGS) {
            try {
                const parsed = JSON.parse(process.env.CODEX_APP_SERVER_ARGS);
                if (Array.isArray(parsed))
                    args = parsed.map(String);
            }
            catch {
                // Fallback to default args
            }
        }
        return spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    }
    async ensureStarted() {
        if (this.child && !this.child.killed && this.startPromise) {
            return this.startPromise;
        }
        const config = loadConfig();
        this.startPromise = (async () => {
            const child = this.spawnChild(config);
            this.child = child;
            this.loadedThreads.clear();
            child.stderr.on("data", (chunk) => {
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
    async shutdown() {
        if (this.child && !this.child.killed) {
            this.child.kill();
        }
        this.child = null;
        this.startPromise = null;
    }
    writeMessage(payload) {
        if (!this.child || this.child.killed) {
            throw new Error("codex app-server process is not running");
        }
        this.child.stdin.write(JSON.stringify(payload) + "\n");
    }
    sendRpc(method, params) {
        const id = this.nextRpcId++;
        return new Promise((resolve, reject) => {
            this.pendingRpc.set(id, {
                resolve: (value) => resolve(value),
                reject,
            });
            try {
                this.writeMessage({ jsonrpc: "2.0", id, method, params });
            }
            catch (err) {
                this.pendingRpc.delete(id);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
    sendNotify(method, params) {
        this.writeMessage({ jsonrpc: "2.0", method, params });
    }
    sendResponse(id, result) {
        this.writeMessage({ jsonrpc: "2.0", id, result });
    }
    handleLine(line) {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        }
        catch {
            process.stderr.write(`[codex-orchestrator] non-JSON stdout from app-server: ${trimmed}\n`);
            return;
        }
        const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
        const hasMethod = typeof msg.method === "string";
        if (hasId && !hasMethod) {
            const id = msg.id;
            const pending = this.pendingRpc.get(id);
            if (pending) {
                this.pendingRpc.delete(id);
                if (msg.error) {
                    pending.reject(new Error(JSON.stringify(msg.error)));
                }
                else {
                    pending.resolve(msg.result);
                }
            }
            return;
        }
        if (hasId && hasMethod) {
            this.handleServerRequest(msg.id, msg.method, msg.params);
            return;
        }
        if (hasMethod) {
            this.handleNotification(msg.method, msg.params);
        }
    }
    notifyWaiters(tracker) {
        for (const wake of tracker.waiters) {
            wake();
        }
    }
    findTracker(threadId, turnId, includeCompleted = false) {
        if (threadId && turnId) {
            const exact = this.activeTurns.get(`${threadId}:${turnId}`);
            if (exact)
                return exact;
        }
        if (threadId) {
            let completedFallback;
            for (const tracker of this.activeTurns.values()) {
                if (tracker.threadId !== threadId)
                    continue;
                if (!tracker.completed)
                    return tracker;
                if (includeCompleted)
                    completedFallback = tracker;
            }
            return completedFallback;
        }
        return undefined;
    }
    handleNotification(method, params) {
        if (method === "item/completed") {
            const notif = params;
            const tracker = this.findTracker(notif.threadId, notif.turnId);
            if (!tracker)
                return;
            const item = notif.item;
            if (item.type === "agentMessage" && item.text) {
                tracker.agentMessages.push(item.text);
            }
            else if (item.type === "fileChange") {
                for (const ch of item.changes || []) {
                    tracker.fileChanges.push({ path: ch.path, kind: ch.kind });
                }
                tracker.recentProgress.push(`fileChange (${(item.changes || []).length} files)`);
            }
            else if (item.type === "commandExecution") {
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
            const notif = params;
            const tracker = this.findTracker(notif.threadId, notif.turnId);
            if (tracker) {
                tracker.tokenUsage = buildUsageSnapshot(notif);
            }
            return;
        }
        if (method === "thread/compacted") {
            const notif = params;
            const tracker = this.findTracker(notif.threadId, notif.turnId);
            if (tracker) {
                tracker.compacted = true;
            }
            return;
        }
        if (method === "turn/completed") {
            const notif = params;
            const tracker = this.findTracker(notif.threadId, notif.turn?.id);
            if (!tracker)
                return;
            tracker.completed = true;
            tracker.turnStatus = String(notif.turn?.status || "completed");
            tracker.turnError = notif.turn?.error ?? null;
            this.persistTrackerOutcome(tracker);
            this.notifyWaiters(tracker);
        }
    }
    handleServerRequest(rpcId, method, params) {
        const config = loadConfig();
        if (method === "item/commandExecution/requestApproval") {
            const p = params;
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
            const p = params;
            const cmdStr = Array.isArray(p.command) ? p.command.join(" ") : "";
            const risk = isHighRiskCommand(cmdStr, config.highRiskCommandPatterns);
            if (config.autoApproveNonHighRisk && !risk.highRisk) {
                this.sendResponse(rpcId, { decision: "approved" });
                const tracker = this.findTracker(p.conversationId, null);
                if (tracker)
                    tracker.autoApprovedCount += 1;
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
            const p = params;
            if (config.autoApproveNonHighRisk && !p.grantRoot) {
                this.sendResponse(rpcId, { decision: "accept" });
                const tracker = this.findTracker(p.threadId, p.turnId);
                if (tracker)
                    tracker.autoApprovedCount += 1;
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
            const p = params;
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
            const p = params;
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
            const p = params;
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
            const p = params;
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
    parkInteraction(input) {
        const interactionId = `int_${Date.now()}_${this.nextInteractionSeq++}`;
        const ctx = this.threadToContext.get(input.threadId);
        const tracker = this.findTracker(input.threadId, input.turnId);
        const conversationId = ctx?.conversationId || tracker?.conversationId || "";
        const role = ctx?.role || tracker?.role || "dev";
        const entry = {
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
            conv.pendingInteractions = conv.pendingInteractions.filter((item) => item.interactionId !== interactionId);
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
    resolveRoleConfig(config, role) {
        const found = config.roles[role];
        if (!found) {
            throw new Error(`Unknown role "${role}". Available roles: ${Object.keys(config.roles).join(", ")}`);
        }
        return found;
    }
    async ensureRoleThread(conversationId, role, cwdInput) {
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
                const resumeParams = {
                    threadId: existing.threadId,
                };
                await this.sendRpc("thread/resume", resumeParams);
                this.loadedThreads.add(existing.threadId);
            }
            return existing;
        }
        const startParams = {
            model: roleCfg.model,
            cwd: effectiveCwd,
            sandbox: roleCfg.sandbox,
            approvalPolicy: roleCfg.approvalPolicy,
            ephemeral: false,
            config: roleCfg.reasoningEffort
                ? { model_reasoning_effort: roleCfg.reasoningEffort }
                : undefined,
        };
        const started = await this.sendRpc("thread/start", startParams);
        const threadId = started.thread.id;
        this.loadedThreads.add(threadId);
        this.threadToContext.set(threadId, { conversationId, role });
        const slot = {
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
    createTracker(conversationId, role, threadId, turnId) {
        // Drop any older uncollected completed trackers for this thread when starting a new turn.
        for (const [key, existing] of this.activeTurns.entries()) {
            if (existing.threadId === threadId && existing.completed) {
                this.activeTurns.delete(key);
            }
        }
        const tracker = {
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
    getPendingForThread(threadId) {
        for (const item of this.pendingInteractions.values()) {
            if (item.threadId === threadId)
                return item;
        }
        return undefined;
    }
    persistTrackerOutcome(tracker, fallbackSlot) {
        if (!tracker.completed || tracker.persisted)
            return;
        tracker.persisted = true;
        const state = loadState();
        const conv = getOrCreateConversation(state, tracker.conversationId);
        const stored = conv.roles[tracker.role] || fallbackSlot;
        if (!stored)
            return;
        stored.turnCount += 1;
        if (tracker.compacted)
            stored.compactedCount += 1;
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
    summarizeTrackerOutputs(tracker) {
        const dedupFiles = new Map();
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
    async waitForTurnSlice(tracker, slot, timeoutSec) {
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
                const mappedStatus = tracker.turnStatus === "failed"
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
            await new Promise((resolve) => {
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
    async listModels(includeHidden = false) {
        await this.ensureStarted();
        return this.sendRpc("model/list", { includeHidden });
    }
    async runTurn(input) {
        const config = loadConfig();
        const slot = await this.ensureRoleThread(input.conversationId, input.role, input.cwd);
        // Prevent starting a second concurrent turn on a thread that already has one active.
        const existingActive = this.findTracker(slot.threadId, null);
        if (existingActive && !existingActive.completed) {
            return this.waitForTurnSlice(existingActive, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
        }
        const params = {
            threadId: slot.threadId,
            input: [{ type: "text", text: input.prompt, text_elements: [] }],
            effort: slot.reasoningEffort ?? undefined,
        };
        const started = await this.sendRpc("turn/start", params);
        const tracker = this.createTracker(input.conversationId, input.role, slot.threadId, started.turn.id);
        return this.waitForTurnSlice(tracker, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
    }
    async runReview(input) {
        const config = loadConfig();
        const role = "review";
        const slot = await this.ensureRoleThread(input.conversationId, role, input.cwd);
        let target;
        if (input.targetType === "uncommittedChanges") {
            target = { type: "uncommittedChanges" };
        }
        else if (input.targetType === "baseBranch") {
            if (!input.branch)
                throw new Error("branch is required when target_type=baseBranch");
            target = { type: "baseBranch", branch: input.branch };
        }
        else if (input.targetType === "commit") {
            if (!input.commitSha)
                throw new Error("commit_sha is required when target_type=commit");
            target = { type: "commit", sha: input.commitSha, title: null };
        }
        else {
            if (!input.instructions)
                throw new Error("instructions is required when target_type=custom");
            target = { type: "custom", instructions: input.instructions };
        }
        const params = {
            threadId: slot.threadId,
            target,
            delivery: "inline",
        };
        const res = await this.sendRpc("review/start", params);
        const tracker = this.createTracker(input.conversationId, role, res.reviewThreadId || slot.threadId, res.turn.id);
        return this.waitForTurnSlice(tracker, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
    }
    normalizeInteractionResponse(interaction, rawResponse) {
        if (interaction.kind === "command_approval") {
            if (typeof rawResponse === "string") {
                if (interaction.method === "execCommandApproval") {
                    const legacyMap = {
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
                    const legacyMap = {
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
                const obj = rawResponse;
                const answersObj = (obj.answers && typeof obj.answers === "object" ? obj.answers : obj);
                const normalized = {};
                for (const [qId, val] of Object.entries(answersObj)) {
                    if (typeof val === "string") {
                        normalized[qId] = { answers: [val] };
                    }
                    else if (Array.isArray(val)) {
                        normalized[qId] = { answers: val.map(String) };
                    }
                    else if (val && typeof val === "object" && Array.isArray(val.answers)) {
                        normalized[qId] = { answers: (val.answers).map(String) };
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
    async replyInteraction(input) {
        await this.ensureStarted();
        const interaction = this.pendingInteractions.get(input.interactionId);
        if (!interaction) {
            throw new Error(`Pending interaction "${input.interactionId}" not found in active app-server process.`);
        }
        const payload = this.normalizeInteractionResponse(interaction, input.response);
        this.sendResponse(interaction.rpcId, payload);
        this.pendingInteractions.delete(input.interactionId);
        const state = loadState();
        const conv = getOrCreateConversation(state, input.conversationId);
        conv.pendingInteractions = conv.pendingInteractions.filter((item) => item.interactionId !== input.interactionId);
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
    async waitOrInterrupt(input) {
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
            const params = {
                threadId: tracker.threadId,
                turnId: tracker.turnId,
            };
            await this.sendRpc("turn/interrupt", params);
        }
        const config = loadConfig();
        return this.waitForTurnSlice(tracker, slot, input.timeoutSec ?? config.defaultTurnTimeoutSec);
    }
    async forkRoleThread(conversationId, role) {
        await this.ensureStarted();
        const state = loadState();
        const conv = getOrCreateConversation(state, conversationId);
        const existing = conv.roles[role];
        if (!existing) {
            throw new Error(`Cannot fork role "${role}": no existing thread in conversation ${conversationId}`);
        }
        const params = {
            threadId: existing.threadId,
            ephemeral: false,
        };
        const forked = await this.sendRpc("thread/fork", params);
        this.loadedThreads.add(forked.thread.id);
        this.threadToContext.set(forked.thread.id, { conversationId, role });
        const nextSlot = {
            ...existing,
            threadId: forked.thread.id,
            updatedAt: new Date().toISOString(),
        };
        conv.roles[role] = nextSlot;
        conv.updatedAt = new Date().toISOString();
        saveState(state);
        return nextSlot;
    }
    async attachRoleThread(input) {
        await this.ensureStarted();
        const config = loadConfig();
        const roleCfg = config.roles[input.role] || config.roles.dev;
        const resumeParams = {
            threadId: input.threadId,
        };
        const resumed = await this.sendRpc("thread/resume", resumeParams);
        const resolvedThreadId = resumed.thread?.id || input.threadId;
        this.loadedThreads.add(resolvedThreadId);
        this.threadToContext.set(resolvedThreadId, {
            conversationId: input.conversationId,
            role: input.role,
        });
        const sandboxType = resumed.sandbox && typeof resumed.sandbox === "object" && "type" in resumed.sandbox
            ? resumed.sandbox.type
            : "";
        const resolvedSandbox = sandboxType === "readOnly"
            ? "read-only"
            : sandboxType === "workspaceWrite"
                ? "workspace-write"
                : sandboxType === "dangerFullAccess"
                    ? "danger-full-access"
                    : roleCfg.sandbox;
        const resolvedApproval = typeof resumed.approvalPolicy === "string"
            ? resumed.approvalPolicy
            : roleCfg.approvalPolicy;
        const state = loadState();
        const conv = getOrCreateConversation(state, input.conversationId);
        const slot = {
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
