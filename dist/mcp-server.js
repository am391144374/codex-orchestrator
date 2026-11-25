import { realpathSync } from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "./app-server-client.js";
import { cleanupDeadPendingInteractions, getConfigPath, getOrCreateConversation, getStatePath, isCodexEnabled, loadConfig, loadState, saveConfig, saveState, } from "./config.js";
const client = new CodexAppServerClient();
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
                prompt: {
                    type: "string",
                    description: "Incremental instruction to append to the role's Codex thread.",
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
            },
            required: ["prompt"],
        },
    },
    {
        name: "codex_review",
        description: "Run Codex native review/start on the dedicated 'review' role thread (read-only sandbox, independent review model such as gpt-6.2-astra) without polluting dev thread context or cache.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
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
            },
            required: ["target_type"],
        },
    },
    {
        name: "codex_reply",
        description: "Reply to a paused Codex interaction (high-risk command approval or item/tool/requestUserInput Plan A/B choice) so the paused turn resumes in place without breaking prompt cache.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
                interaction_id: { type: "string" },
                response: {
                    description: "For approvals: 'accept' | 'acceptForSession' | 'decline' | 'cancel'. For user_input: { answers: { <questionId>: 'selected label' } }.",
                },
                timeout_sec: {
                    type: "number",
                    description: "Wait slice timeout in seconds (default 60s, hard-capped at 90s).",
                },
            },
            required: ["interaction_id", "response"],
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
            required: ["action"],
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
function writeJsonLine(obj) {
    process.stdout.write(JSON.stringify(obj) + "\n");
}
function resolveConversationId(args) {
    const id = typeof args.conversation_id === "string" && args.conversation_id.trim()
        ? args.conversation_id.trim()
        : process.env.ANTIGRAVITY_CONVERSATION_ID || "default";
    return id;
}
async function resolveModelIdCaseInsensitive(requestedModel) {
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
async function handleToolCall(name, args) {
    if (name === "codex_turn") {
        const conversationId = resolveConversationId(args);
        const prompt = String(args.prompt || "");
        if (!prompt.trim())
            throw new Error("prompt must be non-empty");
        const role = typeof args.role === "string" && args.role.trim() ? args.role.trim() : "dev";
        const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
        const timeoutSec = typeof args.timeout_sec === "number" ? args.timeout_sec : undefined;
        return client.runTurn({ conversationId, role, prompt, cwd, timeoutSec });
    }
    if (name === "codex_review") {
        const conversationId = resolveConversationId(args);
        const targetType = String(args.target_type || "");
        return client.runReview({
            conversationId,
            targetType,
            branch: typeof args.branch === "string" ? args.branch : undefined,
            commitSha: typeof args.commit_sha === "string" ? args.commit_sha : undefined,
            instructions: typeof args.instructions === "string" ? args.instructions : undefined,
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            timeoutSec: typeof args.timeout_sec === "number" ? args.timeout_sec : undefined,
        });
    }
    if (name === "codex_reply") {
        const conversationId = resolveConversationId(args);
        const interactionId = String(args.interaction_id || "");
        if (!interactionId)
            throw new Error("interaction_id is required");
        const timeoutSec = typeof args.timeout_sec === "number" ? args.timeout_sec : undefined;
        return client.replyInteraction({
            conversationId,
            interactionId,
            response: args.response,
            timeoutSec,
        });
    }
    if (name === "codex_session") {
        const conversationId = resolveConversationId(args);
        const action = String(args.action || "");
        const role = typeof args.role === "string" && args.role.trim() ? args.role.trim() : undefined;
        const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
        if (action === "enable" || action === "disable") {
            const state = loadState();
            const conv = getOrCreateConversation(state, conversationId);
            conv.enabled = action === "enable";
            if (cwd)
                conv.cwd = cwd;
            conv.updatedAt = new Date().toISOString();
            saveState(state);
            return {
                conversationId,
                enabled: conv.enabled,
                cwd: conv.cwd ?? null,
                roles: conv.roles,
                configPath: getConfigPath(),
                statePath: getStatePath(),
            };
        }
        if (action === "status") {
            const state = loadState();
            const conv = state.conversations[conversationId];
            const config = loadConfig();
            const rolesSummary = Object.fromEntries(Object.entries(conv?.roles || {}).map(([roleName, slot]) => {
                const avgHitPct = slot.totalInputTokens > 0
                    ? Math.round((slot.totalCachedInputTokens / slot.totalInputTokens) * 1000) / 10
                    : 0;
                return [roleName, { ...slot, cumulativeCacheHitRatePct: avgHitPct }];
            }));
            return {
                conversationId,
                enabled: isCodexEnabled(conversationId, cwd ? [cwd] : [], cwd),
                explicitEnabled: conv?.enabled ?? null,
                cwd: conv?.cwd ?? null,
                configuredRoles: config.roles,
                roles: rolesSummary,
                pendingInteractions: conv?.pendingInteractions || [],
                configPath: getConfigPath(),
                statePath: getStatePath(),
            };
        }
        if (action === "wait" || action === "interrupt") {
            return client.waitOrInterrupt({
                conversationId,
                role: role || "dev",
                action,
                timeoutSec: typeof args.timeout_sec === "number" ? args.timeout_sec : undefined,
            });
        }
        if (action === "attach") {
            const threadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
            if (!threadId)
                throw new Error("thread_id is required when action=attach");
            const attachedSlot = await client.attachRoleThread({
                conversationId,
                role: role || "dev",
                threadId,
                cwd,
            });
            return { conversationId, attached: attachedSlot };
        }
        if (action === "fork") {
            const forkedSlot = await client.forkRoleThread(conversationId, role || "dev");
            return { conversationId, forked: forkedSlot };
        }
        if (action === "reset") {
            const state = loadState();
            const conv = getOrCreateConversation(state, conversationId);
            if (role) {
                delete conv.roles[role];
                conv.pendingInteractions = conv.pendingInteractions.filter((item) => item.role !== role);
            }
            else {
                conv.roles = {};
                conv.pendingInteractions = [];
            }
            conv.updatedAt = new Date().toISOString();
            saveState(state);
            return { conversationId, resetRole: role || "all", roles: conv.roles };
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
        const config = loadConfig();
        if (action === "get") {
            return { configPath: getConfigPath(), statePath: getStatePath(), config };
        }
        if (action === "set_role") {
            const role = typeof args.role === "string" && args.role.trim() ? args.role.trim() : "";
            if (!role)
                throw new Error("role is required for set_role");
            const prev = config.roles[role] || {
                model: "gpt-6.2-sol",
                reasoningEffort: "high",
                sandbox: "danger-full-access",
                approvalPolicy: "untrusted",
            };
            let nextModel = prev.model;
            let catalogInfo = null;
            if (typeof args.model === "string" && args.model.trim()) {
                const lookup = await resolveModelIdCaseInsensitive(args.model.trim());
                nextModel = lookup.resolved;
                catalogInfo = {
                    matchedFromCatalog: lookup.matchedFromCatalog,
                    upgradeHint: lookup.upgradeHint,
                };
            }
            config.roles[role] = {
                model: nextModel,
                reasoningEffort: typeof args.reasoning_effort === "string"
                    ? args.reasoning_effort
                    : prev.reasoningEffort ?? "high",
                sandbox: (typeof args.sandbox === "string" ? args.sandbox : prev.sandbox),
                approvalPolicy: (typeof args.approval_policy === "string" ? args.approval_policy : prev.approvalPolicy),
            };
            saveConfig(config);
            return {
                updatedRole: role,
                roleConfig: config.roles[role],
                catalogInfo,
                note: "Takes effect immediately for new role threads. Existing active threads keep their locked model to preserve prompt cache unless reset/forked.",
                configPath: getConfigPath(),
            };
        }
        if (action === "set_default_enabled") {
            if (typeof args.default_enabled !== "boolean") {
                throw new Error("default_enabled boolean is required");
            }
            config.defaultEnabled = args.default_enabled;
            saveConfig(config);
            return { defaultEnabled: config.defaultEnabled, configPath: getConfigPath() };
        }
        if (action === "add_workspace") {
            const ws = typeof args.workspace === "string" ? args.workspace.trim() : "";
            if (!ws)
                throw new Error("workspace is required");
            if (!config.enabledWorkspaces.includes(ws))
                config.enabledWorkspaces.push(ws);
            saveConfig(config);
            return { enabledWorkspaces: config.enabledWorkspaces, configPath: getConfigPath() };
        }
        if (action === "remove_workspace") {
            const ws = typeof args.workspace === "string" ? args.workspace.trim() : "";
            config.enabledWorkspaces = config.enabledWorkspaces.filter((item) => item !== ws);
            saveConfig(config);
            return { enabledWorkspaces: config.enabledWorkspaces, configPath: getConfigPath() };
        }
        if (action === "set_high_risk_patterns") {
            if (!Array.isArray(args.patterns))
                throw new Error("patterns array is required");
            config.highRiskCommandPatterns = args.patterns.map(String);
            saveConfig(config);
            return { highRiskCommandPatterns: config.highRiskCommandPatterns, configPath: getConfigPath() };
        }
        if (action === "set_auto_approve") {
            if (typeof args.auto_approve_non_high_risk !== "boolean") {
                throw new Error("auto_approve_non_high_risk boolean is required");
            }
            config.autoApproveNonHighRisk = args.auto_approve_non_high_risk;
            saveConfig(config);
            return { autoApproveNonHighRisk: config.autoApproveNonHighRisk, configPath: getConfigPath() };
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
                    serverInfo: { name: "codex-orchestrator", version: "0.1.0" },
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
            const toolArgs = (params.arguments && typeof params.arguments === "object" ? params.arguments : {});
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
                                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }, null, 2),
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
    cleanupDeadPendingInteractions();
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        }
        catch {
            process.stderr.write(`[codex-orchestrator-mcp] invalid JSON on stdin: ${trimmed}\n`);
            return;
        }
        void handleRpcMessage(parsed);
    });
    rl.on("close", () => {
        void client.shutdown().finally(() => process.exit(0));
    });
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
