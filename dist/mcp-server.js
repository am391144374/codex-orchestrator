import { existsSync, realpathSync } from "node:fs";
import { samePath } from "./filesystem-path.js";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "./app-server-client.js";
import { OrchestratorError } from "./app-server-transport.js";
import { pruneOldJobEvents } from "./job-events.js";
import { answerableInteractions, canonicalWorkspace, isApprovalPolicy, isRecord, isSandboxMode, ownValue, pruneDeadPendingInteractions, getConfigPath, getOrCreateConversation, getStatePath, isCodexEnabled, loadConfig, saveConfig, } from "./config.js";
const serverClient = new CodexAppServerClient();
const TOOLS = [
    {
        name: "codex_turn",
        description: "Send a prompt to the persistent Codex thread for a role (default: dev). Preserves threadId across turns for maximum prompt-cache reuse. Returns completed summary + cache metrics, or awaiting_interaction when user approval/choice is needed, or running if timeout_sec elapsed.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: {
                    type: "string",
                    description: "Antigravity conversationId (auto-enforced by PreToolUse hook).",
                },
                request_id: { type: "string", description: "Reuse this ID when retrying the same submission." },
                prompt: {
                    type: "string",
                    description: "Incremental instruction to append to the role's Codex thread.",
                },
                context_files: {
                    type: "array",
                    items: { type: "string" },
                    description: "Optional file paths for Codex to read directly from disk (pass-by-reference) instead of pasting large file contents into prompt.",
                },
                role: {
                    type: "string",
                    description: "Role slot name (e.g. 'dev', 'review', or custom role). Defaults to 'dev'.",
                    default: "dev",
                },
                cwd: {
                    type: "string",
                    description: "Working directory for thread initialization (only used on first turn of role).",
                },
                timeout_sec: {
                    type: "number",
                    description: "Wait timeout for this slice before returning status=running (default: 60s, hard-capped at 90s to stay safely under host MCP 3m timeout).",
                },
                async: {
                    type: "boolean",
                    default: false,
                    description: "If true, return immediately after dispatch with job_id and waitCommand so the caller can run waitCommand in a background shell for zero-polling event wakeup.",
                },
            },
            required: ["conversation_id", "prompt"],
        },
    },
    {
        name: "codex_review",
        description: "Run Codex native review/start on the dedicated 'review' role thread (read-only sandbox, independent review model such as gpt-6.2-astra) without polluting dev thread context or cache.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
                request_id: { type: "string", description: "Reuse this ID when retrying the same submission." },
                target_type: {
                    type: "string",
                    enum: ["uncommittedChanges", "baseBranch", "commit", "custom"],
                    description: "Review target kind.",
                },
                branch: { type: "string", description: "Required if target_type=baseBranch." },
                commit_sha: { type: "string", description: "Required if target_type=commit." },
                instructions: { type: "string", description: "Required if target_type=custom." },
                cwd: { type: "string" },
                timeout_sec: {
                    type: "number",
                    description: "Wait slice timeout in seconds (default 60s, hard-capped at 90s).",
                },
                async: {
                    type: "boolean",
                    default: false,
                    description: "If true, return immediately after dispatch with job_id and waitCommand so the caller can run waitCommand in a background shell for zero-polling event wakeup.",
                },
            },
            required: ["conversation_id", "target_type"],
        },
    },
    {
        name: "codex_reply",
        description: "Reply to a paused Codex interaction (command_approval, file_approval, permissions_approval, user_input, or elicitation) so the paused turn resumes in place without breaking prompt cache.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
                interaction_id: { type: "string" },
                response: {
                    description: "Must match the interaction kind and offered options: command_approval -> exact entry from interaction.payload.availableDecisions (may omit 'acceptForSession' and offer 'accept' or an amendment object); file_approval -> 'accept' | 'acceptForSession' | 'decline' | 'cancel'; permissions_approval -> { permissions: <subset of interaction.payload.permissions>, scope: 'turn' | 'session' } or 'decline' | 'cancel'; user_input -> { answers: { <questionId>: '<selected label>' } }; elicitation -> 'accept' | 'decline' | 'cancel' or { action, content?, _meta? }.",
                },
                timeout_sec: {
                    type: "number",
                    description: "Wait slice timeout in seconds (default 60s, hard-capped at 90s).",
                },
                async: {
                    type: "boolean",
                    default: false,
                    description: "If true, return immediately after sending the reply with job_id and waitCommand so the caller can run waitCommand in a background shell for zero-polling event wakeup.",
                },
            },
            required: ["conversation_id", "interaction_id", "response"],
        },
    },
    {
        name: "codex_session",
        description: "Manage Codex orchestration state for the current conversation: enable/disable Codex mode, inspect bound role threads and cache hit stats, wait/interrupt an in-flight turn, attach an existing local Codex threadId, fork a role thread, or reset a role/all threads.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
                action: {
                    type: "string",
                    enum: ["enable", "disable", "status", "wait", "interrupt", "attach", "fork", "reset"],
                },
                role: {
                    type: "string",
                    description: "Target role for wait/interrupt/attach/fork/reset (optional for reset to clear all).",
                },
                confirm_reset: { type: "boolean", description: "Set true after the user confirms the binding reset." },
                job_id: { type: "string", description: "Select a job explicitly for wait or interrupt." },
                request_id: { type: "string", description: "Reuse the same ID and arguments to retry a fork or attach." },
                thread_id: {
                    type: "string",
                    description: "Existing persisted Codex threadId to bind when action=attach.",
                },
                cwd: { type: "string", description: "Optional workspace path to record on enable/attach." },
                timeout_sec: {
                    type: "number",
                    description: "Wait slice timeout in seconds for action=wait (default 60s, hard-capped at 90s).",
                },
            },
            required: ["conversation_id", "action"],
        },
    },
    {
        name: "codex_steer",
        description: "Append a prompt to a specific active turn. Does not start a new turn.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
                job_id: { type: "string" },
                expected_turn_id: { type: "string" },
                request_id: { type: "string" },
                prompt: { type: "string" },
            },
            required: ["conversation_id", "job_id", "expected_turn_id", "request_id", "prompt"],
        },
    },
    {
        name: "codex_result",
        description: "Read a saved terminal job result without consuming it. Returns a compact summary by default; pass full=true to read untruncated output.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
                job_id: { type: "string" },
                full: {
                    type: "boolean",
                    default: false,
                    description: "If true, return the full untruncated saved result instead of the compact summary view.",
                },
            },
            required: ["conversation_id", "job_id"],
        },
    },
    {
        name: "codex_models",
        description: "Query live available models from local codex app-server (model/list), including default flags, upgrade recommendations, and supported reasoning efforts.",
        inputSchema: {
            type: "object",
            properties: {
                include_hidden: { type: "boolean", default: false },
            },
        },
    },
    {
        name: "codex_config",
        description: "Inspect or hot-update codex-orchestrator configuration (role models, reasoningEffort, sandbox, approvalPolicy, defaultEnabled, enabledWorkspaces, highRiskCommandPatterns). Changes take effect immediately for new threads without touching code.",
        inputSchema: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: [
                        "get",
                        "set_role",
                        "set_default_enabled",
                        "add_workspace",
                        "remove_workspace",
                        "set_high_risk_patterns",
                        "set_auto_approve",
                    ],
                },
                role: { type: "string", description: "Role name for set_role (e.g. dev, review)." },
                model: { type: "string", description: "Model id for set_role." },
                reasoning_effort: { type: "string", description: "Reasoning effort for set_role." },
                sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
                approval_policy: { type: "string", enum: ["untrusted", "on-request", "never"] },
                default_enabled: { type: "boolean" },
                workspace: { type: "string" },
                patterns: { type: "array", items: { type: "string" } },
                auto_approve_non_high_risk: { type: "boolean" },
            },
            required: ["action"],
        },
    },
];
let outputClosed = false;
function writeJsonLine(obj) {
    if (!outputClosed)
        process.stdout.write(JSON.stringify(obj) + "\n");
}
function requiredString(args, key) {
    const value = args[key];
    if (typeof value !== "string" || !value.trim())
        throw new OrchestratorError("INVALID_ARGUMENT", key + " must be non-empty");
    return value;
}
function optionalString(args, key) {
    return Object.hasOwn(args, key) ? requiredString(args, key) : undefined;
}
function explicitConversationId(args) {
    const value = args.conversation_id;
    if (typeof value !== "string" || !value.trim() || value.trim() === "default") {
        throw new OrchestratorError("INVALID_IDENTITY", "A real conversation_id is required");
    }
    return value.trim();
}
async function resolveModelIdCaseInsensitive(requestedModel, client) {
    try {
        const res = await client.listModels(true);
        const exact = res.data.find((m) => m.model === requestedModel || m.id === requestedModel);
        if (exact) {
            return { resolved: exact.model, matchedFromCatalog: true, upgradeHint: exact.upgrade ?? null };
        }
        const lower = requestedModel.toLowerCase();
        const ci = res.data.find((m) => m.model.toLowerCase() === lower || m.id.toLowerCase() === lower || m.displayName.toLowerCase() === lower);
        if (ci) {
            return { resolved: ci.model, matchedFromCatalog: true, upgradeHint: ci.upgrade ?? null };
        }
    }
    catch {
        // If live lookup fails (e.g. offline), keep user-provided model string.
    }
    return { resolved: requestedModel, matchedFromCatalog: false };
}
export async function handleToolCall(name, args, client = serverClient) {
    const schema = TOOLS.find((tool) => tool.name === name)?.inputSchema;
    if (!schema)
        throw new Error("Unknown tool: " + name);
    const conversationId = Object.hasOwn(schema.properties, "conversation_id") ? explicitConversationId(args) : undefined;
    if (name === "codex_session" && args.action !== "fork" && args.action !== "attach") {
        await client.flushRecovery(conversationId);
    }
    const config = loadConfig();
    const state = client.store.read();
    if (name === "codex_turn") {
        const prompt = requiredString(args, "prompt");
        const role = optionalString(args, "role")?.trim() ?? "dev";
        const cwd = optionalString(args, "cwd")?.trim();
        const timeoutSec = typeof args.timeout_sec === "number" ? args.timeout_sec : undefined;
        let contextFiles;
        if (args.context_files !== undefined) {
            if (!Array.isArray(args.context_files) || !args.context_files.every((f) => typeof f === "string" && f.trim().length > 0)) {
                throw new OrchestratorError("INVALID_ARGUMENT", "context_files must be an array of non-empty strings");
            }
            contextFiles = args.context_files;
        }
        return client.runTurn({
            conversationId: conversationId, role, prompt, contextFiles, cwd, timeoutSec,
            async: args.async === true, requestId: optionalString(args, "request_id"),
        });
    }
    if (name === "codex_review") {
        const targetType = requiredString(args, "target_type");
        return client.runReview({
            conversationId: conversationId,
            targetType,
            requestId: optionalString(args, "request_id"),
            branch: optionalString(args, "branch"),
            commitSha: optionalString(args, "commit_sha"),
            instructions: optionalString(args, "instructions"),
            cwd: optionalString(args, "cwd")?.trim(),
            timeoutSec: typeof args.timeout_sec === "number" ? args.timeout_sec : undefined,
            async: args.async === true,
        });
    }
    if (name === "codex_reply") {
        const interactionId = requiredString(args, "interaction_id");
        const timeoutSec = typeof args.timeout_sec === "number" ? args.timeout_sec : undefined;
        return client.replyInteraction({
            conversationId: conversationId,
            interactionId,
            response: args.response,
            timeoutSec,
            async: args.async === true,
        });
    }
    if (name === "codex_result") {
        return client.result(conversationId, requiredString(args, "job_id"), args.full === true);
    }
    if (name === "codex_steer") {
        return client.steer({
            conversationId: conversationId,
            jobId: requiredString(args, "job_id"),
            expectedTurnId: requiredString(args, "expected_turn_id"),
            requestId: requiredString(args, "request_id"),
            prompt: requiredString(args, "prompt"),
        });
    }
    if (name === "codex_session") {
        const sessionId = conversationId;
        const action = requiredString(args, "action");
        const role = optionalString(args, "role")?.trim();
        const cwd = optionalString(args, "cwd")?.trim();
        if (action === "enable" || action === "disable") {
            return client.store.mutate((state) => {
                const conv = getOrCreateConversation(state, sessionId);
                conv.enabled = action === "enable";
                if (cwd) {
                    const canonical = canonicalWorkspace(cwd);
                    const bound = [conv.cwd, ...Object.values(conv.roles).map((slot) => slot.cwd)];
                    if (bound.some((workspace) => workspace && !samePath(canonicalWorkspace(workspace), canonical))) {
                        throw new OrchestratorError("WORKSPACE_MISMATCH", "Conversation is already bound to a different workspace");
                    }
                    if (!conv.cwd)
                        client.assertBindingIdle(state, sessionId);
                    conv.cwd = canonical;
                }
                conv.updatedAt = new Date().toISOString();
                return {
                    conversationId: sessionId,
                    enabled: conv.enabled,
                    cwd: conv.cwd ?? null,
                    roles: conv.roles,
                    configPath: getConfigPath(),
                    statePath: getStatePath(),
                };
            });
        }
        if (action === "status") {
            if (state.jobs || Object.keys(state.conversations).length || existsSync(getStatePath()))
                client.syncSnapshot();
            const conv = ownValue(state.conversations, sessionId);
            const rolesSummary = Object.fromEntries(Object.entries(conv?.roles || {}).map(([roleName, slot]) => {
                const avgHitPct = slot.totalInputTokens > 0
                    ? Math.round((slot.totalCachedInputTokens / slot.totalInputTokens) * 1000) / 10
                    : 0;
                return [roleName, { ...slot, cumulativeCacheHitRatePct: avgHitPct }];
            }));
            return {
                conversationId: sessionId,
                enabled: isCodexEnabled(sessionId, cwd ? [cwd] : [], cwd, config, state),
                explicitEnabled: conv?.enabled ?? null,
                cwd: conv?.cwd ?? null,
                configuredRoles: config.roles,
                roles: rolesSummary,
                pendingInteractions: answerableInteractions(state, sessionId),
                configPath: getConfigPath(),
                statePath: getStatePath(),
            };
        }
        if (action === "wait" || action === "interrupt") {
            return client.waitOrInterrupt({
                conversationId: sessionId,
                role,
                jobId: optionalString(args, "job_id"),
                action,
                timeoutSec: typeof args.timeout_sec === "number" ? args.timeout_sec : undefined,
            });
        }
        if (action === "attach") {
            const threadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
            if (!threadId)
                throw new Error("thread_id is required when action=attach");
            const attachedSlot = await client.attachRoleThread({
                conversationId: sessionId,
                role: role || "dev",
                threadId,
                cwd,
                requestId: optionalString(args, "request_id"),
            });
            return { conversationId: sessionId, attached: attachedSlot };
        }
        if (action === "fork") {
            const forkedSlot = await client.forkRoleThread(sessionId, role || "dev", cwd, optionalString(args, "request_id"));
            return { conversationId: sessionId, forked: forkedSlot };
        }
        if (action === "reset") {
            if (args.confirm_reset !== true) {
                throw new OrchestratorError("USER_CONFIRMATION_REQUIRED", "Reset requires confirm_reset: true");
            }
            return client.store.mutate((state) => {
                client.assertBindingIdle(state, sessionId, role);
                const conv = getOrCreateConversation(state, sessionId);
                if (role) {
                    delete conv.roles[role];
                    conv.pendingInteractions = conv.pendingInteractions.filter((item) => item.role !== role);
                }
                else {
                    conv.roles = {};
                    conv.pendingInteractions = [];
                }
                conv.updatedAt = new Date().toISOString();
                return { conversationId: sessionId, resetRole: role || "all", roles: conv.roles };
            });
        }
        throw new Error(`Unsupported session action: ${action}`);
    }
    if (name === "codex_models") {
        const res = await client.listModels(Boolean(args.include_hidden));
        return {
            models: res.data.map((m) => ({
                model: m.model,
                displayName: m.displayName,
                isDefault: m.isDefault,
                hidden: m.hidden,
                upgrade: m.upgrade,
                upgradeInfo: m.upgradeInfo,
                defaultReasoningEffort: m.defaultReasoningEffort,
                supportedReasoningEfforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
            })),
        };
    }
    if (name === "codex_config") {
        const action = String(args.action || "");
        if (action === "get") {
            return { configPath: getConfigPath(), statePath: getStatePath(), config };
        }
        if (action === "set_role") {
            const role = requiredString(args, "role").trim();
            if ((args.sandbox !== undefined && !isSandboxMode(args.sandbox)) ||
                (args.approval_policy !== undefined && !isApprovalPolicy(args.approval_policy))) {
                throw new OrchestratorError("INVALID_ARGUMENT", "Invalid role sandbox or approval policy");
            }
            if (args.reasoning_effort !== undefined)
                requiredString(args, "reasoning_effort");
            const model = typeof args.model === "string" && args.model.trim()
                ? await resolveModelIdCaseInsensitive(args.model.trim(), client) : undefined;
            return client.store.locked(() => {
                client.store.read();
                const config = loadConfig();
                const prev = Object.hasOwn(config.roles, role) ? config.roles[role] : {
                    model: "gpt-6.2-sol",
                    reasoningEffort: "high",
                    sandbox: "danger-full-access",
                    approvalPolicy: "untrusted",
                };
                const roleConfig = {
                    model: model?.resolved ?? prev.model,
                    reasoningEffort: typeof args.reasoning_effort === "string" ? args.reasoning_effort : prev.reasoningEffort ?? "high",
                    sandbox: (typeof args.sandbox === "string" ? args.sandbox : prev.sandbox),
                    approvalPolicy: (typeof args.approval_policy === "string" ? args.approval_policy : prev.approvalPolicy),
                };
                Object.defineProperty(config.roles, role, { value: roleConfig, enumerable: true, configurable: true, writable: true });
                saveConfig(config);
                return {
                    updatedRole: role,
                    roleConfig,
                    catalogInfo: model ? { matchedFromCatalog: model.matchedFromCatalog, upgradeHint: model.upgradeHint ?? null } : null,
                    note: "Takes effect immediately for new role threads. Existing active threads keep their locked model.",
                    configPath: getConfigPath(),
                };
            });
        }
        if (action === "set_default_enabled" || action === "set_auto_approve" || action === "set_high_risk_patterns" ||
            action === "add_workspace" || action === "remove_workspace") {
            return client.store.locked(() => {
                client.store.read();
                const config = loadConfig();
                let result;
                switch (action) {
                    case "set_default_enabled":
                        if (typeof args.default_enabled !== "boolean")
                            throw new OrchestratorError("INVALID_ARGUMENT", "default_enabled boolean is required");
                        config.defaultEnabled = args.default_enabled;
                        result = { defaultEnabled: config.defaultEnabled };
                        break;
                    case "set_auto_approve":
                        if (typeof args.auto_approve_non_high_risk !== "boolean")
                            throw new OrchestratorError("INVALID_ARGUMENT", "auto_approve_non_high_risk boolean is required");
                        config.autoApproveNonHighRisk = args.auto_approve_non_high_risk;
                        result = { autoApproveNonHighRisk: config.autoApproveNonHighRisk };
                        break;
                    case "set_high_risk_patterns":
                        if (!Array.isArray(args.patterns) || !args.patterns.every((entry) => typeof entry === "string")) {
                            throw new OrchestratorError("INVALID_ARGUMENT", "patterns must be an array of strings");
                        }
                        config.highRiskCommandPatterns = args.patterns;
                        result = { highRiskCommandPatterns: config.highRiskCommandPatterns };
                        break;
                    default: {
                        const ws = requiredString(args, "workspace").trim();
                        if (action === "remove_workspace")
                            config.enabledWorkspaces = config.enabledWorkspaces.filter((entry) => entry !== ws);
                        else if (!config.enabledWorkspaces.includes(ws))
                            config.enabledWorkspaces.push(ws);
                        result = { enabledWorkspaces: config.enabledWorkspaces };
                    }
                }
                saveConfig(config);
                return { ...result, configPath: getConfigPath() };
            });
        }
        throw new Error(`Unsupported config action: ${action}`);
    }
    throw new Error(`Unknown tool: ${name}`);
}
async function handleRpcMessage(msg) {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {});
    if (id === undefined) {
        // Notification (e.g. notifications/initialized) — no response needed.
        return;
    }
    try {
        if (method === "initialize") {
            const clientProtocol = typeof params.protocolVersion === "string" && params.protocolVersion
                ? params.protocolVersion
                : "2025-06-18";
            writeJsonLine({
                jsonrpc: "2.0",
                id,
                result: {
                    protocolVersion: clientProtocol,
                    capabilities: { tools: {} },
                    serverInfo: { name: "codex-orchestrator", version: "0.1.1" },
                },
            });
            return;
        }
        if (method === "ping") {
            writeJsonLine({ jsonrpc: "2.0", id, result: {} });
            return;
        }
        if (method === "tools/list") {
            writeJsonLine({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
            return;
        }
        if (method === "tools/call") {
            const toolName = String(params.name || "");
            const toolArgs = (isRecord(params.arguments) ? params.arguments : {});
            try {
                const result = await handleToolCall(toolName, toolArgs);
                writeJsonLine({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
                        isError: false,
                    },
                });
            }
            catch (err) {
                writeJsonLine({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify(err instanceof OrchestratorError ? { ...err.describe(), error: err.message } :
                                    { error: err instanceof Error ? err.message : String(err) }, null, 2),
                            },
                        ],
                        isError: true,
                    },
                });
            }
            return;
        }
        writeJsonLine({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
        });
    }
    catch (err) {
        writeJsonLine({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
    }
}
export function startMcpServer() {
    pruneOldJobEvents();
    void serverClient.store.mutate(pruneDeadPendingInteractions, (removed) => removed > 0).catch((error) => {
        process.stderr.write("[codex-orchestrator] Could not prune stale interactions: " + String(error) + "\n");
    });
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let parsed;
        try {
            const message = JSON.parse(trimmed);
            if (!message || typeof message !== "object" || Array.isArray(message))
                throw new Error("Invalid MCP frame");
            parsed = message;
        }
        catch {
            process.stderr.write(`[codex-orchestrator-mcp] invalid JSON on stdin: ${trimmed}\n`);
            return;
        }
        void handleRpcMessage(parsed);
    });
    const shutdown = () => {
        if (outputClosed)
            return;
        outputClosed = true;
        rl.close();
        process.stdin.destroy();
        void serverClient.shutdown().catch((error) => {
            process.stderr.write("[codex-orchestrator] Shutdown failed: " + String(error) + "\n");
            process.exitCode = 1;
        });
    };
    rl.on("close", shutdown);
    process.stdout.on("error", shutdown);
}
function isDirectRun() {
    if (!process.argv[1])
        return false;
    try {
        return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
}
if (isDirectRun()) {
    startMcpServer();
}
