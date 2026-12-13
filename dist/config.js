import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrchestratorError } from "./app-server-transport.js";
import { validContractRef, validJobPurpose, validManagedMap } from "./convergence.js";
import { isPathWithinRoot } from "./filesystem-path.js";
import { DEFAULT_EXPERIMENTAL_CONFIG, isServiceTier } from "./model-router.js";
import { validWorkflows } from "./workflow.js";
export const MAX_TURN_SLICE_TIMEOUT_SEC = 90;
export function clampTurnTimeoutSec(requested, fallback) {
    const raw = typeof requested === "number" && Number.isFinite(requested) ? requested : fallback;
    return Math.min(MAX_TURN_SLICE_TIMEOUT_SEC, Math.max(1, Math.floor(raw)));
}
export const DEFAULT_CONFIG = {
    codexBin: process.platform === "win32" ? "codex.exe" : existsSync("/usr/local/bin/codex") ? "/usr/local/bin/codex" : "codex",
    defaultEnabled: true,
    enabledWorkspaces: [],
    defaultTurnTimeoutSec: 60,
    autoApproveNonHighRisk: true,
    roles: {
        dev: {
            model: "gpt-6.2-sol",
            reasoningEffort: "xhigh",
            sandbox: "danger-full-access",
            approvalPolicy: "untrusted",
        },
        review: {
            model: "gpt-6.2-astra",
            reasoningEffort: "xhigh",
            sandbox: "read-only",
            approvalPolicy: "never",
        },
        research: {
            model: "gpt-6.2-sol",
            reasoningEffort: "high",
            sandbox: "read-only",
            approvalPolicy: "never",
        },
    },
    highRiskCommandPatterns: [
        "\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*f\\b.*(\\s(/|~|\\$HOME|\\.)/?\\s*$|\\s/\\*)",
        "\\bgit\\s+push\\b.*(--force|-f\\b|--force-with-lease)",
        "\\bgit\\s+reset\\s+--hard\\b",
        "\\bDROP\\s+(DATABASE|SCHEMA|TABLE)\\b",
        "(curl|wget)\\b.*\\|\\s*(sh|bash|zsh)\\b",
        "\\bmkfs(\\.[a-z0-9]+)?\\b",
        "\\bdd\\s+if=",
    ],
    experimental: structuredClone(DEFAULT_EXPERIMENTAL_CONFIG),
};
export function conversationHost(id) {
    return id.startsWith("pi:") ? "pi" : "agy";
}
export function piConversationId(sessionId) {
    if (!sessionId?.trim() || sessionId.trim() !== sessionId || sessionId === "default")
        throw new Error("Invalid Pi session ID");
    return "pi:" + sessionId;
}
export function dataLocations(home = os.homedir()) {
    return {
        shared: path.join(home, ".codex-orchestrator"),
        agy: path.join(home, ".gemini", "antigravity-cli", "plugin_data", "codex-orchestrator"),
        legacy: path.join(home, ".codex-orchestrator-data"),
    };
}
// Resolve identically in the CLI, desktop, hooks, Pi and the detached Broker. Never copy live data on startup.
export function defaultDataDir(home = os.homedir(), env = process.env) {
    const { shared, agy, legacy } = dataLocations(home);
    if (env.CODEX_ORCHESTRATOR_DATA_DIR)
        return path.resolve(env.CODEX_ORCHESTRATOR_DATA_DIR);
    if (env.PLUGIN_DATA && path.relative(agy, path.resolve(env.PLUGIN_DATA)) !== "")
        return path.resolve(env.PLUGIN_DATA);
    for (const dir of [shared, agy, legacy]) {
        if (["config.json", "state.json", "broker.sock", "state.lock"].some(file => existsSync(path.join(dir, file))))
            return dir;
    }
    return shared;
}
export function resolveDataDir(ensureExists = false) {
    const dir = defaultDataDir();
    if (ensureExists)
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}
export function getConfigPath() {
    return path.join(resolveDataDir(false), "config.json");
}
export function getStatePath() {
    return path.join(resolveDataDir(false), "state.json");
}
export function syncDirectory(dir) {
    if (process.platform === "win32")
        return;
    const fd = openSync(dir, "r");
    try {
        fsyncSync(fd);
    }
    catch (error) {
        if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(error.code || ""))
            throw error;
    }
    finally {
        closeSync(fd);
    }
}
function atomicWriteJson(filePath, data) {
    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = filePath + ".tmp." + randomUUID();
    let created = false;
    let published = false;
    try {
        const fd = openSync(tmpPath, "wx", 0o600);
        created = true;
        try {
            writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        renameSync(tmpPath, filePath);
        published = true;
        try {
            syncDirectory(dir);
        }
        catch (error) {
            throw new Error("Snapshot was renamed, but directory sync failed: " + filePath, { cause: error });
        }
    }
    finally {
        if (created && !published)
            unlinkSync(tmpPath);
    }
}
function buildDefaultConfig() {
    return {
        ...DEFAULT_CONFIG,
        codexBin: process.env.CODEX_BIN || DEFAULT_CONFIG.codexBin,
        roles: structuredClone(DEFAULT_CONFIG.roles),
        enabledWorkspaces: [...DEFAULT_CONFIG.enabledWorkspaces],
        highRiskCommandPatterns: [...DEFAULT_CONFIG.highRiskCommandPatterns],
        experimental: structuredClone(DEFAULT_EXPERIMENTAL_CONFIG),
    };
}
export function isRecord(value) {
    if (!value || typeof value !== "object")
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
export function ownValue(record, key) {
    return record && Object.hasOwn(record, key) ? record[key] : undefined;
}
function nonempty(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function stringList(value) {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}
function counter(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function positiveInteger(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function oneOf(value, variants) {
    return typeof value === "string" && variants.includes(value);
}
function validUsage(value) {
    if (value === null)
        return true;
    if (!isRecord(value))
        return false;
    const counts = ["inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens",
        "reasoningOutputTokens", "totalTokens", "cacheHitRatePct"];
    return counts.every((key) => counter(value[key])) &&
        (value.modelContextWindow == null || counter(value.modelContextWindow));
}
export function isSandboxMode(value) {
    return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}
export function isApprovalPolicy(value) {
    return value === "untrusted" || value === "on-request" || value === "never";
}
function validRole(value) {
    return isRecord(value) && nonempty(value.model) && isSandboxMode(value.sandbox) &&
        isApprovalPolicy(value.approvalPolicy) && (value.serviceTier === undefined || isServiceTier(value.serviceTier)) &&
        (value.reasoningEffort === undefined || value.reasoningEffort === null ||
            value.reasoningEffort === "" || nonempty(value.reasoningEffort));
}
export function canonicalWorkspace(cwd) {
    try {
        const canonical = realpathSync.native(cwd);
        if (!statSync(canonical).isDirectory())
            throw new Error("Not a directory");
        return canonical;
    }
    catch {
        throw new OrchestratorError("WORKSPACE_MISMATCH", "Cannot resolve workspace directory " + cwd);
    }
}
function readJson(filePath) {
    let fd;
    try {
        // A symlink is not a fresh snapshot, and a named pipe must never block a read.
        // Windows does not expose POSIX O_NOFOLLOW. Reject redirected snapshots explicitly.
        if (process.platform === "win32" && !lstatSync(filePath).isFile())
            invalidFile(filePath, "storage file type");
        fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    }
    catch (error) {
        if (error.code === "ENOENT")
            return undefined;
        throw new OrchestratorError("STORAGE_UNAVAILABLE", "Cannot open " + filePath + " (" + error.code + ")");
    }
    let data;
    try {
        if (!fstatSync(fd).isFile())
            invalidFile(filePath, "storage file type");
        if (process.platform === "win32" && !lstatSync(filePath).isFile())
            invalidFile(filePath, "storage file type");
        data = readFileSync(fd, "utf8");
    }
    catch (error) {
        if (error instanceof OrchestratorError)
            throw error;
        throw new OrchestratorError("STORAGE_UNAVAILABLE", "Cannot read " + filePath + " (" + error.code + ")");
    }
    finally {
        closeSync(fd);
    }
    try {
        // Windows PowerShell 5.1 writes a BOM with -Encoding UTF8.
        return JSON.parse(data.charCodeAt(0) === 0xfeff ? data.slice(1) : data);
    }
    catch {
        throw new OrchestratorError("STORAGE_UNAVAILABLE", "Malformed JSON in " + filePath);
    }
}
function invalidFile(filePath, field) {
    throw new OrchestratorError("STORAGE_UNAVAILABLE", "Invalid " + field + " in " + filePath);
}
export function loadConfig() {
    const filePath = getConfigPath();
    const raw = readJson(filePath);
    const defaults = buildDefaultConfig();
    if (raw === undefined)
        return defaults;
    if (!isRecord(raw))
        invalidFile(filePath, "config");
    if (raw.codexBin !== undefined && !nonempty(raw.codexBin))
        invalidFile(filePath, "codexBin");
    for (const key of ["defaultEnabled", "autoApproveNonHighRisk"]) {
        if (raw[key] !== undefined && typeof raw[key] !== "boolean")
            invalidFile(filePath, key);
    }
    for (const key of ["enabledWorkspaces", "highRiskCommandPatterns"]) {
        if (raw[key] !== undefined && !stringList(raw[key]))
            invalidFile(filePath, key);
    }
    if (raw.defaultTurnTimeoutSec !== undefined && (!counter(raw.defaultTurnTimeoutSec) || raw.defaultTurnTimeoutSec === 0)) {
        invalidFile(filePath, "defaultTurnTimeoutSec");
    }
    if (raw.roles !== undefined && (!isRecord(raw.roles) || !Object.values(raw.roles).every(validRole))) {
        invalidFile(filePath, "roles");
    }
    if (raw.workflows !== undefined && !validWorkflows(raw.workflows))
        invalidFile(filePath, "workflows");
    if (raw.experimental !== undefined) {
        if (!isRecord(raw.experimental))
            invalidFile(filePath, "experimental");
        for (const flag of ["dynamicToolsHandoff", "adaptiveModelRouting"]) {
            if (raw.experimental[flag] !== undefined && typeof raw.experimental[flag] !== "boolean") {
                invalidFile(filePath, "experimental." + flag);
            }
        }
        if (raw.experimental.routingTiers !== undefined) {
            if (!isRecord(raw.experimental.routingTiers))
                invalidFile(filePath, "experimental.routingTiers");
            for (const [tier, entry] of Object.entries(raw.experimental.routingTiers)) {
                if (!oneOf(tier, ["simple", "normal", "complex"]) || !isRecord(entry)) {
                    invalidFile(filePath, "experimental.routingTiers." + tier);
                }
                if (entry.model !== undefined && !nonempty(entry.model))
                    invalidFile(filePath, "experimental.routingTiers." + tier + ".model");
                if (entry.serviceTier !== undefined && !isServiceTier(entry.serviceTier))
                    invalidFile(filePath, "experimental.routingTiers." + tier + ".serviceTier");
                if (entry.reasoningEffort !== undefined && entry.reasoningEffort !== null && !nonempty(entry.reasoningEffort)) {
                    invalidFile(filePath, "experimental.routingTiers." + tier + ".reasoningEffort");
                }
            }
        }
    }
    const saved = raw;
    const roles = { ...defaults.roles, ...saved.roles };
    for (const role of Object.values(roles)) {
        if (role.reasoningEffort === "")
            role.reasoningEffort = null;
    }
    const experimental = {
        ...DEFAULT_EXPERIMENTAL_CONFIG,
        ...saved.experimental,
        routingTiers: {
            ...DEFAULT_EXPERIMENTAL_CONFIG.routingTiers,
            ...saved.experimental?.routingTiers,
        },
    };
    return {
        ...defaults,
        ...saved,
        codexBin: process.env.CODEX_BIN || saved.codexBin || defaults.codexBin,
        roles,
        experimental,
    };
}
export function saveConfig(config) {
    atomicWriteJson(getConfigPath(), config);
    return config;
}
function validInteraction(value) {
    return isRecord(value) && nonempty(value.interactionId) && nonempty(value.threadId) &&
        typeof value.turnId === "string" && nonempty(value.role) && typeof value.summary === "string" &&
        typeof value.createdAt === "string" &&
        oneOf(value.kind, ["command_approval", "file_approval", "permissions_approval", "user_input", "elicitation", "dynamic_handoff"]) &&
        (value.ownerPid === undefined || positiveInteger(value.ownerPid)) &&
        (value.ownerInstanceId === undefined || nonempty(value.ownerInstanceId)) &&
        (value.generation === undefined || positiveInteger(value.generation)) &&
        (value.jobId === undefined || nonempty(value.jobId));
}
function validSlot(role, value) {
    if (!isRecord(value) || !validRole(value) || value.role !== role || !nonempty(value.threadId) ||
        !nonempty(value.cwd) || typeof value.updatedAt !== "string" || !validWritableCwds(value.writableCwds))
        return false;
    if (value.bindingRevision !== undefined && !nonempty(value.bindingRevision))
        return false;
    const totals = ["turnCount", "compactedCount", "totalInputTokens", "totalCachedInputTokens", "totalOutputTokens"];
    return totals.every((key) => counter(value[key])) && validUsage(value.lastUsage);
}
function validPayloadHash(value) {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function uniqueBindingRequest(conversationId, requestId, requests) {
    if (requestId === undefined)
        return true;
    if (!nonempty(requestId))
        return false;
    const key = JSON.stringify([conversationId, requestId]);
    if (requests.has(key))
        return false;
    requests.add(key);
    return true;
}
function absoluteWorkspace(cwd) {
    return nonempty(cwd) && !cwd.includes("\0") && path.isAbsolute(cwd);
}
function validWritableCwds(value) {
    return value === undefined || (Array.isArray(value) && value.every(absoluteWorkspace));
}
function validBindingChanges(value, requests) {
    return isRecord(value) && Object.entries(value).every(([id, entry]) => nonempty(id) &&
        isRecord(entry) && nonempty(entry.conversationId) && nonempty(entry.role) && validOwner(entry.owner) &&
        Array.isArray(entry.threadIds) && entry.threadIds.every(nonempty) &&
        (entry.writableCwd === undefined || absoluteWorkspace(entry.writableCwd)) && validWritableCwds(entry.writableCwds) &&
        (entry.workspaceScopeUnresolved === undefined || typeof entry.workspaceScopeUnresolved === "boolean") &&
        (entry.reconciliation === undefined || validBindingReconciliation(entry.reconciliation, entry.threadIds)) &&
        (entry.requestId === undefined ? entry.payloadHash === undefined : validPayloadHash(entry.payloadHash)) &&
        uniqueBindingRequest(entry.conversationId, entry.requestId, requests));
}
function validBindingReconciliation(value, threadIds) {
    return isRecord(value) && isRecord(value.error) && validFailure(value.error) &&
        value.error.requires_reconcile === true &&
        [value.createdThreadId, value.observedThreadId].every((id) => id === undefined || (nonempty(id) && threadIds.includes(id)));
}
function validBindingOutcomes(value, requests) {
    if (!isRecord(value))
        return false;
    for (const [id, outcome] of Object.entries(value)) {
        if (!isRecord(outcome) || outcome.opId !== id || !nonempty(id) || !oneOf(outcome.action, ["fork", "attach"]) ||
            !nonempty(outcome.conversationId) || !nonempty(outcome.role) || !validPayloadHash(outcome.payloadHash) ||
            typeof outcome.committedAt !== "string" || !Number.isFinite(Date.parse(outcome.committedAt)) ||
            !uniqueBindingRequest(outcome.conversationId, outcome.requestId, requests))
            return false;
        if (outcome.status === "failed") {
            const error = outcome.error;
            if (outcome.result !== undefined || !isRecord(error) || !validFailure(error) || error.retryable !== false)
                return false;
            if (outcome.action === "fork") {
                if (error.code !== "PROTOCOL_ERROR" ||
                    (error.requires_reconcile ? !nonempty(outcome.createdThreadId) : outcome.createdThreadId !== undefined))
                    return false;
            }
            else if (outcome.createdThreadId !== undefined || error.requires_reconcile !== false ||
                !oneOf(error.code, ["THREAD_ALREADY_BOUND", "THREAD_BUSY", "WORKSPACE_BUSY", "WORKSPACE_MISMATCH"]))
                return false;
        }
        else if ((outcome.status !== undefined && outcome.status !== "completed") || outcome.error !== undefined ||
            outcome.createdThreadId !== undefined || !validSlot(outcome.role, outcome.result)) {
            return false;
        }
    }
    return true;
}
function validChoice(value) {
    return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}
function validConversation(id, value) {
    return isRecord(value) && value.conversationId === id && typeof value.updatedAt === "string" &&
        (value.enabled === undefined || typeof value.enabled === "boolean") &&
        (value.workflowChoice == null || validChoice(value.workflowChoice)) &&
        (value.cwd === undefined || nonempty(value.cwd)) &&
        isRecord(value.roles) && Object.entries(value.roles).every(([role, slot]) => validSlot(role, slot)) &&
        Array.isArray(value.pendingInteractions) && value.pendingInteractions.every(validInteraction);
}
function validOwner(value) {
    return isRecord(value) && positiveInteger(value.pid) && nonempty(value.instanceId) && nonempty(value.startTime);
}
function validFailure(value) {
    return isRecord(value) && nonempty(value.code) && typeof value.message === "string" &&
        typeof value.retryable === "boolean" && typeof value.requires_reconcile === "boolean" &&
        (value.job_id === undefined || nonempty(value.job_id));
}
function validJob(id, value) {
    if (!isRecord(value) || value.jobId !== id || !nonempty(value.conversationId) || !nonempty(value.role) ||
        !nonempty(value.canonicalCwd) || typeof value.writeCapable !== "boolean" ||
        (value.kind !== "turn" && value.kind !== "review") || !validOwner(value.owner) ||
        !nonempty(value.payloadHash) || !nonempty(value.createdAt) ||
        !oneOf(value.phase, ["preparing", "starting", "running", "cancelling", "unknown", "terminal", "rejected"]))
        return false;
    if (!validWritableCwds(value.writableCwds) ||
        (value.workspaceScopeUnresolved !== undefined && typeof value.workspaceScopeUnresolved !== "boolean"))
        return false;
    if (value.host !== undefined && value.host !== conversationHost(value.conversationId))
        return false;
    if (value.requestId !== undefined && !nonempty(value.requestId))
        return false;
    if (value.acceptedSeq !== undefined && !positiveInteger(value.acceptedSeq))
        return false;
    if (value.attemptId !== undefined && !nonempty(value.attemptId))
        return false;
    if (value.threadId !== undefined && !nonempty(value.threadId))
        return false;
    if (value.turnId !== undefined && !nonempty(value.turnId))
        return false;
    if (value.generation !== undefined && !positiveInteger(value.generation))
        return false;
    if (value.contractRef !== undefined && !validContractRef(value.contractRef))
        return false;
    if (value.serviceTier !== undefined && !isServiceTier(value.serviceTier))
        return false;
    if (value.bindingRole !== undefined && !nonempty(value.bindingRole))
        return false;
    if (value.reviewFingerprint !== undefined && (typeof value.reviewFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.reviewFingerprint)))
        return false;
    if (value.purpose !== undefined && !validJobPurpose(value.purpose))
        return false;
    if (value.acceptedFindingIds !== undefined && (!Array.isArray(value.acceptedFindingIds) || !value.acceptedFindingIds.every(nonempty)))
        return false;
    if (oneOf(value.phase, ["running", "cancelling", "terminal"]) &&
        (!nonempty(value.threadId) || !nonempty(value.turnId) || !positiveInteger(value.generation)))
        return false;
    if (value.failure !== undefined && !validFailure(value.failure))
        return false;
    if (value.steer !== undefined && (!isRecord(value.steer) || !Object.values(value.steer).every((entry) => isRecord(entry) && nonempty(entry.hash) && oneOf(entry.state, ["pending", "accepted", "rejected"]) &&
        (entry.attemptId === undefined || nonempty(entry.attemptId)) &&
        (entry.reclaimable === undefined || typeof entry.reclaimable === "boolean") &&
        (entry.failure === undefined || validFailure(entry.failure)))))
        return false;
    if (value.phase !== "terminal")
        return value.result === undefined;
    const result = value.result;
    return isRecord(result) && result.job_id === id && result.conversationId === value.conversationId &&
        result.role === value.role && result.threadId === value.threadId && result.turnId === value.turnId &&
        oneOf(result.status, ["completed", "failed", "interrupted"]) &&
        typeof result.finalMessage === "string" && (result.reviewText === undefined || typeof result.reviewText === "string") &&
        (result.reviewEvidenceGap === undefined || typeof result.reviewEvidenceGap === "string") &&
        Array.isArray(result.fileChanges) && Array.isArray(result.commandsRun) && validUsage(result.usage);
}
export function loadState() {
    const filePath = getStatePath();
    const raw = readJson(filePath);
    if (raw === undefined)
        return { conversations: {} };
    if (!isRecord(raw) || !isRecord(raw.conversations) ||
        !Object.entries(raw.conversations).every(([id, value]) => validConversation(id, value))) {
        invalidFile(filePath, "conversations");
    }
    if (raw.jobs !== undefined) {
        const section = raw.jobs;
        if (!isRecord(section) || section.version !== 1 || !isRecord(section.entries) ||
            !Object.entries(section.entries).every(([id, value]) => validJob(id, value)))
            invalidFile(filePath, "jobs");
        const bindingRequests = new Set();
        if (section.bindingChanges !== undefined && !validBindingChanges(section.bindingChanges, bindingRequests)) {
            invalidFile(filePath, "binding reservations");
        }
        if (section.bindingOutcomes !== undefined && !validBindingOutcomes(section.bindingOutcomes, bindingRequests)) {
            invalidFile(filePath, "binding outcomes");
        }
    }
    if (raw.workflowProjects !== undefined && (!Array.isArray(raw.workflowProjects) ||
        !raw.workflowProjects.every(p => isRecord(p) && absoluteWorkspace(p.cwd) && oneOf(p.host, ["pi", "agy"]) && validChoice(p.selection)))) {
        invalidFile(filePath, "workflowProjects");
    }
    if (raw.managed !== undefined && !validManagedMap(raw.managed)) {
        invalidFile(filePath, "managed");
    }
    const state = raw;
    if (state.jobs)
        state.jobs.bindingOutcomes ??= {};
    for (const conversation of Object.values(state.conversations)) {
        for (const role of Object.values(conversation.roles)) {
            if (role.reasoningEffort === "")
                role.reasoningEffort = null;
        }
    }
    return state;
}
export function saveState(state) {
    atomicWriteJson(getStatePath(), state);
}
export function getOrCreateConversation(state, conversationId) {
    const existing = ownValue(state.conversations, conversationId);
    if (existing)
        return existing;
    const created = {
        conversationId,
        roles: {},
        pendingInteractions: [],
        updatedAt: new Date().toISOString(),
    };
    Object.defineProperty(state.conversations, conversationId, {
        value: created, enumerable: true, writable: true, configurable: true,
    });
    return created;
}
export function isCodexEnabled(conversationId, workspacePaths = [], cwd, config = loadConfig(), state = loadState()) {
    const conv = conversationId ? ownValue(state.conversations, conversationId) : undefined;
    if (conv && typeof conv.enabled === "boolean") {
        return conv.enabled;
    }
    const candidateRoots = [...workspacePaths, ...(cwd ? [cwd] : [])].filter(Boolean);
    for (const ws of config.enabledWorkspaces) {
        for (const candidate of candidateRoots) {
            if (isPathWithinRoot(candidate, ws)) {
                return true;
            }
        }
    }
    return config.defaultEnabled;
}
export function isProcessAlive(pid) {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        const code = err?.code;
        // EPERM means the process exists but belongs to another user; ESRCH means it's dead.
        return code === "EPERM";
    }
}
export function answerableInteractions(state, conversationId) {
    const conversation = ownValue(state.conversations, conversationId);
    return (conversation?.pendingInteractions ?? []).filter((item) => {
        const job = item.jobId ? ownValue(state.jobs?.entries, item.jobId) : undefined;
        const slot = ownValue(conversation?.roles, job?.bindingRole ?? item.role);
        return !!job && job.phase === "running" && job.conversationId === conversationId && job.role === item.role &&
            job.threadId === item.threadId && job.turnId === item.turnId && slot?.threadId === item.threadId &&
            job.generation === item.generation && job.owner.instanceId === item.ownerInstanceId &&
            job.owner.pid === item.ownerPid && isProcessAlive(item.ownerPid);
    });
}
export function pruneDeadPendingInteractions(state) {
    let removed = 0;
    for (const conv of Object.values(state.conversations)) {
        if (!Array.isArray(conv.pendingInteractions) || conv.pendingInteractions.length === 0)
            continue;
        const alive = conv.pendingInteractions.filter((item) => isProcessAlive(item.ownerPid));
        const diff = conv.pendingInteractions.length - alive.length;
        if (diff > 0) {
            conv.pendingInteractions = alive;
            conv.updatedAt = new Date().toISOString();
            removed += diff;
        }
    }
    return removed;
}
export function isHighRiskCommand(command, patterns) {
    if (!command)
        return { highRisk: false };
    for (const pattern of patterns) {
        try {
            const regex = new RegExp(pattern, "i");
            if (regex.test(command)) {
                return { highRisk: true, matchedPattern: pattern };
            }
        }
        catch {
            // Ignore malformed user regex rather than crashing approval flow.
        }
    }
    return { highRisk: false };
}
