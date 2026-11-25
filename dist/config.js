import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
export const MAX_TURN_SLICE_TIMEOUT_SEC = 90;
export function clampTurnTimeoutSec(requested, fallback) {
    const raw = typeof requested === "number" && Number.isFinite(requested) ? requested : fallback;
    return Math.min(MAX_TURN_SLICE_TIMEOUT_SEC, Math.max(1, Math.floor(raw)));
}
export const DEFAULT_CONFIG = {
    codexBin: "/usr/local/bin/codex",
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
};
export function resolveDataDir(ensureExists = false) {
    const dir = process.env.CODEX_ORCHESTRATOR_DATA_DIR ||
        process.env.PLUGIN_DATA ||
        path.join(os.homedir(), ".codex-orchestrator-data");
    if (ensureExists) {
        mkdirSync(dir, { recursive: true });
    }
    return dir;
}
export function getConfigPath() {
    return path.join(resolveDataDir(false), "config.json");
}
export function getStatePath() {
    return path.join(resolveDataDir(false), "state.json");
}
function atomicWriteJson(filePath, data) {
    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync(tmpPath, filePath);
}
function buildDefaultConfig() {
    return {
        ...DEFAULT_CONFIG,
        codexBin: process.env.CODEX_BIN || DEFAULT_CONFIG.codexBin,
        roles: structuredClone(DEFAULT_CONFIG.roles),
        enabledWorkspaces: [...DEFAULT_CONFIG.enabledWorkspaces],
        highRiskCommandPatterns: [...DEFAULT_CONFIG.highRiskCommandPatterns],
    };
}
export function loadConfig() {
    const cfgPath = getConfigPath();
    if (!existsSync(cfgPath)) {
        return buildDefaultConfig();
    }
    try {
        const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
        return {
            codexBin: process.env.CODEX_BIN || raw.codexBin || DEFAULT_CONFIG.codexBin,
            defaultEnabled: typeof raw.defaultEnabled === "boolean" ? raw.defaultEnabled : DEFAULT_CONFIG.defaultEnabled,
            enabledWorkspaces: Array.isArray(raw.enabledWorkspaces)
                ? raw.enabledWorkspaces.filter((v) => typeof v === "string")
                : [],
            defaultTurnTimeoutSec: typeof raw.defaultTurnTimeoutSec === "number" && raw.defaultTurnTimeoutSec > 0
                ? raw.defaultTurnTimeoutSec
                : DEFAULT_CONFIG.defaultTurnTimeoutSec,
            autoApproveNonHighRisk: typeof raw.autoApproveNonHighRisk === "boolean"
                ? raw.autoApproveNonHighRisk
                : DEFAULT_CONFIG.autoApproveNonHighRisk,
            roles: {
                ...structuredClone(DEFAULT_CONFIG.roles),
                ...(raw.roles && typeof raw.roles === "object" ? raw.roles : {}),
            },
            highRiskCommandPatterns: Array.isArray(raw.highRiskCommandPatterns)
                ? raw.highRiskCommandPatterns.filter((v) => typeof v === "string")
                : [...DEFAULT_CONFIG.highRiskCommandPatterns],
        };
    }
    catch {
        return structuredClone(DEFAULT_CONFIG);
    }
}
export function saveConfig(config) {
    atomicWriteJson(getConfigPath(), config);
    return config;
}
export function loadState() {
    const statePath = getStatePath();
    if (!existsSync(statePath)) {
        return { conversations: {} };
    }
    try {
        const raw = JSON.parse(readFileSync(statePath, "utf8"));
        if (!raw || typeof raw.conversations !== "object" || raw.conversations === null) {
            return { conversations: {} };
        }
        return { conversations: raw.conversations };
    }
    catch {
        return { conversations: {} };
    }
}
export function saveState(state) {
    atomicWriteJson(getStatePath(), state);
}
export function getOrCreateConversation(state, conversationId) {
    const existing = state.conversations[conversationId];
    if (existing) {
        if (!existing.roles)
            existing.roles = {};
        if (!Array.isArray(existing.pendingInteractions))
            existing.pendingInteractions = [];
        return existing;
    }
    const created = {
        conversationId,
        roles: {},
        pendingInteractions: [],
        updatedAt: new Date().toISOString(),
    };
    state.conversations[conversationId] = created;
    return created;
}
export function isPathWithinRoot(targetPath, rootPath) {
    const resolvedTarget = path.resolve(targetPath);
    const resolvedRoot = path.resolve(rootPath);
    if (resolvedTarget === resolvedRoot)
        return true;
    const withSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    return resolvedTarget.startsWith(withSep);
}
export function isCodexEnabled(conversationId, workspacePaths = [], cwd) {
    const config = loadConfig();
    const state = loadState();
    const conv = conversationId ? state.conversations[conversationId] : undefined;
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
export function cleanupDeadPendingInteractions() {
    const state = loadState();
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
    if (removed > 0) {
        try {
            saveState(state);
        }
        catch {
            // Ignore write failures in read-only contexts.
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
