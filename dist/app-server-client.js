import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { AppServerTransport, OrchestratorError, validProtocolId, validRpcId } from "./app-server-transport.js";
import { canonicalWorkspace, clampTurnTimeoutSec, conversationHost, getOrCreateConversation, isHighRiskCommand, isProcessAlive, isRecord, loadConfig, ownValue, } from "./config.js";
import { checkStage } from "./workflow.js";
import { requireWorkflow } from "./session-workflow.js";
import { assertManagedSubmission, contractKey, observeBudgetAndScope, validateDevReport } from "./convergence.js";
import { buildDynamicToolsForRole, normalizeDynamicToolResponse } from "./dynamic-handoff.js";
import { resolvePathWithMissingTail, samePath } from "./filesystem-path.js";
import { buildWaitCommand, compactTurnResult } from "./job-events.js";
import { startWaitServer } from "./wait-socket.js";
import { JobStore, jobs, payloadHash, reserved, storageError, storedError } from "./job-store.js";
import { workspaceEvidenceFingerprint } from "./workspace-scope.js";
import { resolveTurnRouting } from "./model-router.js";
import { recordTaskJobDispatch, recordTaskJobSettlement } from "./task-manager.js";
const PRE_WAIT_MS = 45_000;
const WAIT_JOB_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "wait-job.js");
const MAX_EARLY_BYTES = 1024 * 1024;
const MAX_OUTPUT_CHARS = 120_000;
const MAX_RESOLUTION_TOMBSTONES = 1024;
const approvalDecisions = ["accept", "acceptForSession", "decline", "cancel"];
const threadUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const threadUuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const preExecutionRpcErrors = new Set([-32700, -32600, -32601, -32602]);
const bindingConflicts = new Set(["THREAD_ALREADY_BOUND", "THREAD_BUSY", "CONVERSATION_BUSY", "WORKSPACE_MISMATCH"]);
function requestKey(generation, threadId, id) {
    return JSON.stringify([generation, threadIdentity(threadId), id]);
}
function checkWorkspace(cwd, conversation, slot) {
    const canonical = canonicalWorkspace(cwd);
    for (const bound of [conversation?.cwd, slot?.cwd]) {
        if (bound && !samePath(canonicalWorkspace(bound), canonical)) {
            throw new OrchestratorError("WORKSPACE_MISMATCH", "Requested workspace differs from the saved binding");
        }
    }
    return canonical;
}
function threadIdentity(id) {
    return id.trim() === id && threadUuid.test(id) ? id.toLowerCase() : id;
}
function sameThreadId(a, b) {
    return validProtocolId(a) && validProtocolId(b) && threadIdentity(a) === threadIdentity(b);
}
function isStartableStatus(type) {
    return type === "idle" || type === "notLoaded";
}
const sandboxModes = {
    readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access",
};
const sandboxProtocolModes = [...Object.keys(sandboxModes), "externalSandbox"];
const approvalPolicies = ["untrusted", "on-request", "never"];
const reasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
function safeMismatchEnum(value, allowed) {
    if (value === undefined || value === null || value === "")
        return "missing";
    return typeof value === "string" && value === value.trim() && allowed.includes(value) ? value : "other";
}
function safeMismatchModel(value, expected = false) {
    if (value === undefined || value === null || value === "")
        return "missing";
    return expected ? "configured" : "other";
}
function threadSettingsMismatchDetails(response, role) {
    const details = [];
    if (response.model !== role.model) {
        details.push(`model expected=${safeMismatchModel(role.model, true)} actual=${safeMismatchModel(response.model)}`);
    }
    const actualSandbox = safeMismatchEnum(response.sandbox?.type, sandboxProtocolModes);
    if (ownValue(sandboxModes, response.sandbox?.type) !== role.sandbox) {
        details.push(`sandbox expected=${safeMismatchEnum(role.sandbox, ["read-only", "workspace-write", "danger-full-access"])} actual=${actualSandbox}`);
    }
    if (response.approvalPolicy !== role.approvalPolicy) {
        details.push(`approvalPolicy expected=${safeMismatchEnum(role.approvalPolicy, approvalPolicies)} actual=${safeMismatchEnum(response.approvalPolicy, approvalPolicies)}`);
    }
    if (role.reasoningEffort != null && response.reasoningEffort !== role.reasoningEffort) {
        details.push(`reasoningEffort expected=${safeMismatchEnum(role.reasoningEffort, reasoningEfforts)} actual=${safeMismatchEnum(response.reasoningEffort, reasoningEfforts)}`);
    }
    return details;
}
function checkThread(response, threadId, cwd, role) {
    if (!response?.thread || !threadId || !sameThreadId(response.thread.id, threadId)) {
        throw new OrchestratorError("PROTOCOL_ERROR", "App Server returned a different thread ID");
    }
    if ([response.cwd, response.thread.cwd].some((path) => typeof path !== "string" || !samePath(canonicalWorkspace(path), cwd))) {
        throw new OrchestratorError("WORKSPACE_MISMATCH", "App Server returned a different working directory");
    }
    const mismatches = threadSettingsMismatchDetails(response, role);
    if (mismatches.length > 0) {
        throw new OrchestratorError("PROTOCOL_ERROR", "App Server thread settings differ from the role binding (" + mismatches.join(", ") + ")");
    }
}
function forkFailure(createdThreadId, cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const error = new OrchestratorError("PROTOCOL_ERROR", message, false, true);
    return { status: "failed", createdThreadId, error: error.describe() };
}
class UnverifiedThreadError extends OrchestratorError {
    workspaceScope;
    threadId;
    constructor(message, workspaceScope, threadId, code = "PROTOCOL_ERROR") {
        super(code, message, false, true);
        this.workspaceScope = workspaceScope;
        this.threadId = threadId;
    }
}
function unverifiedResume(error) {
    if (error instanceof OrchestratorError && (error.definitelyUnsent || error.requires_reconcile ||
        (error.rpcCode !== undefined && preExecutionRpcErrors.has(error.rpcCode))))
        throw error;
    throw new UnverifiedThreadError(error instanceof Error ? error.message : String(error));
}
function threadWorkspaces(response, requestedCwd, requestedSandbox, metadataOnly = false) {
    const writable = requestedSandbox !== "read-only" || (!metadataOnly || !!response?.sandbox) && response?.sandbox?.type !== "readOnly";
    const workspaces = new Set(requestedCwd === undefined ? [] : [requestedCwd]);
    let complete = true;
    const addPath = (cwd, verifyLocal = false) => {
        if (typeof cwd !== "string" || cwd.includes("\0") || !path.isAbsolute(cwd)) {
            complete = false;
            return;
        }
        try {
            workspaces.add(verifyLocal ? canonicalWorkspace(cwd) : resolvePathWithMissingTail(cwd));
        }
        catch {
            complete = false;
        }
    };
    const addRoots = (roots, verifyLocal = false) => {
        if (!Array.isArray(roots)) {
            complete = false;
            return;
        }
        for (const root of roots)
            addPath(root, verifyLocal);
    };
    addPath(response?.thread?.cwd);
    if (!metadataOnly || response?.cwd !== undefined)
        addPath(response?.cwd);
    if (!metadataOnly || response?.runtimeWorkspaceRoots !== undefined)
        addRoots(response?.runtimeWorkspaceRoots);
    const sandbox = response?.sandbox;
    if (isRecord(sandbox) && (sandbox.type === "workspaceWrite" || Object.hasOwn(sandbox, "writableRoots"))) {
        addRoots(sandbox.writableRoots);
    }
    const environments = response?.thread?.environments;
    if (environments != null) {
        if (!Array.isArray(environments))
            complete = false;
        else
            for (const environment of environments) {
                // The selected environment's ID establishes whether its native paths are on this host.
                if (!isRecord(environment) || environment.environmentId !== "local") {
                    complete = false;
                    continue;
                }
                addPath(environment.cwd, true);
                addRoots(environment.runtimeWorkspaceRoots, true);
            }
    }
    return { writableCwds: writable ? [...workspaces] : [], complete };
}
function mergeWorkspaces(...scopes) {
    return [...new Set(scopes.flatMap((scope) => scope ?? []))];
}
function resumeSettings(slot, cwd) {
    return {
        cwd, model: slot.model, sandbox: slot.sandbox, approvalPolicy: slot.approvalPolicy,
        config: slot.reasoningEffort ? { model_reasoning_effort: slot.reasoningEffort } : undefined,
        excludeTurns: true,
    };
}
function terminal(status) {
    return status === "completed" || status === "failed" || status === "interrupted";
}
function routeKey(generation, threadId, turnId) {
    return JSON.stringify([generation, threadIdentity(threadId), turnId]);
}
function turnEvent(message) {
    const params = message.params;
    const turnId = message.method === "turn/completed" || message.method === "turn/started" ? params?.turn?.id : params?.turnId;
    if (!validProtocolId(params?.threadId) || !validProtocolId(turnId))
        return;
    return { threadId: params.threadId, turnId, message };
}
function buildUsageSnapshot(notif) {
    const last = notif.tokenUsage.last;
    const counts = [last.inputTokens, last.cachedInputTokens, last.cacheWriteInputTokens, last.outputTokens,
        last.reasoningOutputTokens, last.totalTokens, notif.tokenUsage.modelContextWindow];
    if (counts.some((count) => count != null && (!Number.isFinite(count) || count < 0)))
        return;
    const inputTokens = last.inputTokens ?? 0;
    const cachedInputTokens = last.cachedInputTokens ?? 0;
    return {
        inputTokens, cachedInputTokens,
        cacheWriteInputTokens: last.cacheWriteInputTokens ?? 0,
        outputTokens: last.outputTokens ?? 0,
        reasoningOutputTokens: last.reasoningOutputTokens ?? 0,
        totalTokens: last.totalTokens ?? 0,
        cacheHitRatePct: inputTokens > 0 ? Math.round(cachedInputTokens / inputTokens * 1000) / 10 : 0,
        modelContextWindow: notif.tokenUsage.modelContextWindow ?? null,
    };
}
function roleSlot(role, details) {
    return {
        ...details, role, bindingRevision: randomUUID(), reasoningEffort: details.reasoningEffort ?? null,
        turnCount: 0, compactedCount: 0, lastUsage: null, totalInputTokens: 0,
        totalCachedInputTokens: 0, totalOutputTokens: 0, updatedAt: new Date().toISOString(),
    };
}
function busy(job, code = "THREAD_BUSY") {
    return new OrchestratorError(code, "Resource is reserved by job " + job.jobId, false, job.phase === "unknown", job.jobId);
}
function resultView(job, slot, tracker) {
    return {
        job_id: job.jobId,
        status: tracker?.cancelling || job.phase === "cancelling" ? "cancelling" : "running",
        conversationId: job.conversationId,
        role: job.role,
        threadId: job.threadId ?? "",
        turnId: job.turnId ?? "",
        model: slot?.model ?? "",
        reasoningEffort: slot?.reasoningEffort ?? null,
        ...(job.serviceTier && { serviceTier: job.serviceTier }),
        finalMessage: tracker?.finalMessage || tracker?.reviewText || "",
        ...(job.kind === "review" && { reviewText: tracker?.reviewText ?? "" }),
        fileChanges: tracker ? [...tracker.files.values()].slice(-50) : [],
        fileChangesTotal: tracker?.files.size ?? 0,
        commandsRun: tracker?.commands.slice() ?? [],
        commandsRunTotal: tracker?.commandsTotal ?? 0,
        autoApprovedCount: tracker?.autoApprovedCount ?? 0,
        compacted: tracker?.compacted ?? false,
        usage: tracker?.usage ?? null,
    };
}
export class CodexAppServerClient {
    store = new JobStore();
    generation = 0;
    transport;
    startup;
    modelCapabilities = new Map();
    loadedThreads = new Map();
    stopping = false;
    dispatches = new Map();
    waitServer;
    onActivity;
    stateWrites = new Set();
    pendingDispatches = new Map();
    jobFailures = new Map();
    trackers = new Map();
    routes = new Map();
    retiredTurns = new Set();
    interactions = new Map();
    projections = new Map();
    steerSettlements = new Map();
    bindingRecoveries = new Map();
    bindingCalls = new Map();
    resolvedRequests = new Set();
    unsupportedSteerGeneration;
    report(job, update) {
        try {
            this.onActivity?.(job, update);
        }
        catch {
            // A broken monitor must never interrupt the App Server event stream.
            process.stderr.write("[codex-orchestrator] Monitor update failed\n");
        }
    }
    async waitOnSocket(conversationId, id, signal, afterInteraction) {
        const job = this.ownedJob(conversationId, id);
        if (job.owner.instanceId !== this.store.owner.instanceId) {
            throw this.dispatchUnknown(id, "Job belongs to a different server instance");
        }
        // A concurrent idempotent submission may already see the reservation before turn/start returns.
        await this.dispatches.get(id);
        signal.throwIfAborted();
        return this.waitForJob(id, undefined, false, signal, afterInteraction);
    }
    withWaitHandle(view, jobId, conversationId) {
        return { ...view, waitCommand: buildWaitCommand({ scriptPath: WAIT_JOB_SCRIPT, jobId, conversationId }) };
    }
    readyInteractionFor(tracker) {
        if (tracker.cancelling)
            return undefined;
        return [...this.interactions.values()].find((entry) => entry.tracker === tracker && entry.ready && !entry.claim);
    }
    async ensureStarted(deadline = performance.now() + PRE_WAIT_MS) {
        if (this.stopping)
            throw new OrchestratorError("TRANSPORT_LOST", "MCP server is shutting down", true);
        if (this.startup)
            return this.startup;
        const config = loadConfig();
        const generation = ++this.generation;
        let transport;
        try {
            transport = new AppServerTransport(generation, config, (message) => this.handleMessage(transport, message), (error) => this.connectionLost(generation, error));
        }
        catch (error) {
            throw new OrchestratorError("APP_SERVER_START_FAILED", String(error), true);
        }
        this.transport = transport;
        this.startup = transport.initialize(deadline).then(() => transport).catch((error) => {
            transport.close(error);
            throw error;
        });
        return this.startup;
    }
    async shutdown() {
        this.stopping = true;
        await this.waitServer?.then((close) => close(), () => { });
        // Claims and projections may be in flight as the host closes its input.
        await Promise.allSettled(this.stateWrites);
        await Promise.allSettled([...this.trackers.keys()].map((id) => this.recoverJob(id)));
        await this.transport?.close();
        await Promise.allSettled(this.dispatches.values());
        await Promise.allSettled(this.stateWrites);
        await this.flushRecovery();
    }
    async flushRecovery(conversationId) {
        this.store.flushPendingLockReleases();
        const pending = new Set();
        const add = (job) => {
            if (conversationId === undefined || job.conversationId === conversationId)
                pending.add(job.jobId);
        };
        for (const { job } of this.jobFailures.values())
            add(job);
        for (const { job } of this.steerSettlements.values())
            add(job);
        for (const tracker of this.trackers.values()) {
            if (tracker.terminalResult || tracker.interruptRejected)
                add(tracker.job);
        }
        for (const [entry, projection] of this.projections) {
            if (projection.error && !entry.claim)
                add(entry.tracker.job);
        }
        const recoveries = await Promise.allSettled([
            this.flushBindings(conversationId), ...[...pending].map((id) => this.recoverJob(id, false)),
        ]);
        this.store.flushPendingLockReleases();
        const failed = recoveries.find((outcome) => outcome.status === "rejected");
        if (failed?.status === "rejected")
            throw failed.reason;
    }
    connectionLost(generation, cause) {
        if (this.transport?.generation !== generation)
            return;
        this.transport = undefined;
        this.modelCapabilities.clear();
        this.startup = undefined;
        this.loadedThreads.clear();
        this.pendingDispatches.clear();
        this.retiredTurns.clear();
        this.resolvedRequests.clear();
        const lost = [...this.trackers.values()].filter((tracker) => tracker.transport.generation === generation && !tracker.sealed);
        for (const tracker of lost) {
            tracker.sealed = true;
            this.dropInteractions(tracker);
            this.routes.delete(routeKey(generation, tracker.slot.threadId, tracker.turnId));
            const failure = { job: tracker.job, error: this.dispatchUnknown(tracker.job.jobId, cause.message), lostTracker: tracker };
            this.jobFailures.set(tracker.job.jobId, failure);
            void this.persistJobFailure(failure).catch(() => { });
        }
    }
    trackWrite(write) {
        this.stateWrites.add(write);
        const finished = () => { this.stateWrites.delete(write); };
        void write.then(finished, finished);
        return write;
    }
    currentAttempt(state, job) {
        const current = ownValue(jobs(state), job.jobId);
        if (current?.owner.instanceId === job.owner.instanceId && current.acceptedSeq === job.acceptedSeq &&
            current.attemptId === job.attemptId)
            return current;
    }
    dispatchUnknown(jobId, message) {
        return new OrchestratorError("DISPATCH_UNKNOWN", message, false, true, jobId);
    }
    handleMessage(transport, message) {
        if (transport !== this.transport || (message.id !== undefined && !validRpcId(message.id)))
            return;
        if (message.method === "serverRequest/resolved") {
            const params = message.params;
            if (message.id === undefined && isRecord(params) && validProtocolId(params.threadId) && validRpcId(params.requestId)) {
                this.resolveInteraction(requestKey(transport.generation, params.threadId, params.requestId));
            }
            return;
        }
        const event = turnEvent(message);
        if (event) {
            const key = routeKey(transport.generation, event.threadId, event.turnId);
            const tracker = this.routes.get(key);
            if (tracker) {
                this.applyEvent(tracker, event);
                return;
            }
            const pending = this.pendingDispatches.get(routeKey(transport.generation, event.threadId));
            if (pending && !this.retiredTurns.has(key)) {
                this.bufferEvent(pending, event);
                return;
            }
        }
        else if (message.method === "mcpServer/elicitation/request" && isRecord(message.params) &&
            validProtocolId(message.params.threadId) && message.params.turnId == null) {
            const matches = [...this.routes.values()].filter((tracker) => tracker.transport === transport && !tracker.sealed && sameThreadId(tracker.slot.threadId, message.params && message.params.threadId));
            if (matches.length === 1) {
                const tracker = matches[0];
                this.applyEvent(tracker, { threadId: message.params.threadId, turnId: tracker.turnId, message });
                return;
            }
        }
        if (validRpcId(message.id))
            this.rejectRequest(transport, message.id);
    }
    bufferEvent(pending, event) {
        if (pending.failure)
            return;
        const limit = Number(process.env.CODEX_ORCHESTRATOR_EARLY_EVENT_LIMIT) || 256;
        pending.bytes += Buffer.byteLength(JSON.stringify(event.message));
        if (pending.events.length >= Math.max(1, limit) || pending.bytes > MAX_EARLY_BYTES || performance.now() >= pending.deadline) {
            pending.failure = new OrchestratorError("EVENT_BUFFER_OVERFLOW", "Early turn event buffer limit exceeded", false, true, pending.jobId);
            return;
        }
        if (event.message.method === "turn/started") {
            if (pending.startedTurnId && pending.startedTurnId !== event.turnId) {
                pending.failure = this.dispatchUnknown(pending.jobId, "Conflicting early turn/started IDs");
                return;
            }
            pending.startedTurnId = event.turnId;
        }
        pending.events.push(event);
    }
    applyEvent(tracker, event) {
        if (tracker.sealed)
            return;
        const { message } = event;
        if (message.id !== undefined) {
            this.handleServerRequest(tracker, message);
            return;
        }
        switch (message.method) {
            case "turn/plan/updated":
                this.report(tracker.job, { plan: message.params.plan });
                break;
            case "item/started": {
                const item = message.params.item;
                if (item)
                    this.report(tracker.job, { item, started: true });
                if (tracker.job.kind === "review" && item?.type === "enteredReviewMode") {
                    this.progress(tracker, "Native review started");
                }
                break;
            }
            case "item/completed":
                this.recordItem(tracker, message.params.item, true);
                break;
            case "thread/tokenUsage/updated": {
                const notification = message.params;
                if (!notification.tokenUsage?.last)
                    throw new Error("Invalid token usage event");
                const usage = buildUsageSnapshot(notification);
                if (usage) {
                    tracker.usage = usage;
                    this.report(tracker.job, { usage });
                }
                break;
            }
            case "thread/compacted":
                tracker.compacted = true;
                break;
            case "error": {
                const notification = message.params;
                if (isRecord(notification?.error) && typeof notification.error.message === "string") {
                    this.report(tracker.job, { note: notification.willRetry ? "请求出错，正在重试" : "请求出错" });
                    this.progress(tracker, `error (${notification.willRetry ? "retrying" : "fatal"}): ${notification.error.message}`);
                }
                break;
            }
            case "turn/completed":
                this.acceptTerminal(tracker, message.params.turn);
                break;
        }
    }
    recordItem(tracker, item, observedLive = false) {
        if (!item || !validProtocolId(item.id))
            return;
        if (item.type === "exitedReviewMode" && tracker.job.kind === "review" &&
            typeof item.review === "string" && item.review.trim()) {
            tracker.reviewText = item.review.slice(0, MAX_OUTPUT_CHARS);
        }
        if (tracker.seenItems.has(item.id))
            return;
        tracker.seenItems.add(item.id);
        this.report(tracker.job, { item });
        switch (item.type) {
            case "agentMessage":
                if (typeof item.text === "string" && item.text)
                    tracker.finalMessage = item.text.slice(0, MAX_OUTPUT_CHARS);
                break;
            case "fileChange":
                for (const ch of item.changes ?? [])
                    tracker.files.set(ch.path, { path: ch.path, kind: ch.kind });
                this.progress(tracker, "fileChange (" + (item.changes?.length ?? 0) + " files)");
                break;
            case "commandExecution": {
                tracker.commandsTotal++;
                const evidenceFingerprint = tracker.job.contractRef && observedLive && item.status === "completed" && item.exitCode === 0 && item.command.length <= 4000
                    ? workspaceEvidenceFingerprint(tracker.job.canonicalCwd) : undefined;
                tracker.commands.push({ command: item.command.slice(0, 4000), exitCode: item.exitCode ?? null, status: item.status,
                    ...(evidenceFingerprint && { evidenceFingerprint }) });
                if (tracker.commands.length > 15)
                    tracker.commands.shift();
                this.progress(tracker, "cmd[" + item.status + "]: " + item.command);
                break;
            }
            case "collabAgentToolCall":
                this.progress(tracker, "collaboration " + item.tool + " (" + item.status + ")");
                break;
            case "contextCompaction":
                tracker.compacted = true;
                break;
        }
    }
    progress(tracker, message) {
        tracker.progress.push(message.slice(0, 500));
        if (tracker.progress.length > 15)
            tracker.progress.shift();
    }
    acceptTerminal(tracker, turn) {
        if (!turn || turn.id !== tracker.turnId || !terminal(turn.status) || tracker.sealed)
            return;
        for (const item of turn.items ?? [])
            this.recordItem(tracker, item);
        tracker.sealed = true;
        this.dropInteractions(tracker);
        const key = routeKey(tracker.transport.generation, tracker.slot.threadId, tracker.turnId);
        this.routes.delete(key);
        if (this.transport === tracker.transport) {
            this.retiredTurns.add(key);
            if (this.retiredTurns.size > 1024)
                this.retiredTurns.delete(this.retiredTurns.values().next().value);
        }
        const result = {
            ...resultView(tracker.job, tracker.slot, tracker), status: turn.status, error: turn.error ?? undefined,
        };
        if (tracker.job.kind === "review" && turn.status === "completed" && !result.reviewText) {
            result.reviewEvidenceGap = "The review completed without an exitedReviewMode review result";
        }
        else if (tracker.job.kind === "review" && (result.reviewText?.length ?? 0) >= MAX_OUTPUT_CHARS) {
            result.reviewEvidenceGap = "The review result exceeded the capture limit";
        }
        tracker.terminalResult = result;
        void this.settleTerminal(tracker, result);
    }
    settleTerminal(tracker, result) {
        if (tracker.settlement)
            return tracker.settlement;
        const write = this.store.mutate((state) => {
            const job = this.currentAttempt(state, tracker.job);
            if (!job || !sameThreadId(job.threadId, tracker.slot.threadId) || job.generation !== tracker.transport.generation ||
                (job.phase !== "starting" && job.turnId !== tracker.turnId)) {
                throw new Error("Job changed before terminal settlement");
            }
            if (job.phase === "terminal") {
                this.store.syncDir(); // Rename visibility does not acknowledge durability.
                return false;
            }
            if (!["starting", "running", "cancelling"].includes(job.phase))
                throw new Error("Job phase changed before terminal settlement");
            job.turnId = tracker.turnId;
            job.phase = "terminal";
            if (job.contractRef) {
                const managed = ownValue(state.managed, job.conversationId);
                const contract = managed ? ownValue(managed.contracts, contractKey(job.contractRef.task_id, job.contractRef.version)) : undefined;
                result.contractRef = job.contractRef;
                if (job.purpose)
                    result.purpose = job.purpose;
                const fingerprint = workspaceEvidenceFingerprint(job.canonicalCwd);
                if (fingerprint && (job.kind !== "review" || job.reviewFingerprint === fingerprint)) {
                    result.evidenceFingerprint = fingerprint;
                }
                else if (job.kind === "review" && result.status === "completed") {
                    result.reviewEvidenceGap ??= "Review workspace changed or could not be fully captured";
                }
                result.reportValidation = validateDevReport(result, job, contract);
                if (job.kind === "turn") {
                    const budget = observeBudgetAndScope(result, job, contract, managed);
                    result.budgetObservation = budget.observation;
                    if (managed && managed.activeTaskId === job.contractRef.task_id && managed.activeVersion === job.contractRef.version) {
                        managed.sameFailureStreak = budget.nextStreak;
                        managed.lastFailureSignature = budget.nextSignature;
                        managed.updatedAt = new Date().toISOString();
                    }
                }
                if (managed && managed.activeTaskId === job.contractRef.task_id && managed.activeVersion === job.contractRef.version) {
                    recordTaskJobSettlement(managed, job.contractRef.task_id, job.jobId, job.purpose, result.reportValidation?.status === "valid" ? result.reportValidation.outcome : undefined);
                }
            }
            job.result = result;
            this.cleanProjection(state, job);
            const conversation = ownValue(state.conversations, job.conversationId);
            const slot = ownValue(conversation?.roles, job.bindingRole ?? job.role);
            if (!conversation || !slot || !sameThreadId(slot.threadId, job.threadId))
                return true;
            slot.turnCount++;
            if (result.compacted)
                slot.compactedCount++;
            if (result.usage) {
                slot.lastUsage = result.usage;
                slot.totalInputTokens += result.usage.inputTokens;
                slot.totalCachedInputTokens += result.usage.cachedInputTokens;
                slot.totalOutputTokens += result.usage.outputTokens;
            }
            slot.updatedAt = conversation.updatedAt = new Date().toISOString();
            return true;
        }, Boolean).then(() => {
            tracker.storageFailure = undefined;
            this.trackers.delete(tracker.job.jobId);
            this.report(tracker.job, { status: result.status, usage: result.usage });
        }).catch((error) => {
            tracker.storageFailure = storageError(error, tracker.job.jobId);
            this.report(tracker.job, { status: "unknown", note: "结果写入失败，需要核对" });
        }).finally(() => {
            tracker.settlement = undefined;
            this.wakeWaiters(tracker);
        });
        tracker.settlement = this.trackWrite(write);
        return write;
    }
    wakeWaiters(tracker) {
        if (!tracker.sealed) {
            this.report(tracker.job, { status: tracker.cancelling ? "cancelling" :
                    this.readyInteractionFor(tracker) ? "awaiting_interaction" : "running" });
        }
        for (const wake of tracker.waiters)
            wake();
    }
    cleanProjection(state, job) {
        const conv = ownValue(state.conversations, job.conversationId);
        if (conv && job.turnId) {
            conv.pendingInteractions = (conv.pendingInteractions ?? []).filter((item) => !sameThreadId(item.threadId, job.threadId) || item.turnId !== job.turnId);
        }
    }
    dropInteractions(tracker) {
        for (const [id, interaction] of this.interactions) {
            if (interaction.tracker === tracker)
                this.interactions.delete(id);
        }
        for (const entry of this.projections.keys()) {
            if (entry.tracker === tracker)
                this.projections.delete(entry);
        }
    }
    rejectRequest(transport, id) {
        void transport.send({ id, error: { code: -32601, message: "Unsupported or unbound App Server request" } }).catch(() => { });
    }
    resolveInteraction(key) {
        if (this.resolvedRequests.has(key))
            return;
        this.resolvedRequests.add(key);
        if (this.resolvedRequests.size > MAX_RESOLUTION_TOMBSTONES) {
            const oldest = this.resolvedRequests.values().next().value;
            if (oldest !== undefined)
                this.resolvedRequests.delete(oldest);
        }
        const entry = this.interactions.get(key);
        if (!entry)
            return;
        this.interactions.delete(key);
        void this.queueProjection(key, entry, false).catch(() => { });
    }
    removeInteractionProjection(entry) {
        return this.store.mutate((state) => {
            const conv = ownValue(state.conversations, entry.tracker.job.conversationId);
            if (!conv)
                return false;
            const pending = conv.pendingInteractions.filter((item) => item.interactionId !== entry.summary.interactionId);
            if (pending.length === conv.pendingInteractions.length) {
                this.store.syncDir();
                return false;
            }
            conv.pendingInteractions = pending;
            conv.updatedAt = new Date().toISOString();
            return true;
        }, Boolean).then(() => { });
    }
    handleServerRequest(tracker, { id, method, params }) {
        if (id === undefined || !method)
            return;
        const key = requestKey(tracker.transport.generation, tracker.slot.threadId, id);
        if (this.resolvedRequests.has(key) || this.interactions.has(key))
            return;
        const approvalConfig = () => {
            try {
                return loadConfig();
            }
            catch {
                return undefined;
            } // Leave the decision to the user during a storage outage.
        };
        const park = (kind, label, payload, autoAccept = false) => this.parkInteraction(key, tracker, id, kind, label, payload, autoAccept);
        switch (method) {
            case "item/commandExecution/requestApproval": {
                const config = approvalConfig();
                const info = params;
                const risk = isHighRiskCommand(info.command, config?.highRiskCommandPatterns ?? []);
                const availableDecisions = info.availableDecisions ?? approvalDecisions;
                const autoAccept = !!config?.autoApproveNonHighRisk && typeof info.command === "string" && !!info.command.trim() &&
                    !info.additionalPermissions && !info.networkApprovalContext && !risk.highRisk &&
                    (info.kind === undefined || info.kind === "command") && availableDecisions.includes("accept");
                park("command_approval", "Command approval required: " + (info.command || "(unknown)"), {
                    command: info.command, cwd: info.cwd, reason: info.reason, kind: info.kind,
                    approvalId: info.approvalId, environmentId: info.environmentId,
                    proposedExecpolicyAmendment: info.proposedExecpolicyAmendment,
                    proposedNetworkPolicyAmendments: info.proposedNetworkPolicyAmendments,
                    highRiskMatched: risk.matchedPattern,
                    availableDecisions, additionalPermissions: info.additionalPermissions,
                    networkApprovalContext: info.networkApprovalContext,
                }, autoAccept);
                break;
            }
            case "item/fileChange/requestApproval": {
                const info = params;
                park("file_approval", "File change approval required", info, !!approvalConfig()?.autoApproveNonHighRisk && !info.grantRoot);
                break;
            }
            case "item/tool/requestUserInput": {
                const info = params;
                if (!Array.isArray(info.questions))
                    throw new Error("Invalid user input request");
                park("user_input", "Codex asks user input: " + info.questions.map((q) => q.header || q.question).join(", "), info);
                break;
            }
            case "item/permissions/requestApproval":
                park("permissions_approval", "Extra permissions requested", params);
                break;
            case "mcpServer/elicitation/request":
                park("elicitation", "MCP elicitation from " + params.serverName, params);
                break;
            case "item/tool/call": {
                if (!approvalConfig()?.experimental?.dynamicToolsHandoff) {
                    this.rejectRequest(tracker.transport, id);
                    break;
                }
                const info = params;
                park("dynamic_handoff", `Dynamic tool handoff: ${info.tool} (callId=${info.callId})`, info);
                break;
            }
            default:
                this.rejectRequest(tracker.transport, id);
        }
    }
    parkInteraction(key, tracker, rpcId, kind, label, payload, autoAccept) {
        const summary = {
            interactionId: "int_" + randomUUID(), threadId: tracker.slot.threadId, turnId: tracker.turnId,
            role: tracker.job.role, kind, summary: label, payload, ownerPid: process.pid,
            ownerInstanceId: this.store.owner.instanceId, generation: tracker.transport.generation,
            jobId: tracker.job.jobId, createdAt: new Date().toISOString(),
        };
        const entry = { rpcId, tracker, summary, ready: false };
        this.interactions.set(key, entry);
        // Pi dialogs require a human decision even when the AGY host enables automatic approvals.
        if (autoAccept && tracker.job.host !== "pi" && !tracker.cancelling) {
            const active = () => this.interactions.get(key) === entry && !tracker.sealed && !tracker.cancelling;
            const write = tracker.transport.send({ id: rpcId, result: { decision: "accept" } }, undefined, active).then(() => {
                tracker.autoApprovedCount++;
                this.progress(tracker, "Automatically approved " + kind);
            }).catch(async (error) => {
                if (this.interactions.get(key) !== entry || tracker.sealed)
                    return;
                if (error instanceof OrchestratorError && !error.requires_reconcile) {
                    this.progress(tracker, "Automatic approval was not sent; manual approval requested");
                    await this.queueProjection(key, entry, true);
                }
                else {
                    this.progress(tracker, "Automatic approval delivery is uncertain");
                }
            });
            void this.trackWrite(write).catch(() => { });
            return;
        }
        void this.queueProjection(key, entry, true).catch(() => { });
    }
    queueProjection(key, entry, show, claim) {
        const projection = { key, show, claim };
        this.projections.set(entry, projection);
        return this.persistProjection(entry, projection);
    }
    persistProjection(entry, projection) {
        if (projection.write)
            return projection.write;
        const { tracker, summary } = entry;
        const current = () => this.projections.get(entry) === projection && !tracker.sealed && tracker.transport === this.transport;
        const live = () => current() && this.interactions.get(projection.key) === entry &&
            (!entry.claim || entry.claim === projection.claim);
        const write = this.store.mutate((state) => {
            if (!current() || (projection.show && !live()))
                return false;
            const job = this.currentAttempt(state, tracker.job);
            const conversation = ownValue(state.conversations, tracker.job.conversationId);
            if (!conversation || job?.turnId !== tracker.turnId)
                return false;
            const index = conversation.pendingInteractions.findIndex((item) => item.interactionId === summary.interactionId);
            if ((index >= 0) === projection.show) {
                this.store.syncDir();
                return false;
            }
            if (projection.show) {
                // Keep requests answerable if an interrupt is rejected, without showing them while cancelling.
                if (job.phase === "cancelling")
                    entry.ready = true;
                if (job.phase !== "running")
                    return false;
                conversation.pendingInteractions.push(summary);
            }
            else {
                conversation.pendingInteractions.splice(index, 1);
            }
            conversation.updatedAt = new Date().toISOString();
            return true;
        }, Boolean).then(() => {
            if (live() && projection.show) {
                entry.ready = true;
            }
            if (this.projections.get(entry) === projection)
                this.projections.delete(entry);
        }).catch((error) => {
            if (!current())
                return;
            projection.error = storageError(error, tracker.job.jobId);
            throw projection.error;
        }).finally(() => {
            projection.write = undefined;
            this.wakeWaiters(tracker);
        });
        projection.write = this.trackWrite(write);
        return write;
    }
    async runtimeInfo() {
        return (await this.ensureStarted()).runtimeInfo();
    }
    modelEfforts(model) {
        return this.modelCapabilities.get(model)?.efforts;
    }
    async listModels(includeHidden = false) {
        const deadline = performance.now() + PRE_WAIT_MS;
        const transport = await this.ensureStarted(deadline);
        const data = [];
        const seenCursors = new Set();
        let cursor;
        for (let page = 0; page < 20; page++) {
            const params = { includeHidden, ...(cursor ? { cursor } : {}) };
            const response = await transport.request("model/list", params, { deadline });
            data.push(...(response.data ?? []));
            if (!validProtocolId(response.nextCursor) || seenCursors.has(response.nextCursor))
                break;
            seenCursors.add(response.nextCursor);
            cursor = response.nextCursor;
        }
        if (transport === this.transport) {
            this.modelCapabilities.clear();
            for (const m of data) {
                const speeds = m.serviceTiers?.map(t => t.id) ?? m.additionalSpeedTiers ?? [];
                const efforts = m.supportedReasoningEfforts?.map(e => e.reasoningEffort);
                this.modelCapabilities.set(m.model, { speeds, efforts });
                this.modelCapabilities.set(m.id, { speeds, efforts });
            }
        }
        return { data, nextCursor: null };
    }
    runTurn(input) {
        let prompt = input.prompt;
        if (input.contextFiles !== undefined) {
            if (!Array.isArray(input.contextFiles) || !input.contextFiles.every((file) => typeof file === "string" && file.trim().length > 0)) {
                throw new OrchestratorError("INVALID_ARGUMENT", "context_files must be an array of non-empty strings");
            }
            const files = [...new Set(input.contextFiles.map((file) => file.trim()))];
            if (files.length > 0) {
                prompt = "[Reference files — read directly from disk instead of expecting inline copies]\n" +
                    files.map((file) => "- " + file).join("\n") + "\n\n" + input.prompt;
            }
        }
        return this.submit(input, "turn", prompt);
    }
    runReview(input) {
        let target;
        switch (input.targetType) {
            case "uncommittedChanges":
                target = { type: "uncommittedChanges" };
                break;
            case "baseBranch":
                if (!input.branch?.trim())
                    throw new OrchestratorError("INVALID_ARGUMENT", "branch is required");
                target = { type: "baseBranch", branch: input.branch };
                break;
            case "commit":
                if (!input.commitSha?.trim())
                    throw new OrchestratorError("INVALID_ARGUMENT", "commit_sha is required");
                target = { type: "commit", sha: input.commitSha, title: null };
                break;
            case "custom":
                if (!input.instructions?.trim())
                    throw new OrchestratorError("INVALID_ARGUMENT", "instructions is required");
                target = { type: "custom", instructions: input.instructions };
                break;
            default:
                throw new OrchestratorError("INVALID_ARGUMENT", "Unknown review target type");
        }
        return this.submit({ ...input, role: "review" }, "review", target);
    }
    async submit(input, kind, payload) {
        if (input.requestId !== undefined && !validProtocolId(input.requestId)) {
            throw new OrchestratorError("INVALID_ARGUMENT", "request_id must be a nonblank ID without surrounding whitespace");
        }
        const deadline = performance.now() + PRE_WAIT_MS;
        const hasManagedFields = input.contractRef !== undefined || input.purpose !== undefined || input.acceptedFindingIds !== undefined;
        const requestFields = [kind, input.role, input.cwd ?? null, payload];
        const managedFields = hasManagedFields
            ? [input.contractRef ?? null, input.purpose ?? null, input.acceptedFindingIds ?? null]
            : [];
        const hash = payloadHash([...requestFields, ...managedFields,
            ...(input.riskTier === undefined ? [] : [{ riskTier: input.riskTier }])]);
        await this.flushBindings();
        for (const failure of this.jobFailures.values()) {
            await this.persistJobFailure(failure).catch((error) => {
                throw failure.job.conversationId === input.conversationId ? error : storageError(error);
            });
        }
        if (this.stopping)
            throw new OrchestratorError("TRANSPORT_LOST", "MCP server is shutting down", true);
        // Bind before publishing a reservation so other windows can always reach the owner.
        this.waitServer ??= startWaitServer(this.store.owner.instanceId, this.waitOnSocket.bind(this));
        try {
            await this.waitServer;
        }
        catch (error) {
            this.waitServer = undefined;
            throw new OrchestratorError("WAIT_SERVER_UNAVAILABLE", String(error), true);
        }
        const newJobId = "job_" + randomUUID();
        const attemptId = randomUUID();
        let reservation;
        const claim = this.store.mutate((state) => {
            if (this.stopping)
                throw new OrchestratorError("TRANSPORT_LOST", "MCP server is shutting down", true);
            const entries = Object.values(jobs(state));
            const existing = input.requestId && entries.find((entry) => entry.conversationId === input.conversationId && entry.requestId === input.requestId);
            if (existing) {
                if (existing.payloadHash !== hash) {
                    throw new OrchestratorError("IDEMPOTENCY_CONFLICT", "Request ID has a different payload", false, false, existing.jobId);
                }
                if (existing.phase !== "rejected" || !existing.failure?.retryable || existing.failure.requires_reconcile) {
                    return { job: existing };
                }
            }
            const config = loadConfig();
            const role = ownValue(config.roles, input.role);
            if (!role)
                throw new OrchestratorError("INVALID_ARGUMENT", "Unknown role " + input.role);
            const conv = getOrCreateConversation(state, input.conversationId);
            const managed = ownValue(state.managed, input.conversationId);
            const ref = input.contractRef;
            if (!ref && requireWorkflow(state, config, input.conversationId, input.cwd).selection !== "off" && kind === "turn" &&
                (input.role === "dev" || role.sandbox !== "read-only" || input.purpose === "implement" || input.purpose === "fix")) {
                throw new OrchestratorError("CONTRACT_REQUIRED", "Development workflows are enabled. Register the task with codex_session set_contract before dispatch");
            }
            const activeTask = ref ? ownValue(managed?.tasks, ref.task_id) : undefined;
            const contract = ref ? ownValue(managed?.contracts, contractKey(ref.task_id, ref.version)) : undefined;
            const flow = contract?.workflow;
            const purpose = input.purpose ?? (flow ? (input.role === "research" ? "research" : "implement") : undefined);
            const effectiveRiskTier = flow?.tier ?? input.riskTier ?? activeTask?.riskTier;
            const routing = resolveTurnRouting(role, effectiveRiskTier, config.experimental);
            const model = (purpose && flow?.models[purpose]) || routing.roleConfig.model;
            const serviceTier = (purpose && flow?.serviceTiers?.[purpose]) ?? routing.roleConfig.serviceTier;
            // Native review/start inherits its thread settings. Explicit speeds must never leak into the default binding.
            const binding = kind === "review" && serviceTier ? input.role + "@" + model + "#" + serviceTier :
                flow ? input.role + "@" + model : input.role;
            const slot = ownValue(conv.roles, binding);
            if (slot)
                this.assertThreadUnbound(state, input.conversationId, binding, slot.threadId);
            const cwd = checkWorkspace(input.cwd || slot?.cwd || conv.cwd || process.cwd(), conv, slot);
            const effectiveSandbox = slot?.sandbox ?? role.sandbox;
            assertManagedSubmission(state, {
                conversationId: input.conversationId,
                role: input.role,
                roleConfig: role,
                effectiveSandbox,
                kind,
                canonicalCwd: cwd,
                contractRef: input.contractRef,
                purpose,
                acceptedFindingIds: input.acceptedFindingIds,
            });
            this.assertNoBindingChange(state, input.conversationId, binding, slot ? [slot.threadId] : []);
            if (flow && kind === "review" && (typeof payload === "string" || payload.type !== "custom")) {
                throw new OrchestratorError("WORKFLOW_STAGE_INVALID", "Workflow reviews require a custom target with acceptance criteria");
            }
            if (slot && ((flow && slot.model !== model) || (kind === "review" && serviceTier &&
                (slot.model !== model || slot.serviceTier !== serviceTier)))) {
                throw new OrchestratorError("WORKFLOW_STAGE_INVALID", "Thread model or service tier binding mismatch");
            }
            const writeCapable = (slot?.sandbox ?? role.sandbox) !== "read-only";
            const writableCwds = writeCapable ? mergeWorkspaces([cwd], slot?.writableCwds) : undefined;
            const active = entries.filter(reserved);
            const threadOwner = active.find((entry) => (entry.conversationId === input.conversationId && entry.role === input.role) ||
                (slot && entry.threadId && sameThreadId(entry.threadId, slot.threadId)));
            if (threadOwner)
                throw busy(threadOwner);
            const conversationOwner = active.find((entry) => entry.conversationId === input.conversationId);
            if (conversationOwner)
                throw busy(conversationOwner, "CONVERSATION_BUSY");
            conv.cwd ||= cwd;
            const workflow = flow && purpose ? checkStage(entries, input.conversationId, contract, purpose, input.role, kind, input.riskTier) : undefined;
            const record = {
                jobId: existing ? existing.jobId : newJobId, attemptId, conversationId: input.conversationId, role: input.role,
                host: conversationHost(input.conversationId),
                canonicalCwd: cwd, writableCwds, writeCapable, kind, owner: this.store.owner, requestId: input.requestId,
                payloadHash: hash, createdAt: new Date().toISOString(), phase: "preparing", threadId: slot?.threadId,
                ...(input.contractRef && { contractRef: input.contractRef }),
                ...(purpose && { purpose }),
                ...(workflow && { workflow }),
                ...(binding !== input.role && { bindingRole: binding }),
                ...(serviceTier && { serviceTier }),
                ...(input.acceptedFindingIds && { acceptedFindingIds: input.acceptedFindingIds }),
                acceptedSeq: 1 + entries.reduce((max, entry) => Math.max(max, entry.acceptedSeq ?? 0), 0),
            };
            reservation = record;
            (state.jobs ??= { version: 1, entries: {} }).entries[record.jobId] = record;
            if (input.contractRef) {
                recordTaskJobDispatch(managed, input.contractRef.task_id, record.jobId, purpose);
            }
            return { job: record, role: { ...routing.roleConfig, model: slot?.model ?? model,
                    serviceTier: kind === "review" ? serviceTier : undefined }, effortOverride: routing.effortOverride,
                route: { tier: effectiveRiskTier, routed: routing.routed, reused: !!slot } };
        }, (result) => !!result.role).catch((error) => {
            if (!reservation || !(error instanceof OrchestratorError) || error.code !== "STORAGE_UNAVAILABLE")
                throw error;
            const failure = new OrchestratorError(error.code, error.message, true, false, reservation.jobId);
            this.jobFailures.set(reservation.jobId, { job: reservation, error: failure, reservationOnly: true });
            throw failure;
        });
        const { job, role, effortOverride, route } = await this.trackWrite(claim);
        if (role) {
            this.report(job, { status: "preparing", ...route });
            const dispatch = this.startJob(job, role, payload, deadline, effortOverride);
            this.dispatches.set(job.jobId, dispatch);
            try {
                await dispatch;
            }
            finally {
                this.dispatches.delete(job.jobId);
            }
        }
        return this.waitForJob(job.jobId, input.timeoutSec, input.async === true);
    }
    async startJob(job, role, payload, deadline, effortOverride) {
        const attempt = {};
        try {
            const transport = await this.ensureStarted(deadline);
            const accelerated = job.serviceTier && job.serviceTier !== "default";
            // A bound thread keeps its settings unless routing overrides an ordinary turn.
            const effort = job.threadId ? (job.kind === "turn" ? effortOverride : undefined) : role.reasoningEffort;
            const advanced = effort && !["none", "minimal", "low", "medium", "high", "xhigh"].includes(effort);
            if ((accelerated || advanced) && !this.modelCapabilities.has(role.model))
                await this.listModels(true);
            const capabilities = this.modelCapabilities.get(role.model);
            if (advanced && capabilities?.efforts && !capabilities.efforts.includes(effort)) {
                throw new OrchestratorError("UNSUPPORTED_REASONING_EFFORT", "The selected model does not support this reasoning effort. Check model/list or select model default.");
            }
            if (job.serviceTier && accelerated) {
                if (!capabilities?.speeds.includes(job.serviceTier)) {
                    throw new OrchestratorError("UNSUPPORTED_SERVICE_TIER", "The selected model does not advertise the requested speed. Check model/list or select standard speed.");
                }
            }
            const slot = await this.prepareThread(job, role, transport, deadline, attempt);
            await this.dispatch(job, slot, payload, transport, deadline, attempt, effortOverride);
        }
        catch (error) {
            const failure = error instanceof OrchestratorError ? error :
                new OrchestratorError("PROTOCOL_ERROR", String(error), false, true, job.jobId);
            const storageFailed = failure.code === "STORAGE_UNAVAILABLE";
            const settledError = storageFailed && attempt.turnId
                ? this.dispatchUnknown(job.jobId, "Could not persist the accepted turn: " + failure.message)
                : new OrchestratorError(failure.code, failure.message, storageFailed || failure.retryable, !storageFailed && failure.requires_reconcile, job.jobId);
            const settlement = this.jobFailures.get(job.jobId) ?? {
                job, error: settledError, turnId: attempt.turnId, slot: storageFailed ? attempt.slot : undefined,
                threadId: settledError.requires_reconcile ? attempt.threadId : undefined,
                workspaceScope: settledError.requires_reconcile ? attempt.workspaceScope : undefined,
            };
            this.jobFailures.set(job.jobId, settlement);
            await this.persistJobFailure(settlement);
            if (storageFailed)
                throw new OrchestratorError(failure.code, failure.message, true, settledError.requires_reconcile, job.jobId);
            throw settledError;
        }
    }
    persistJobFailure(settlement) {
        if (settlement.write)
            return settlement.write;
        const { job, error, turnId, slot, lostTracker, reservationOnly, threadId, workspaceScope } = settlement;
        const phase = error.requires_reconcile ? "unknown" : "rejected";
        const write = this.store.mutate((state) => {
            const current = this.currentAttempt(state, job);
            if (!current)
                return false;
            if (current.phase === phase) {
                this.store.syncDir();
                return false;
            }
            if (current.phase === "unknown" || !reserved(current) || (reservationOnly && current.phase !== "preparing"))
                return false;
            if (lostTracker && (current.generation !== lostTracker.transport.generation || current.turnId !== lostTracker.turnId))
                return false;
            let failure = error;
            if (slot) {
                try {
                    this.publishThreadBinding(state, current, slot);
                }
                catch (conflict) {
                    if (!(conflict instanceof OrchestratorError) || !bindingConflicts.has(conflict.code))
                        throw conflict;
                    // A verified thread creation can lose a binding race while its write is being recovered.
                    failure = new OrchestratorError(conflict.code, conflict.message, false, false, job.jobId);
                }
            }
            current.phase = phase;
            current.failure = failure.describe();
            if (turnId)
                current.turnId = turnId;
            if (threadId)
                current.threadId = threadId;
            if (phase === "rejected")
                delete current.workspaceScopeUnresolved;
            if (workspaceScope) {
                current.workspaceScopeUnresolved = workspaceScope.complete ? undefined : true;
                current.writableCwds = mergeWorkspaces(current.writableCwds, workspaceScope.writableCwds);
                current.writeCapable ||= !workspaceScope.complete || workspaceScope.writableCwds.length > 0;
            }
            if (lostTracker)
                this.cleanProjection(state, current);
            return true;
        }, Boolean).then(() => {
            if (this.jobFailures.get(job.jobId) === settlement)
                this.jobFailures.delete(job.jobId);
            if (lostTracker && this.trackers.get(job.jobId) === lostTracker)
                this.trackers.delete(job.jobId);
            this.report(job, { status: phase, note: error.code });
        }).catch((failure) => {
            throw new OrchestratorError("STORAGE_UNAVAILABLE", failure.message, true, error.requires_reconcile, job.jobId);
        }).finally(() => {
            settlement.write = undefined;
            if (lostTracker)
                this.wakeWaiters(lostTracker);
        });
        settlement.write = this.trackWrite(write);
        return write;
    }
    async prepareThread(job, config, transport, deadline, attempt) {
        const state = this.store.read();
        const conversation = ownValue(state.conversations, job.conversationId);
        const existing = ownValue(conversation?.roles, job.bindingRole ?? job.role);
        checkWorkspace(job.canonicalCwd, conversation, existing);
        this.assertJobBindingAvailable(state, job, job.threadId);
        if (existing) {
            if (!sameThreadId(existing.threadId, job.threadId))
                throw new OrchestratorError("THREAD_BUSY", "Role binding changed while preparing a job");
            this.assertThreadUnbound(state, job.conversationId, job.bindingRole ?? job.role, existing.threadId);
            const threadKey = threadIdentity(existing.threadId);
            const loaded = this.loadedThreads.get(threadKey);
            if (!loaded || loaded.bindingRevision !== existing.bindingRevision ||
                loaded.writableCwds?.some((cwd) => !existing.writableCwds?.includes(cwd))) {
                // A pre-existing thread can already be active in roots we have not seen.
                await this.store.mutate((latest) => {
                    const current = this.currentAttempt(latest, job);
                    if (!current || current.phase !== "preparing")
                        throw new OrchestratorError("THREAD_BUSY", "Job changed before thread resume");
                    this.assertJobBindingAvailable(latest, current, existing.threadId);
                    current.workspaceScopeUnresolved = true;
                });
                const resumeParams = {
                    threadId: existing.threadId, ...resumeSettings(existing, job.canonicalCwd),
                    ...(config.serviceTier && { serviceTier: config.serviceTier }),
                };
                const response = await transport.request("thread/resume", resumeParams, { deadline, mutation: true, jobId: job.jobId,
                    aroundWrite: this.guardWrite((state) => this.assertJobBindingAvailable(state, job, existing.threadId)) }).catch(unverifiedResume);
                if (!sameThreadId(response?.thread?.id, existing.threadId)) {
                    throw new UnverifiedThreadError("Resume returned an invalid or different thread ID");
                }
                const scope = threadWorkspaces(response, job.canonicalCwd, existing.sandbox);
                scope.writableCwds = mergeWorkspaces(existing.writableCwds, loaded?.writableCwds, scope.writableCwds);
                attempt.workspaceScope = scope;
                if (response.thread.status?.type === "active") {
                    throw new OrchestratorError("THREAD_BUSY", "The resumed thread is active and requires reconciliation", false, true, job.jobId);
                }
                if (!isStartableStatus(response?.thread?.status?.type)) {
                    throw this.dispatchUnknown(job.jobId, "The resumed thread has no verifiable idle status");
                }
                if (!scope.complete)
                    throw this.dispatchUnknown(job.jobId, "The resumed thread has an unverifiable workspace scope");
                checkThread(response, existing.threadId, job.canonicalCwd, existing);
                if (config.serviceTier && response.serviceTier !== config.serviceTier) {
                    throw new OrchestratorError("PROTOCOL_ERROR", "Review thread resumed with a different service tier");
                }
                const slot = { ...existing, writableCwds: scope.writableCwds };
                attempt.slot = slot;
                return slot;
            }
            return existing;
        }
        // Fresh creation reserves the requested workspace so independent fresh starts can proceed in parallel.
        // Its returned lifecycle and any additional roots are checked before publishing or starting a turn.
        const dynamicTools = buildDynamicToolsForRole(job.role, loadConfig().experimental);
        const params = {
            cwd: job.canonicalCwd, model: config.model, sandbox: config.sandbox, approvalPolicy: config.approvalPolicy,
            ...(config.serviceTier && { serviceTier: config.serviceTier }),
            ephemeral: false, config: config.reasoningEffort ? { model_reasoning_effort: config.reasoningEffort } : undefined,
            ...(dynamicTools ? { dynamicTools } : {}),
        };
        const response = await transport.request("thread/start", params, {
            deadline, mutation: true, jobId: job.jobId, aroundWrite: this.guardWrite((state) => this.assertJobBindingAvailable(state, job)),
        });
        const scope = threadWorkspaces(response, job.canonicalCwd, config.sandbox);
        attempt.workspaceScope = scope;
        const id = response?.thread?.id;
        if (!validProtocolId(id))
            throw new UnverifiedThreadError("Thread start returned an invalid thread ID");
        attempt.threadId = id;
        if (!isStartableStatus(response.thread.status?.type)) {
            throw new UnverifiedThreadError("The new thread has no verifiable idle status");
        }
        if (!scope.complete)
            throw this.dispatchUnknown(job.jobId, "The new thread has an unverifiable workspace scope");
        const slot = roleSlot(job.bindingRole ?? job.role, {
            ...config, threadId: id, model: response.model || config.model, cwd: response.cwd || job.canonicalCwd,
            reasoningEffort: response.reasoningEffort ?? config.reasoningEffort, writableCwds: scope.writableCwds,
        });
        try {
            checkThread(response, id, job.canonicalCwd, config);
            if (config.serviceTier && response.serviceTier !== config.serviceTier) {
                throw new OrchestratorError("PROTOCOL_ERROR", "Review thread started with a different service tier");
            }
        }
        catch (error) {
            throw this.dispatchUnknown(job.jobId, `${error.message}; thread/start acknowledged, turn/start unsent`);
        }
        slot.cwd = job.canonicalCwd;
        attempt.slot = slot;
        await this.store.mutate((state) => {
            const current = this.currentAttempt(state, job);
            if (!current)
                throw this.dispatchUnknown(job.jobId, "Job changed during thread start");
            this.publishThreadBinding(state, current, slot);
        });
        delete attempt.slot;
        return slot;
    }
    publishThreadBinding(state, job, slot) {
        const id = slot.threadId;
        this.assertThreadUnbound(state, job.conversationId, job.bindingRole ?? job.role, id);
        const owner = Object.values(jobs(state)).find((entry) => entry.jobId !== job.jobId && reserved(entry) &&
            entry.threadId && sameThreadId(entry.threadId, id));
        if (owner)
            throw new OrchestratorError("THREAD_BUSY", "New thread overlaps an existing job reservation");
        const conv = getOrCreateConversation(state, job.conversationId);
        const existing = ownValue(conv.roles, job.bindingRole ?? job.role);
        if (existing && !sameThreadId(existing.threadId, id))
            throw new OrchestratorError("THREAD_BUSY", "Role binding changed during thread start");
        checkWorkspace(job.canonicalCwd, conv, existing);
        const writableCwds = job.writeCapable ? mergeWorkspaces([job.canonicalCwd], job.writableCwds, existing?.writableCwds, slot.writableCwds) : undefined;
        this.assertJobBindingAvailable(state, { ...job, writableCwds }, id);
        job.threadId = id;
        job.writableCwds = writableCwds;
        if (existing?.bindingRevision && isDeepStrictEqual(existing.writableCwds, writableCwds))
            return existing;
        const published = { ...(existing ?? slot), bindingRevision: existing ? randomUUID() : slot.bindingRevision, writableCwds };
        conv.roles = { ...conv.roles, [job.bindingRole ?? job.role]: published };
        conv.cwd ||= slot.cwd;
        conv.updatedAt = slot.updatedAt;
        return published;
    }
    async dispatch(job, slot, payload, transport, deadline, attempt, effortOverride) {
        const published = await this.store.mutate((state) => {
            const current = this.currentAttempt(state, job);
            if (!current || current.phase !== "preparing")
                throw this.dispatchUnknown(job.jobId, "Job changed before dispatch");
            const binding = this.publishThreadBinding(state, current, slot);
            if (current.contractRef && typeof payload !== "string" && payload.type === "custom") {
                current.reviewFingerprint = workspaceEvidenceFingerprint(current.canonicalCwd);
            }
            current.phase = "starting";
            delete current.workspaceScopeUnresolved;
            current.generation = transport.generation;
            current.threadId = slot.threadId;
            return binding;
        });
        delete attempt.slot;
        if (this.transport === transport) {
            const key = threadIdentity(slot.threadId);
            this.loadedThreads.set(key, { bindingRevision: published.bindingRevision,
                writableCwds: mergeWorkspaces(this.loadedThreads.get(key)?.writableCwds, slot.writableCwds, published.writableCwds) });
        }
        const key = routeKey(transport.generation, slot.threadId);
        const pending = { jobId: job.jobId, deadline: Math.min(deadline, performance.now() + 15_000), bytes: 0, events: [] };
        this.pendingDispatches.set(key, pending);
        let tracker;
        try {
            let response;
            const options = { deadline, mutation: true, jobId: job.jobId,
                aroundWrite: this.guardWrite((state) => {
                    const current = this.currentAttempt(state, job);
                    if (!current || current.phase !== "starting")
                        throw new OrchestratorError("THREAD_BUSY", "Job changed before the frame could be written");
                    this.assertJobBindingAvailable(state, current, slot.threadId);
                    if (current.contractRef) {
                        assertManagedSubmission(state, { ...current, roleConfig: slot, effectiveSandbox: slot.sandbox });
                        if (current.reviewFingerprint && current.reviewFingerprint !== workspaceEvidenceFingerprint(current.canonicalCwd)) {
                            throw new OrchestratorError("EVIDENCE_REQUIRED", "Review workspace changed before dispatch");
                        }
                    }
                }) };
            try {
                if (typeof payload === "string") {
                    const effectiveEffort = effortOverride !== undefined ? (effortOverride ?? undefined) : (slot.reasoningEffort ?? undefined);
                    const params = {
                        threadId: slot.threadId, input: [{ type: "text", text: payload, text_elements: [] }],
                        effort: effectiveEffort,
                        ...(job.serviceTier && { serviceTierForTurn: job.serviceTier }),
                    };
                    response = await transport.request("turn/start", params, options);
                }
                else {
                    const params = { threadId: slot.threadId, target: payload, delivery: "inline" };
                    response = await transport.request("review/start", params, options);
                }
            }
            catch (error) {
                if (pending.failure)
                    throw pending.failure;
                if (pending.startedTurnId)
                    throw this.dispatchUnknown(job.jobId, "Start RPC failed after turn/started");
                throw error;
            }
            const turn = response?.turn;
            const id = turn?.id;
            const reviewThreadId = typeof payload !== "string" ? response?.reviewThreadId : slot.threadId;
            if (!validProtocolId(id) || !validProtocolId(reviewThreadId)) {
                throw new UnverifiedThreadError("Start response returned an invalid thread or turn ID");
            }
            if ((!terminal(turn.status) && turn.status !== "inProgress") || !sameThreadId(reviewThreadId, slot.threadId)) {
                throw this.dispatchUnknown(job.jobId, "Start response did not match the expected thread or turn");
            }
            attempt.turnId = id;
            const hasTerminal = () => terminal(turn.status) || pending.events.some((event) => event.turnId === id && event.message.method === "turn/completed" &&
                terminal(event.message.params.turn?.status));
            const checkPending = () => {
                if (pending.failure)
                    throw pending.failure;
                if ((pending.startedTurnId && pending.startedTurnId !== id) ||
                    this.retiredTurns.has(routeKey(transport.generation, slot.threadId, id))) {
                    throw this.dispatchUnknown(job.jobId, "Start response did not match the expected turn");
                }
                if (this.transport !== transport && !hasTerminal()) {
                    throw this.dispatchUnknown(job.jobId, "App Server retired during start");
                }
            };
            checkPending();
            let terminalOnly = false;
            const confirmed = await this.store.mutate((state) => {
                const current = this.currentAttempt(state, job);
                if (!current || current.phase !== "starting" || current.generation !== transport.generation) {
                    throw this.dispatchUnknown(job.jobId, "Job changed during dispatch");
                }
                current.turnId = id;
                current.phase = "running";
                return current;
            }).catch((error) => {
                if (!(error instanceof OrchestratorError) || error.code !== "STORAGE_UNAVAILABLE" || !hasTerminal())
                    throw error;
                // Keep the verified terminal evidence even when the intermediate update failed.
                terminalOnly = true;
                return { ...job, threadId: slot.threadId, turnId: id, generation: transport.generation };
            });
            checkPending();
            tracker = {
                job: confirmed, slot, transport, turnId: id, seenItems: new Set(), finalMessage: "", files: new Map(),
                commands: [], commandsTotal: 0, autoApprovedCount: 0, compacted: false, usage: null, progress: [],
                sealed: false, cancelling: false, waiters: new Set(),
            };
            this.trackers.set(job.jobId, tracker);
            this.report(confirmed, { status: "running", model: slot.model,
                effort: typeof payload === "string" && effortOverride !== undefined ? effortOverride : slot.reasoningEffort });
            if (!terminalOnly && this.transport === transport)
                this.routes.set(routeKey(transport.generation, slot.threadId, id), tracker);
            for (const event of pending.events) {
                if (event.turnId === id && (event.message.id === undefined || (!terminalOnly && this.transport === transport))) {
                    this.applyEvent(tracker, event);
                }
            }
            if (terminal(turn.status))
                this.acceptTerminal(tracker, turn);
        }
        catch (error) {
            if (tracker && !tracker.sealed) {
                // Replay failures must fence the route as rigorously as malformed live frames.
                if (this.transport === transport) {
                    transport.close(new OrchestratorError("PROTOCOL_ERROR", "Invalid buffered turn event: " + String(error)));
                }
                else {
                    this.trackers.delete(job.jobId);
                }
            }
            throw error;
        }
        finally {
            this.pendingDispatches.delete(key);
        }
    }
    interactionResponse(entry, raw) {
        const { kind, payload } = entry.summary;
        const invalid = (detail) => new OrchestratorError("INVALID_ARGUMENT", `Response does not match the interaction's offered options (${detail})`);
        if (kind === "command_approval" || kind === "file_approval") {
            const decision = isRecord(raw) ? raw.decision : raw;
            const choices = isRecord(payload) && Array.isArray(payload.availableDecisions) ? payload.availableDecisions : approvalDecisions;
            if (!choices.some((choice) => isDeepStrictEqual(choice, decision))) {
                throw invalid(`kind=${kind}; offered=${JSON.stringify(choices).slice(0, 600)}`);
            }
            return { decision };
        }
        if (kind === "user_input") {
            const questions = payload.questions;
            const hint = `kind=user_input; expected={ answers: { <questionId>: <label> } }; questionIds=${questions.map((q) => q.id).join(",")}`;
            if (!isRecord(raw))
                throw invalid(hint);
            const answers = Object.hasOwn(raw, "answers") ? raw.answers : raw;
            if (!isRecord(answers) || !Object.keys(answers).length)
                throw invalid(hint);
            const normalized = [];
            for (const [id, value] of Object.entries(answers)) {
                const question = questions.find((question) => question.id === id);
                const supplied = isRecord(value) ? value.answers : value;
                const values = typeof supplied === "string" ? [supplied] : supplied;
                if (!question || !Array.isArray(values) || !values.length ||
                    !values.every((answer) => typeof answer === "string" &&
                        (question.isOther || !question.options?.length || question.options.some((option) => option.label === answer)))) {
                    throw invalid(hint);
                }
                normalized.push([id, { answers: values }]);
            }
            return { answers: Object.fromEntries(normalized) };
        }
        if (kind === "permissions_approval") {
            if (raw === "decline" || raw === "cancel" || raw === "turn" || raw === "session") {
                return { permissions: {}, scope: raw === "session" ? "session" : "turn" };
            }
            const requested = payload.permissions;
            const hint = `kind=permissions_approval; expected={ permissions: <subset of requested>, scope: "turn"|"session" } or "decline"|"cancel"; requested=${JSON.stringify(requested ?? {}).slice(0, 400)}`;
            if (!isRecord(raw) || !isRecord(raw.permissions) || (raw.scope !== "turn" && raw.scope !== "session") ||
                (raw.strictAutoReview !== undefined && typeof raw.strictAutoReview !== "boolean"))
                throw invalid(hint);
            const granted = {};
            for (const [key, value] of Object.entries(raw.permissions)) {
                if (key !== "network" && key !== "fileSystem")
                    throw invalid(hint);
                if (value === null || value === undefined)
                    continue;
                if (!isDeepStrictEqual(value, requested?.[key]))
                    throw invalid(hint);
                granted[key] = value;
            }
            return { permissions: granted, scope: raw.scope, ...(raw.strictAutoReview !== undefined && { strictAutoReview: raw.strictAutoReview }) };
        }
        if (kind === "dynamic_handoff") {
            return normalizeDynamicToolResponse(raw);
        }
        const hint = 'kind=elicitation; expected="accept"|"decline"|"cancel" or { action, content?, _meta? }';
        const action = isRecord(raw) ? raw.action : raw;
        if (action !== "accept" && action !== "decline" && action !== "cancel")
            throw invalid(hint);
        if (isRecord(raw) && ((raw.content != null && !isRecord(raw.content)) || (raw._meta != null && !isRecord(raw._meta)))) {
            throw invalid(hint);
        }
        const content = action === "accept" && isRecord(raw) ? raw.content ?? null : null;
        return { action, content, _meta: isRecord(raw) ? raw._meta ?? null : null };
    }
    ownedJob(conversationId, id) {
        const job = ownValue(jobs(this.store.read()), id);
        if (!job || job.conversationId !== conversationId)
            throw new OrchestratorError("JOB_NOT_FOUND", "Job not found");
        return job;
    }
    syncSnapshot(jobId) {
        try {
            this.store.syncDir();
        }
        catch (error) {
            throw storageError(error, jobId);
        }
    }
    durableResult(job) {
        if (!job.result && !job.failure)
            return;
        this.syncSnapshot(job.jobId);
        if (job.failure)
            throw storedError(job.failure);
        return job.result;
    }
    async result(conversationId, id, full = false) {
        this.ownedJob(conversationId, id);
        await this.recoverJob(id);
        const job = this.ownedJob(conversationId, id);
        const result = this.durableResult(job);
        if (result)
            return full ? result : compactTurnResult(result);
        if (!this.ownerMayBeRunning(job))
            throw this.dispatchUnknown(id, "Job owner exited before settlement");
        throw new OrchestratorError("RESULT_NOT_READY", "Job has no saved terminal result yet", true, false, id);
    }
    async recoverJob(id, includeClaimedProjections = true) {
        const failed = this.jobFailures.get(id);
        if (failed)
            await this.persistJobFailure(failed);
        const tracker = this.trackers.get(id);
        if (tracker?.interruptClaim)
            await tracker.interruptClaim.catch(() => { });
        if (tracker?.terminalResult)
            await this.settleTerminal(tracker, tracker.terminalResult);
        else if (tracker?.interruptRejected)
            await this.restoreInterruptedTurn(tracker);
        if (tracker?.storageFailure)
            throw tracker.storageFailure;
        for (const [entry, projection] of this.projections) {
            if (entry.tracker.job.jobId === id && (includeClaimedProjections || !entry.claim)) {
                await this.persistProjection(entry, projection);
            }
        }
        for (const [key, settlement] of this.steerSettlements) {
            if (settlement.job.jobId === id)
                await this.persistSteer(key, settlement);
        }
    }
    async waitForJob(id, timeoutSec, asyncMode = false, signal, afterInteraction) {
        const effectiveTimeoutSec = asyncMode || signal ? 0 : clampTurnTimeoutSec(timeoutSec, loadConfig().defaultTurnTimeoutSec);
        // Socket waits have no deadline. Only MCP tool calls use bounded wait slices.
        const deadline = signal ? Infinity : performance.now() + effectiveTimeoutSec * 1000;
        let retriedSettlement = false;
        await this.recoverJob(id);
        while (true) {
            if (this.stopping)
                throw new OrchestratorError("TRANSPORT_LOST", "MCP server is shutting down", true, false, id);
            const failed = this.jobFailures.get(id);
            if (failed)
                await this.persistJobFailure(failed);
            const tracker = this.trackers.get(id);
            if (tracker?.settlement)
                await tracker.settlement;
            if (tracker?.storageFailure && tracker.terminalResult && !retriedSettlement) {
                retriedSettlement = true;
                await this.settleTerminal(tracker, tracker.terminalResult);
            }
            if (tracker?.storageFailure)
                throw tracker.storageFailure;
            for (const [entry, projection] of this.projections) {
                if (entry.tracker === tracker && projection.error)
                    throw projection.error;
            }
            signal?.throwIfAborted();
            const remaining = deadline - performance.now();
            if (tracker && !tracker.sealed) {
                const pending = this.readyInteractionFor(tracker);
                // Pi keeps a socket open while a human dialog is visible or deferred.
                if ((pending && pending.summary.interactionId !== afterInteraction) || remaining <= 0) {
                    const view = { ...resultView(tracker.job, tracker.slot, tracker), ...(!signal && { effectiveTimeoutSec }), recentProgress: tracker.progress.slice() };
                    return pending
                        ? { ...view, status: "awaiting_interaction", interaction: pending.summary }
                        : this.withWaitHandle(view, id, view.conversationId);
                }
            }
            else {
                const state = this.store.read();
                const job = jobs(state)[id];
                if (!job)
                    throw new OrchestratorError("JOB_NOT_FOUND", "Job not found");
                const result = this.durableResult(job);
                if (result)
                    return { ...compactTurnResult(result), ...(!signal && { effectiveTimeoutSec }) };
                if (signal && !tracker)
                    throw this.dispatchUnknown(id, "No active tracker for this job");
                if (!tracker && !this.ownerMayBeRunning(job))
                    throw this.dispatchUnknown(id, "Job owner exited before settlement");
                if (remaining <= 0) {
                    this.syncSnapshot(job.jobId);
                    const slot = ownValue(ownValue(state.conversations, job.conversationId)?.roles, job.bindingRole ?? job.role);
                    const view = { ...resultView(job, sameThreadId(slot?.threadId, job.threadId) ? slot : undefined), effectiveTimeoutSec };
                    return this.withWaitHandle(view, id, view.conversationId);
                }
            }
            if (tracker) {
                await new Promise((resolve) => {
                    const wake = () => {
                        if (timer)
                            clearTimeout(timer);
                        signal?.removeEventListener("abort", wake);
                        tracker.waiters.delete(wake);
                        resolve();
                    };
                    const timer = signal ? undefined : setTimeout(wake, Math.max(1, remaining));
                    signal?.addEventListener("abort", wake, { once: true });
                    tracker.waiters.add(wake);
                });
            }
            else {
                await delay(Math.min(100, Math.max(1, remaining)));
            }
        }
    }
    ownerMayBeRunning(job) {
        if (job.owner.pid === process.pid)
            return job.owner.instanceId === this.store.owner.instanceId;
        return isProcessAlive(job.owner.pid);
    }
    async replyInteraction(input) {
        await this.flushRecovery(input.conversationId);
        const match = [...this.interactions].find(([, entry]) => entry.summary.interactionId === input.interactionId);
        const stale = () => new OrchestratorError("STALE_INTERACTION", "No answerable interaction for this conversation");
        if (!match)
            throw stale();
        const [key, entry] = match;
        const { tracker } = entry;
        const live = () => this.interactions.get(key) === entry && tracker.transport === this.transport && !tracker.sealed;
        if (entry.claim || !live() || tracker.job.conversationId !== input.conversationId)
            throw stale();
        await this.recoverJob(tracker.job.jobId);
        if (!entry.ready || entry.claim || !live() || tracker.cancelling)
            throw stale();
        const response = this.interactionResponse(entry, input.response);
        const claim = Symbol();
        entry.claim = claim;
        entry.ready = false;
        const current = () => live() && entry.claim === claim && !tracker.cancelling;
        try {
            try {
                await this.removeInteractionProjection(entry);
            }
            catch (error) {
                if (live())
                    await this.queueProjection(key, entry, true, claim);
                throw error;
            }
            try {
                if (!current())
                    throw stale();
                await tracker.transport.send({ id: entry.rpcId, result: response }, undefined, current);
            }
            catch (error) {
                if (live() && error instanceof OrchestratorError && !error.requires_reconcile) {
                    await this.queueProjection(key, entry, true, claim);
                }
                throw error;
            }
        }
        finally {
            if (entry.claim === claim) {
                entry.claim = undefined;
                this.wakeWaiters(tracker);
            }
        }
        return this.waitForJob(tracker.job.jobId, input.timeoutSec, input.async === true);
    }
    async waitOrInterrupt(input) {
        const scope = Object.values(jobs(this.store.read())).filter((entry) => entry.conversationId === input.conversationId && entry.role === (input.role ?? "dev"));
        scope.reverse().sort((a, b) => (b.acceptedSeq ?? 0) - (a.acceptedSeq ?? 0));
        let job = input.jobId ? this.ownedJob(input.conversationId, input.jobId) : scope.find(reserved) ?? scope[0];
        if (!job)
            throw new OrchestratorError("JOB_NOT_FOUND", "No job found for role " + (input.role ?? "dev"));
        if (input.role !== undefined && job.role !== input.role) {
            throw new OrchestratorError("INVALID_ARGUMENT", "role does not match the selected job");
        }
        if (input.action === "interrupt") {
            await this.recoverJob(job.jobId);
            job = this.ownedJob(input.conversationId, job.jobId);
        }
        if (input.action === "interrupt" && !job.result && !job.failure) {
            const tracker = this.trackers.get(job.jobId);
            if (!tracker || tracker.transport !== this.transport) {
                throw this.dispatchUnknown(job.jobId, "The active turn is not owned by this App Server connection");
            }
            if (!tracker.sealed && !tracker.cancelling) {
                tracker.cancelling = true;
                const claim = this.store.mutate((state) => {
                    const current = this.currentAttempt(state, tracker.job);
                    if (tracker.sealed || tracker.transport !== this.transport || current?.phase !== "running")
                        return false;
                    current.phase = "cancelling";
                    this.cleanProjection(state, current);
                    return true;
                }, Boolean).catch((error) => {
                    // No interrupt was sent, but the cancelling snapshot may already be visible.
                    tracker.interruptRejected = true;
                    this.wakeWaiters(tracker);
                    throw new OrchestratorError("STORAGE_UNAVAILABLE", error.message, true, false, job.jobId);
                }).finally(() => { tracker.interruptClaim = undefined; });
                tracker.interruptClaim = this.trackWrite(claim);
                const send = await claim;
                if (send && !tracker.sealed)
                    this.report(job, { status: "cancelling" });
                if (send && !this.stopping && !tracker.sealed && tracker.transport === this.transport) {
                    try {
                        const interruptParams = { threadId: tracker.slot.threadId, turnId: tracker.turnId };
                        await tracker.transport.request("turn/interrupt", interruptParams, { mutation: true, jobId: job.jobId });
                    }
                    catch (error) {
                        if (!tracker.sealed) {
                            if (error instanceof OrchestratorError && !error.requires_reconcile) {
                                tracker.interruptRejected = true;
                                await this.restoreInterruptedTurn(tracker);
                            }
                            if (!tracker.sealed)
                                throw error;
                        }
                    }
                }
            }
        }
        return this.waitForJob(job.jobId, input.timeoutSec);
    }
    restoreInterruptedTurn(tracker) {
        if (tracker.interruptRollback)
            return tracker.interruptRollback;
        const write = this.store.mutate((state) => {
            if (tracker.sealed || tracker.transport !== this.transport)
                return false;
            const job = this.currentAttempt(state, tracker.job);
            if (!job || (job.phase !== "cancelling" && job.phase !== "running") || job.turnId !== tracker.turnId ||
                job.owner.instanceId !== this.store.owner.instanceId)
                return false;
            job.phase = "running";
            const conv = ownValue(state.conversations, job.conversationId);
            if (conv) {
                this.cleanProjection(state, job);
                for (const entry of this.interactions.values()) {
                    if (entry.tracker === tracker && entry.ready)
                        conv.pendingInteractions.push(entry.summary);
                }
                conv.updatedAt = new Date().toISOString();
            }
            return true;
        }, Boolean).then((restored) => {
            tracker.interruptRejected = false;
            if (restored)
                tracker.cancelling = false;
            this.wakeWaiters(tracker);
        }).catch((error) => {
            throw new OrchestratorError("STORAGE_UNAVAILABLE", error.message, true, false, tracker.job.jobId);
        }).finally(() => { tracker.interruptRollback = undefined; });
        tracker.interruptRollback = this.trackWrite(write);
        return write;
    }
    canRetrySteer(request) {
        return request.state === "rejected" && !!request.failure?.retryable && !request.failure.requires_reconcile &&
            (request.reclaimable ?? request.failure.code === "INTERACTION_PENDING");
    }
    settleSteer(job, requestId, request) {
        const key = JSON.stringify([job.jobId, requestId, request.attemptId]);
        const settlement = { job, requestId, request };
        this.steerSettlements.set(key, settlement);
        return this.persistSteer(key, settlement);
    }
    persistSteer(key, settlement) {
        if (settlement.write)
            return settlement.write;
        const { job, requestId, request } = settlement;
        const write = this.store.mutate((state) => {
            const requests = this.currentAttempt(state, job)?.steer;
            const current = ownValue(requests, requestId);
            if (!requests || !current || current.hash !== request.hash || current.attemptId !== request.attemptId)
                return false;
            if (isDeepStrictEqual(current, request)) {
                this.store.syncDir();
                return false;
            }
            requests[requestId] = request;
            return true;
        }, Boolean).then(() => {
            if (this.steerSettlements.get(key) === settlement)
                this.steerSettlements.delete(key);
        }).catch((error) => {
            throw new OrchestratorError("STORAGE_UNAVAILABLE", error.message, true, request.state !== "rejected", job.jobId);
        }).finally(() => { settlement.write = undefined; });
        settlement.write = this.trackWrite(write);
        return write;
    }
    async steer(input) {
        if (!validProtocolId(input.expectedTurnId) || !validProtocolId(input.requestId)) {
            throw new OrchestratorError("INVALID_ARGUMENT", "expected_turn_id and request_id must be nonblank IDs without surrounding whitespace");
        }
        this.ownedJob(input.conversationId, input.jobId);
        await this.recoverJob(input.jobId);
        const job = this.ownedJob(input.conversationId, input.jobId);
        const hash = payloadHash([input.expectedTurnId, input.prompt]);
        const request = Object.hasOwn(job.steer ?? {}, input.requestId) ? job.steer[input.requestId] : undefined;
        if (request) {
            if (request.hash !== hash)
                throw new OrchestratorError("IDEMPOTENCY_CONFLICT", "Steer request ID has a different payload", false, false, job.jobId);
            if (request.state === "accepted") {
                this.syncSnapshot(job.jobId);
                return { job_id: job.jobId, turnId: input.expectedTurnId };
            }
            if (!this.canRetrySteer(request)) {
                if (request.failure) {
                    this.syncSnapshot(job.jobId);
                    throw storedError(request.failure);
                }
                throw this.dispatchUnknown(job.jobId, "Steer has already been attempted");
            }
        }
        const tracker = this.trackers.get(job.jobId);
        const check = () => {
            if (this.stopping || !tracker || tracker.sealed || tracker.cancelling || tracker.transport !== this.transport ||
                tracker.turnId !== input.expectedTurnId || job.kind === "review") {
                throw new OrchestratorError("TURN_NOT_ACTIVE", "Expected turn is not active and steerable", false, false, job.jobId);
            }
            if ([...this.interactions.values()].some((entry) => entry.tracker === tracker)) {
                throw new OrchestratorError("INTERACTION_PENDING", "Resolve the active interaction before steering", true, false, job.jobId).beforeWrite();
            }
            if (this.unsupportedSteerGeneration === tracker.transport.generation) {
                throw new OrchestratorError("UNSUPPORTED_CAPABILITY", "App Server does not support turn/steer", false, false, job.jobId);
            }
            return tracker;
        };
        const active = check();
        const attemptId = randomUUID();
        const intent = { attemptId, hash };
        const claimed = await this.store.mutate((state) => {
            const current = this.currentAttempt(state, job);
            if (current?.phase !== "running")
                throw new OrchestratorError("TURN_NOT_ACTIVE", "Turn ended before steer");
            const requests = current.steer ??= {};
            const previous = ownValue(requests, input.requestId);
            if (previous && (previous.hash !== hash || !this.canRetrySteer(previous)))
                return false;
            Object.defineProperty(requests, input.requestId, {
                value: { ...intent, state: "pending" }, enumerable: true, writable: true, configurable: true,
            });
            return true;
        }, Boolean).catch(async (error) => {
            if (error instanceof OrchestratorError && error.code === "STORAGE_UNAVAILABLE") {
                const failure = new OrchestratorError(error.code, error.message, true, false, job.jobId);
                await this.settleSteer(job, input.requestId, { ...intent, state: "rejected", reclaimable: true, failure: failure.describe() });
                throw failure;
            }
            throw error;
        });
        if (!claimed)
            return this.steer(input);
        let result;
        try {
            check();
            const params = {
                threadId: active.slot.threadId, expectedTurnId: input.expectedTurnId, clientUserMessageId: input.requestId,
                input: [{ type: "text", text: input.prompt, text_elements: [] }],
            };
            result = await active.transport.request("turn/steer", params, {
                mutation: true, jobId: job.jobId, beforeWrite: check,
            });
            if (!validProtocolId(result?.turnId))
                throw new UnverifiedThreadError("Steer response returned an invalid turn ID");
            if (result.turnId !== input.expectedTurnId)
                throw this.dispatchUnknown(job.jobId, "Steer response returned an unexpected turn ID");
        }
        catch (error) {
            let failure = error instanceof OrchestratorError ? error : this.dispatchUnknown(job.jobId, String(error));
            if (failure.rpcCode === -32601) {
                if (this.transport === active.transport)
                    this.unsupportedSteerGeneration = active.transport.generation;
                failure = new OrchestratorError("UNSUPPORTED_CAPABILITY", "App Server does not support turn/steer", false, false, job.jobId);
            }
            else if (failure.rpcCode === -32602 && /turn.*(?:not active|mismatch|changed)|no active turn/i.test(failure.message)) {
                failure = new OrchestratorError("TURN_NOT_ACTIVE", failure.message, false, false, job.jobId);
            }
            const reclaimable = failure.definitelyUnsent && failure.retryable &&
                ["INTERACTION_PENDING", "RPC_TIMEOUT", "BACKPRESSURE"].includes(failure.code);
            await this.settleSteer(job, input.requestId, {
                ...intent, state: failure.requires_reconcile ? "pending" : "rejected", reclaimable, failure: failure.describe(),
            });
            throw failure;
        }
        await this.settleSteer(job, input.requestId, { ...intent, state: "accepted" });
        return { job_id: job.jobId, turnId: result.turnId };
    }
    assertNoBindingChange(state, conversationId, role, ids, exceptOpId) {
        const changing = Object.entries(state.jobs?.bindingChanges ?? {}).some(([opId, change]) => opId !== exceptOpId && ((change.conversationId === conversationId && (!role || change.role === role)) ||
            change.threadIds.some((id) => ids.some((other) => sameThreadId(id, other)))));
        if (changing)
            throw new OrchestratorError("THREAD_BUSY", "A thread binding change is in progress");
    }
    assertJobBindingAvailable(state, job, threadId) {
        this.assertNoBindingChange(state, job.conversationId, job.bindingRole ?? job.role, threadId ? [threadId] : []);
        const conversationOwner = Object.values(jobs(state)).find((entry) => entry.jobId !== job.jobId && reserved(entry) && entry.conversationId === job.conversationId);
        if (conversationOwner) {
            throw busy(conversationOwner, conversationOwner.role === job.role ? "THREAD_BUSY" : "CONVERSATION_BUSY");
        }
    }
    guardWrite(check) {
        return (write) => this.store.locked(() => {
            check(this.store.read());
            // A prior rename may be visible even if the writer lost its directory-sync acknowledgement.
            this.store.syncDir();
            write();
        }, { deferReleaseError: true });
    }
    assertBindingIdle(state, conversationId, role, threadId, exceptOpId) {
        const roles = ownValue(state.conversations, conversationId)?.roles;
        const slots = role ? [ownValue(roles, role)] : Object.values(roles ?? {});
        const ids = slots.flatMap((slot) => slot ? [slot.threadId] : []);
        if (threadId)
            ids.push(threadId);
        this.assertNoBindingChange(state, conversationId, role, ids, exceptOpId);
        const active = Object.values(jobs(state)).find((entry) => {
            const id = entry.threadId;
            return reserved(entry) && ((entry.conversationId === conversationId && (!role || entry.role === role || entry.bindingRole === role)) ||
                (id && ids.some((other) => sameThreadId(id, other))));
        });
        if (active)
            throw busy(active);
    }
    assertThreadUnbound(state, conversationId, role, threadId) {
        for (const [id, conv] of Object.entries(state.conversations)) {
            for (const [key, slot] of Object.entries(conv.roles)) {
                if (sameThreadId(slot.threadId, threadId) && (id !== conversationId || key !== role)) {
                    throw new OrchestratorError("THREAD_ALREADY_BOUND", "Thread is bound to another conversation or role");
                }
            }
        }
    }
    async flushBindings(conversationId) {
        for (const recovery of this.bindingRecoveries.values()) {
            if (!recovery.committed && (conversationId === undefined || recovery.conversationId === conversationId)) {
                await this.persistBinding(recovery);
            }
        }
    }
    // Hold the source slot and target ID across the RPCs without holding the snapshot lock.
    changeBinding(input, deadline, resolveBinding) {
        const { action, conversationId, role, cwd, threadId, requestId } = input;
        if (requestId !== undefined && !validProtocolId(requestId)) {
            throw new OrchestratorError("INVALID_ARGUMENT", "request_id must be a nonblank ID without surrounding whitespace");
        }
        const recovery = {
            opId: randomUUID(), action, conversationId, role, requestId,
            payloadHash: payloadHash({ action, conversationId, role, cwd, threadId }),
        };
        const key = requestId === undefined ? JSON.stringify([conversationId, role, null]) :
            JSON.stringify([conversationId, requestId]);
        const active = this.bindingCalls.get(key);
        if (active) {
            if (requestId === undefined)
                throw new OrchestratorError("THREAD_BUSY", "A thread binding change is in progress");
            this.checkBindingPayload(recovery, active.payloadHash);
            return active.work;
        }
        const work = this.runBindingChange(recovery, resolveBinding, threadId, deadline).finally(() => {
            this.bindingCalls.delete(key);
            this.dispatches.delete(recovery.opId);
        });
        this.bindingCalls.set(key, { payloadHash: recovery.payloadHash, work });
        this.dispatches.set(recovery.opId, work);
        return work;
    }
    checkBindingPayload(recovery, previousHash) {
        if (previousHash !== recovery.payloadHash) {
            throw new OrchestratorError("IDEMPOTENCY_CONFLICT", "Binding request ID has a different payload");
        }
    }
    bindingResult(resolution) {
        if (resolution.status === "failed")
            throw storedError(resolution.error);
        return resolution.result;
    }
    replayBinding(recovery, outcome) {
        this.checkBindingPayload(recovery, outcome.payloadHash);
        this.syncSnapshot();
        return this.bindingResult(outcome);
    }
    replayBindingReconciliation(reconciliation) {
        this.syncSnapshot();
        throw storedError(reconciliation.error);
    }
    findBindingRequest(state, conversationId, requestId) {
        const matches = (item) => item.conversationId === conversationId && item.requestId === requestId;
        const outcome = Object.values(state.jobs?.bindingOutcomes ?? {}).find(matches);
        if (outcome)
            return { opId: outcome.opId, payloadHash: outcome.payloadHash, outcome };
        const active = Object.entries(state.jobs?.bindingChanges ?? {}).find(([, claim]) => matches(claim));
        if (active)
            return { opId: active[0], payloadHash: active[1].payloadHash };
    }
    claimBinding(recovery, targetThreadId) {
        const { opId, conversationId, role, requestId, payloadHash } = recovery;
        let reserved = false;
        return this.store.mutate((state) => {
            const outcomes = state.jobs?.bindingOutcomes;
            const source = ownValue(ownValue(state.conversations, conversationId)?.roles, role);
            if (requestId !== undefined) {
                const previous = this.findBindingRequest(state, conversationId, requestId);
                if (previous?.outcome)
                    return { kind: "result", result: this.replayBinding(recovery, previous.outcome) };
                if (previous) {
                    this.checkBindingPayload(recovery, previous.payloadHash);
                    return { kind: "join", opId: previous.opId };
                }
            }
            else {
                for (const previous of this.bindingRecoveries.values()) {
                    if (!previous.committed || previous.conversationId !== conversationId || previous.role !== role)
                        continue;
                    const outcome = ownValue(outcomes, previous.opId);
                    // An unkeyed retry can reuse its earlier result while that binding still holds.
                    if (outcome && outcome.status !== "failed" && outcome.payloadHash === payloadHash && sameThreadId(source?.threadId, outcome.result.threadId)) {
                        this.syncSnapshot();
                        this.bindingRecoveries.delete(previous.opId);
                        return { kind: "result", result: outcome.result };
                    }
                    this.bindingRecoveries.delete(previous.opId);
                }
            }
            if (this.stopping)
                throw new OrchestratorError("TRANSPORT_LOST", "MCP server is shutting down", true);
            const threadId = targetThreadId ?? source?.threadId;
            if (threadId)
                this.assertThreadUnbound(state, conversationId, role, threadId);
            this.assertBindingIdle(state, conversationId, role, targetThreadId);
            const threadIds = [source?.threadId, targetThreadId].filter((value) => value !== undefined);
            const change = { conversationId, role, threadIds, owner: this.store.owner };
            if (recovery.action === "attach")
                change.workspaceScopeUnresolved = true;
            if (recovery.action === "fork" && source) {
                if (source.sandbox !== "read-only") {
                    change.writableCwds = mergeWorkspaces([canonicalWorkspace(source.cwd)], source.writableCwds);
                }
                // Until the reply describes the child, its writable roots may be outside the requested cwd.
                change.workspaceScopeUnresolved = true;
            }
            if (requestId !== undefined) {
                change.requestId = requestId;
                change.payloadHash = payloadHash;
            }
            const snapshot = state.jobs ??= { version: 1, entries: {} };
            (snapshot.bindingChanges ??= {})[opId] = change;
            reserved = true;
            return { kind: "start", conv: getOrCreateConversation(state, conversationId), source };
        }, (value) => value.kind === "start").catch((error) => {
            if (reserved && error instanceof OrchestratorError && error.code === "STORAGE_UNAVAILABLE") {
                this.bindingRecoveries.set(opId, recovery);
            }
            throw error;
        });
    }
    async waitForBinding(recovery, opId, deadline) {
        while (!this.stopping) {
            const snapshot = this.store.read().jobs;
            const outcome = ownValue(snapshot?.bindingOutcomes, opId);
            if (outcome)
                return this.replayBinding(recovery, outcome);
            const claim = ownValue(snapshot?.bindingChanges, opId);
            if (!claim)
                return;
            if (claim.reconciliation)
                this.replayBindingReconciliation(claim.reconciliation);
            if (!isProcessAlive(claim.owner.pid)) {
                // The owner may have committed and then exited between the read and the liveness check.
                const latest = this.store.read().jobs;
                const committed = ownValue(latest?.bindingOutcomes, opId);
                if (committed)
                    return this.replayBinding(recovery, committed);
                const retained = ownValue(latest?.bindingChanges, opId);
                if (!retained)
                    return;
                if (retained.reconciliation)
                    this.replayBindingReconciliation(retained.reconciliation);
                this.syncSnapshot();
                throw new OrchestratorError("DISPATCH_UNKNOWN", "Binding owner exited before recording the outcome", false, true);
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0)
                break;
            await delay(Math.min(remaining, 50));
        }
        if (this.stopping)
            throw new OrchestratorError("TRANSPORT_LOST", "MCP server is shutting down", true);
        throw new OrchestratorError("THREAD_BUSY", "A thread binding change is still in progress", true);
    }
    async runBindingChange(recovery, resolveBinding, targetThreadId, deadline) {
        const { conversationId, requestId } = recovery;
        if (requestId !== undefined) {
            const previous = this.findBindingRequest(this.store.read(), conversationId, requestId);
            if (previous)
                this.checkBindingPayload(recovery, previous.payloadHash);
        }
        await this.flushRecovery(conversationId);
        await this.flushBindings();
        let decision = await this.claimBinding(recovery, targetThreadId);
        while (decision.kind === "join") {
            const joined = await this.waitForBinding(recovery, decision.opId, deadline);
            if (joined)
                return joined;
            if (performance.now() >= deadline)
                throw new OrchestratorError("THREAD_BUSY", "Binding wait deadline elapsed", true);
            decision = await this.claimBinding(recovery, targetThreadId);
        }
        if (decision.kind === "result")
            return decision.result;
        recovery.sourceThreadId = decision.source?.threadId;
        try {
            recovery.resolution = await resolveBinding(decision.conv, decision.source, recovery.opId);
        }
        catch (error) {
            if (error instanceof OrchestratorError && error.requires_reconcile) {
                const { code, message, retryable } = error;
                recovery.reconciliation = { error: { code, message, retryable, requires_reconcile: true } };
                if (error instanceof UnverifiedThreadError) {
                    if (validProtocolId(error.threadId)) {
                        if (recovery.action === "fork")
                            recovery.reconciliation.createdThreadId = error.threadId;
                        else
                            recovery.reconciliation.observedThreadId = error.threadId;
                    }
                    recovery.workspaceScope = error.workspaceScope;
                }
            }
            await this.persistBinding(recovery);
            throw error;
        }
        await this.persistBinding(recovery);
        return this.bindingResult(recovery.resolution);
    }
    persistBinding(recovery) {
        if (recovery.write)
            return recovery.write;
        if (recovery.committed)
            return Promise.resolve();
        const { opId, action, conversationId, role, requestId, payloadHash, resolution, reconciliation, workspaceScope } = recovery;
        const slot = resolution?.status !== "failed" ? resolution?.result : undefined;
        let canReplayUnkeyed = false;
        const write = this.store.mutate((state) => {
            const snapshot = state.jobs;
            const changes = snapshot?.bindingChanges;
            const claim = ownValue(changes, opId);
            const outcome = ownValue(snapshot?.bindingOutcomes, opId);
            const latest = ownValue(state.conversations, conversationId);
            if (outcome) {
                if (outcome.conversationId !== conversationId || outcome.role !== role || outcome.action !== action ||
                    outcome.requestId !== requestId || outcome.payloadHash !== payloadHash ||
                    (slot && (outcome.status === "failed" || !sameThreadId(outcome.result.threadId, slot.threadId))) ||
                    (resolution?.status === "failed" && (outcome.status !== "failed" || outcome.createdThreadId !== resolution.createdThreadId))) {
                    throw new OrchestratorError("STORAGE_UNAVAILABLE", "Binding outcome identity changed");
                }
                this.store.syncDir();
                canReplayUnkeyed = outcome.status !== "failed" && sameThreadId(ownValue(latest?.roles, role)?.threadId, outcome.result.threadId);
                return false;
            }
            if (!claim) {
                if (resolution || reconciliation)
                    throw new OrchestratorError("STORAGE_UNAVAILABLE", "Binding reservation was lost");
                this.store.syncDir();
                return false;
            }
            if (claim.owner.instanceId !== this.store.owner.instanceId || claim.conversationId !== conversationId || claim.role !== role ||
                claim.requestId !== requestId || (requestId !== undefined && claim.payloadHash !== payloadHash)) {
                throw new OrchestratorError("STORAGE_UNAVAILABLE", "Binding reservation ownership changed");
            }
            if (reconciliation) {
                const workspaces = mergeWorkspaces(claim.writableCwds, workspaceScope?.writableCwds);
                const unresolved = workspaceScope ? !workspaceScope.complete : !!claim.workspaceScopeUnresolved;
                if (isDeepStrictEqual(claim.reconciliation, reconciliation) &&
                    !!claim.workspaceScopeUnresolved === unresolved &&
                    isDeepStrictEqual(claim.writableCwds, workspaces.length ? workspaces : undefined)) {
                    this.store.syncDir();
                    return false;
                }
                claim.reconciliation = reconciliation;
                if (workspaces.length)
                    claim.writableCwds = workspaces;
                claim.workspaceScopeUnresolved = unresolved ? true : undefined;
                const id = reconciliation.createdThreadId ?? reconciliation.observedThreadId;
                if (id && !claim.threadIds.includes(id)) {
                    claim.threadIds.push(id);
                }
                return true;
            }
            if (slot) {
                if (!latest)
                    throw new OrchestratorError("STORAGE_UNAVAILABLE", "Binding conversation was lost");
                const current = ownValue(latest.roles, role);
                try {
                    if (current?.threadId !== recovery.sourceThreadId && !sameThreadId(current?.threadId, recovery.sourceThreadId)) {
                        throw new OrchestratorError("THREAD_BUSY", "Role binding changed before recording the result");
                    }
                    checkWorkspace(slot.cwd, latest, current);
                    this.assertBindingIdle(state, conversationId, role, slot.threadId, opId);
                    this.assertThreadUnbound(state, conversationId, role, slot.threadId);
                }
                catch (error) {
                    if (!(error instanceof OrchestratorError) || !bindingConflicts.has(error.code))
                        throw error;
                    // A recovery uses the same atomic conflict settlement as the first commit attempt.
                    recovery.resolution = action === "fork" ? forkFailure(slot.threadId, error) :
                        { status: "failed", error: new OrchestratorError(error.code, error.message).describe() };
                }
                if (recovery.resolution?.status !== "failed") {
                    latest.roles = { ...latest.roles, [role]: slot };
                    latest.cwd ||= slot.cwd;
                    latest.pendingInteractions = latest.pendingInteractions.filter((item) => item.role !== role);
                    latest.updatedAt = slot.updatedAt;
                    canReplayUnkeyed = true;
                }
            }
            if (recovery.resolution) {
                (snapshot.bindingOutcomes ??= {})[opId] = {
                    opId, action, conversationId, role, requestId, payloadHash, ...recovery.resolution, committedAt: new Date().toISOString(),
                };
            }
            delete changes[opId];
            return true;
        }, Boolean).then(() => {
            if (this.bindingRecoveries.get(opId) !== recovery)
                return;
            if (slot && requestId === undefined && canReplayUnkeyed)
                recovery.committed = true;
            else
                this.bindingRecoveries.delete(opId);
        }).catch((error) => {
            if (error instanceof OrchestratorError && error.code === "STORAGE_UNAVAILABLE") {
                this.bindingRecoveries.set(opId, recovery);
                if (reconciliation)
                    throw new OrchestratorError(error.code, error.message, true, true);
            }
            throw error;
        }).finally(() => { recovery.write = undefined; });
        recovery.write = this.trackWrite(write);
        return write;
    }
    async forkRoleThread(conversationId, role, cwd, requestId) {
        const deadline = performance.now() + PRE_WAIT_MS;
        return this.changeBinding({ action: "fork", conversationId, role, cwd, requestId }, deadline, async (conv, source, opId) => {
            if (!source)
                throw new OrchestratorError("INVALID_ARGUMENT", "No existing thread to fork for role " + role);
            const canonical = checkWorkspace(cwd ?? source.cwd, conv, source);
            const transport = await this.ensureStarted(deadline);
            let response;
            try {
                const forkParams = {
                    threadId: source.threadId, ...resumeSettings(source, canonical), ephemeral: false, deferGoalContinuation: true,
                };
                response = await transport.request("thread/fork", forkParams, { deadline, mutation: true, aroundWrite: this.guardWrite((state) => {
                        this.assertBindingIdle(state, conversationId, role, source.threadId, opId);
                    }) });
            }
            catch (error) {
                if (error instanceof OrchestratorError) {
                    if (error.definitelyUnsent || error.requires_reconcile)
                        throw error;
                    if (error.rpcCode !== undefined && preExecutionRpcErrors.has(error.rpcCode)) {
                        return { status: "failed", error: error.describe() };
                    }
                }
                throw new UnverifiedThreadError(error instanceof Error ? error.message : String(error));
            }
            const id = response?.thread?.id;
            const scope = threadWorkspaces(response, canonical, source.sandbox);
            const uncertain = (message, createdThreadId) => new UnverifiedThreadError(message, scope, createdThreadId);
            if (sameThreadId(id, source.threadId))
                throw uncertain("Fork returned the source thread");
            if (!validProtocolId(id) || !threadUuidV7.test(id)) {
                throw uncertain("Fork response omitted a valid UUIDv7 child thread ID");
            }
            const childId = id.toLowerCase();
            const parent = response.thread.forkedFromId;
            if (parent != null && !sameThreadId(parent, source.threadId)) {
                throw uncertain("Forked thread reported a different parent", childId);
            }
            if (!isStartableStatus(response.thread.status?.type)) {
                throw uncertain("Forked thread has no verifiable idle status", childId);
            }
            if (!scope.complete)
                throw uncertain("Forked thread has an unverifiable workspace scope", childId);
            try {
                checkThread(response, childId, canonical, source);
            }
            catch (error) {
                return forkFailure(childId, error);
            }
            return { status: "completed", result: { ...source, threadId: childId, cwd: canonical, bindingRevision: randomUUID(),
                    writableCwds: scope.writableCwds, updatedAt: new Date().toISOString() } };
        });
    }
    async attachRoleThread(input) {
        if (!validProtocolId(input.threadId))
            throw new OrchestratorError("INVALID_ARGUMENT", "thread_id must be a nonblank ID without surrounding whitespace");
        const deadline = performance.now() + PRE_WAIT_MS;
        return this.changeBinding({ ...input, action: "attach" }, deadline, async (conv, source, opId) => {
            const role = ownValue(loadConfig().roles, input.role);
            if (!role)
                throw new OrchestratorError("INVALID_ARGUMENT", "Unknown role " + input.role);
            const expectedCwd = input.cwd ?? source?.cwd ?? conv.cwd;
            const expected = expectedCwd ? checkWorkspace(expectedCwd, conv, source) : undefined;
            const transport = await this.ensureStarted(deadline);
            const readParams = { threadId: input.threadId, includeTurns: false };
            const read = await transport.request("thread/read", readParams, { deadline });
            const readId = read?.thread?.id;
            if (!sameThreadId(readId, input.threadId)) {
                throw new UnverifiedThreadError("Invalid target thread ID", undefined, readId);
            }
            const readStatus = read.thread.status?.type;
            if (!isStartableStatus(readStatus)) {
                // A metadata-only read does not attest the sandbox of an already-active thread.
                const scope = threadWorkspaces(read, expected, "danger-full-access", true);
                throw new UnverifiedThreadError(readStatus === "active" ? "Target thread is active" : "Target thread has no verifiable idle status", scope, readId, readStatus === "active" ? "THREAD_BUSY" : "PROTOCOL_ERROR");
            }
            const readScope = threadWorkspaces(read, expected, role.sandbox, true);
            if (!readScope.complete)
                throw new UnverifiedThreadError("Target thread has an unverifiable workspace scope", readScope, readId);
            const canonical = checkWorkspace(read.thread.cwd, conv, source);
            if (expected && !samePath(canonical, expected))
                throw new OrchestratorError("WORKSPACE_MISMATCH", "Target thread has a different workspace");
            const resumeParams = { threadId: input.threadId, excludeTurns: true };
            const resumed = await transport.request("thread/resume", resumeParams, {
                deadline, mutation: true, aroundWrite: this.guardWrite((state) => {
                    this.assertBindingIdle(state, input.conversationId, input.role, input.threadId, opId);
                }),
            }).catch(unverifiedResume);
            const resumedId = resumed?.thread?.id;
            if (!sameThreadId(resumedId, input.threadId))
                throw new UnverifiedThreadError("Resume returned an invalid or different thread ID", undefined, resumedId);
            const resumedScope = threadWorkspaces(resumed, canonical, role.sandbox);
            const writableCwds = mergeWorkspaces(readScope.writableCwds, resumedScope.writableCwds);
            const scope = { complete: resumedScope.complete, writableCwds };
            const resumedStatus = resumed.thread.status?.type;
            if (!isStartableStatus(resumedStatus)) {
                throw new UnverifiedThreadError(resumedStatus === "active" ? "Target thread became active during resume" : "Resumed thread has no verifiable idle status", scope, resumedId, resumedStatus === "active" ? "THREAD_BUSY" : "PROTOCOL_ERROR");
            }
            if (!resumedScope.complete) {
                throw new UnverifiedThreadError("Resumed thread has an unverifiable workspace scope", scope, resumedId);
            }
            checkThread(resumed, input.threadId, canonical, role);
            return { status: "completed", result: roleSlot(input.role, {
                    ...role, reasoningEffort: resumed.reasoningEffort, threadId: input.threadId, cwd: canonical, writableCwds,
                }) };
        });
    }
}
