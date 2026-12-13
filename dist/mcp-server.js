import { existsSync, realpathSync } from "node:fs";
import { samePath } from "./filesystem-path.js";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "./app-server-client.js";
import { OrchestratorError, validRpcId } from "./app-server-transport.js";
import { AgyWakeup, agyTools } from "./agy-wakeup.js";
import { brokerRequest, callToolViaBroker, checkWorkflowBroker, ensureBroker } from "./broker-client.js";
import { resolveBrokerSocketPath } from "./broker.js";
import { adjudicationKey, canonicalContractHash, contractKey, findAdjudication, getOrCreateManagedState, parseAcceptedFindingIds, parseContractRef, parseJobPurpose, validateAdjudicationInput, validateDevReport, } from "./convergence.js";
import { jobs, reserved } from "./job-store.js";
import { requireWorkflow, sessionWorkflow, updateSessionWorkflow, workflowOptions } from "./session-workflow.js";
import { DEFAULT_WORKFLOWS, selectWorkflow, validWorkflows, workflowHistory, workflowProgress } from "./workflow.js";
import { pruneOldOutputs } from "./job-events.js";
import { DEFAULT_EXPERIMENTAL_CONFIG, isServiceTier } from "./model-router.js";
import { listTasksSummary, parseRiskTier, parseTaskPhase, switchActiveTask, syncTaskOnSetContract, transitionTaskPhase, VALID_RISK_TIERS, } from "./task-manager.js";
import { captureWorkspaceSnapshot, checkWorkspaceDiff } from "./workspace-scope.js";
import { answerableInteractions, canonicalWorkspace, isApprovalPolicy, isRecord, isSandboxMode, ownValue, pruneDeadPendingInteractions, getConfigPath, getOrCreateConversation, getStatePath, resolveDataDir, conversationHost, isCodexEnabled, loadConfig, saveConfig, } from "./config.js";
const serverClient = new CodexAppServerClient();
export const TOOLS = [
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
                contract_ref: {
                    type: "object",
                    description: "Optional managed contract reference { task_id, version, content_hash }. Required when managed mode is enabled for this conversation.",
                    properties: {
                        task_id: { type: "string" },
                        version: { type: "integer" },
                        content_hash: { type: "string" },
                    },
                    required: ["task_id", "version", "content_hash"],
                },
                purpose: {
                    type: "string",
                    enum: ["research", "implement", "fix", "review"],
                    description: "Optional execution purpose for managed tracking and gate validation.",
                },
                accepted_finding_ids: {
                    type: "array",
                    items: { type: "string" },
                    description: "Required when purpose='fix' in managed mode; every ID must be adjudicated ACCEPT.",
                },
                risk_tier: {
                    type: "string",
                    enum: ["simple", "normal", "complex"],
                    description: "Optional risk tier for adaptive model/effort routing when experimental.adaptiveModelRouting is enabled.",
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
                contract_ref: {
                    type: "object",
                    description: "Optional managed contract reference { task_id, version, content_hash }. Required when managed mode is enabled for this conversation.",
                    properties: {
                        task_id: { type: "string" },
                        version: { type: "integer" },
                        content_hash: { type: "string" },
                    },
                    required: ["task_id", "version", "content_hash"],
                },
                purpose: {
                    type: "string",
                    enum: ["review"],
                    description: "Optional execution purpose (defaults to 'review' when contract_ref is provided).",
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
        description: "Manage Codex orchestration state for the current conversation: enable/disable Codex mode, inspect bound role threads and cache hit stats, wait/interrupt an in-flight turn, attach an existing local Codex threadId, fork a role thread, reset a role/all threads, or manage Stage B contracts, adjudications, and scope verification.",
        inputSchema: {
            type: "object",
            properties: {
                conversation_id: { type: "string" },
                action: {
                    type: "string",
                    enum: [
                        "enable",
                        "disable",
                        "status",
                        "wait",
                        "interrupt",
                        "attach",
                        "fork",
                        "reset",
                        "workflow_options",
                        "set_workflow",
                        "set_contract",
                        "adjudicate",
                        "verify_scope",
                        "close_managed",
                        "list_tasks",
                        "switch_task",
                        "update_task",
                    ],
                },
                role: {
                    type: "string",
                    description: "Target role for wait/interrupt/attach/fork/reset (optional for reset to clear all).",
                },
                confirm_reset: { type: "boolean", description: "Set true after the user confirms the binding reset." },
                confirm_close: { type: "boolean", description: "Set true to close managed mode when action=close_managed." },
                job_id: { type: "string", description: "Select a job explicitly for wait or interrupt." },
                request_id: { type: "string", description: "Reuse the same ID and arguments to retry a fork or attach." },
                thread_id: {
                    type: "string",
                    description: "Existing persisted Codex threadId to bind when action=attach.",
                },
                cwd: { type: "string", description: "Optional workspace path to record on enable/attach/set_contract." },
                timeout_sec: {
                    type: "number",
                    description: "Wait slice timeout in seconds for action=wait (default 60s, hard-capped at 90s).",
                },
                task_id: { type: "string", description: "Task identifier for action=set_contract or action=adjudicate." },
                version: { type: "integer", description: "Immutable positive integer contract version for action=set_contract." },
                goal: { type: "string", description: "Task goal for action=set_contract." },
                acceptance: { type: "array", items: { type: "string" }, description: "Acceptance criteria list for action=set_contract." },
                acceptance_commands: { type: "object", description: "Exact required commands keyed by acceptance criterion." },
                review_required: { type: "boolean" },
                workflow_id: { type: "string", description: "For set_workflow use the user's selected profile ID, auto or off. For set_contract omit to follow this session." },
                workflow_scope: { type: "string", enum: ["session", "project", "forget"], description: "Default session. Only remember or forget this host's workspace preference on explicit request." },
                confirm_workflow: { type: "boolean", description: "Required for set_workflow. Set true only after the user chooses a workflow." },
                expected_scope: { type: "array", items: { type: "string" }, description: "Expected relative paths/prefixes for action=set_contract." },
                non_goals: { type: "array", items: { type: "string" }, description: "Explicit non-goals/hard constraints for action=set_contract." },
                supersedes_version: { type: "integer", description: "Prior version superseded by this contract version." },
                supersedes_note: { type: "string", description: "Delta description of what supersedes the prior version." },
                refresh_baseline: { type: "boolean", description: "Capture a fresh workspace baseline snapshot on action=set_contract." },
                findings: {
                    type: "array",
                    description: "Adjudication records for action=adjudicate: [{ finding_id, decision, rationale, severity?, evidence_ref?, source_job_id?, target_fingerprint?, closed? }].",
                    items: { type: "object" },
                },
                contract_version: { type: "integer", description: "Optional contract version guard for action=adjudicate (must match active version)." },
                include_adjudications: { type: "boolean" },
                target_fingerprint: { type: "string", description: "Workspace fingerprint verified by AGY." },
                implementation_job_id: { type: "string" },
                review_job_id: { type: "string" },
                mark_verified: { type: "boolean", description: "Record current workspace fingerprint as verified on action=verify_scope." },
                risk_tier: { type: "string", enum: ["simple", "normal", "complex"], description: "Risk tier for set_contract or update_task." },
                phase: { type: "string", description: "Target task lifecycle phase for action=update_task." },
                note: { type: "string", description: "Optional transition note for action=update_task." },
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
                        "set_experimental",
                        "set_workflows",
                    ],
                },
                role: { type: "string", description: "Role name for set_role (e.g. dev, review, research)." },
                model: { type: "string", description: "Model id for set_role." },
                reasoning_effort: { type: ["string", "null"], description: "Reasoning effort from codex_models. null uses the model default." },
                service_tier: { type: "string", enum: ["inherit", "default", "priority", "ultrafast"],
                    description: "Speed for set_role. inherit clears the override, default forces standard, priority selects Fast." },
                sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
                approval_policy: { type: "string", enum: ["untrusted", "on-request", "never"] },
                default_enabled: { type: "boolean" },
                workspace: { type: "string" },
                patterns: { type: "array", items: { type: "string" } },
                auto_approve_non_high_risk: { type: "boolean" },
                workflows: { type: "object", description: "Workflow selection, difficulty mapping and named profiles for set_workflows." },
                dynamic_tools_handoff: { type: "boolean", description: "Enable experimental dynamicTools mid-turn handoff (default false)." },
                adaptive_model_routing: { type: "boolean", description: "Enable experimental risk-tier adaptive effort/model routing (default false)." },
                routing_tiers: { type: "object", description: "Optional per-tier overrides { simple?, normal?, complex?: { model?, reasoningEffort?, serviceTier? } }." },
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
export async function handleToolCall(name, args, client = serverClient, host = "agy") {
    const schema = TOOLS.find((tool) => tool.name === name)?.inputSchema;
    if (!schema)
        throw new Error("Unknown tool: " + name);
    const conversationId = Object.hasOwn(schema.properties, "conversation_id") ? explicitConversationId(args) : undefined;
    if (conversationId && conversationHost(conversationId) !== host) {
        throw new OrchestratorError("INVALID_IDENTITY", "Conversation belongs to a different host");
    }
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
        const contractRef = parseContractRef(args.contract_ref);
        const purpose = parseJobPurpose(args.purpose);
        const acceptedFindingIds = parseAcceptedFindingIds(args.accepted_finding_ids);
        const riskTier = parseRiskTier(args.risk_tier);
        return client.runTurn({
            conversationId: conversationId, role, prompt, contextFiles, cwd, timeoutSec,
            async: args.async === true, requestId: optionalString(args, "request_id"),
            contractRef, purpose, acceptedFindingIds, riskTier,
        });
    }
    if (name === "codex_review") {
        const targetType = requiredString(args, "target_type");
        const contractRef = parseContractRef(args.contract_ref);
        const purpose = parseJobPurpose(args.purpose) ?? (contractRef ? "review" : undefined);
        if (purpose !== undefined && purpose !== "review") {
            throw new OrchestratorError("INVALID_ARGUMENT", "codex_review purpose must be 'review'");
        }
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
            contractRef,
            purpose,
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
        if (action === "prepare_workflow" && host === "pi") {
            return updateSessionWorkflow(client.store, sessionId, cwd, { action: "start", resume: args.resume === true });
        }
        if (action === "workflow_options") {
            return { ...sessionWorkflow(state, config, sessionId, cwd), options: workflowOptions(config) };
        }
        if (action === "set_workflow") {
            if (args.confirm_workflow !== true)
                throw new OrchestratorError("USER_CONFIRMATION_REQUIRED", "Ask the user to choose the workflow first");
            const scope = args.workflow_scope ?? "session";
            if (scope !== "session" && scope !== "project" && scope !== "forget")
                throw new OrchestratorError("INVALID_ARGUMENT", "Invalid workflow scope");
            const { options: _options, ...choice } = await updateSessionWorkflow(client.store, sessionId, cwd, {
                action: "choose", selection: requiredString(args, "workflow_id").trim(), scope,
            });
            return choice;
        }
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
            const managed = ownValue(state.managed, sessionId);
            const choice = sessionWorkflow(state, config, sessionId, cwd);
            const sessionJobs = Object.values(jobs(state)).filter(j => j.conversationId === sessionId);
            const summarize = (j) => ({ job_id: j.jobId, role: j.role, phase: j.phase, request_id: j.requestId });
            return {
                conversationId: sessionId, host, workflowChoice: choice,
                enabled: isCodexEnabled(sessionId, cwd ? [cwd] : [], cwd, config, state),
                explicitEnabled: conv?.enabled ?? null,
                cwd: conv?.cwd ?? null,
                configuredRoles: config.roles,
                workflows: { ...(config.workflows ?? DEFAULT_WORKFLOWS), selection: choice.selection },
                roles: rolesSummary,
                activeJobs: sessionJobs.filter(reserved).map(summarize),
                recentJobs: sessionJobs.sort((a, b) => (b.acceptedSeq ?? 0) - (a.acceptedSeq ?? 0)).slice(0, 8).map(summarize),
                pendingInteractions: answerableInteractions(state, sessionId),
                ...(managed && {
                    managed: {
                        enabled: managed.enabled,
                        activeContractRef: managed.activeTaskId && managed.activeVersion && managed.activeContentHash
                            ? { task_id: managed.activeTaskId, version: managed.activeVersion, content_hash: managed.activeContentHash }
                            : null,
                        baselineFingerprint: managed.baseline?.fingerprint ?? null,
                        lastVerifiedFingerprint: managed.lastVerifiedFingerprint ?? null,
                        sameFailureStreak: managed.sameFailureStreak ?? 0,
                        workflow: workflowProgress(Object.values(jobs(state)), sessionId, managed, managed.activeTaskId && managed.activeVersion
                            ? ownValue(managed.contracts, contractKey(managed.activeTaskId, managed.activeVersion)) : undefined),
                        contractCount: Object.keys(managed.contracts).length,
                        adjudicationCount: Object.keys(managed.adjudications).length,
                        ...(args.include_adjudications === true && {
                            adjudications: Object.values(managed.adjudications),
                            adjudicationHistory: managed.adjudicationHistory ?? [],
                        }),
                    },
                }),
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
        if (action === "set_contract") {
            const taskId = requiredString(args, "task_id").trim();
            const version = args.version;
            if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
                throw new OrchestratorError("INVALID_ARGUMENT", "version must be a positive integer");
            }
            const goal = requiredString(args, "goal").trim();
            const parseList = (key, required = false) => {
                const val = args[key];
                if (val === undefined) {
                    if (required)
                        throw new OrchestratorError("INVALID_ARGUMENT", `${key} must be a non-empty array of strings`);
                    return [];
                }
                if (!Array.isArray(val) || !val.every((entry) => typeof entry === "string" && entry.trim().length > 0)) {
                    throw new OrchestratorError("INVALID_ARGUMENT", `${key} must be an array of non-empty strings`);
                }
                if (required && val.length === 0) {
                    throw new OrchestratorError("INVALID_ARGUMENT", `${key} must be non-empty`);
                }
                return val.map((entry) => entry.trim());
            };
            const acceptance = parseList("acceptance", true);
            if (new Set(acceptance).size !== acceptance.length) {
                throw new OrchestratorError("INVALID_ARGUMENT", "Acceptance criteria must be unique");
            }
            const acceptanceCommands = args.acceptance_commands;
            if (acceptanceCommands !== undefined && (!isRecord(acceptanceCommands) || Object.entries(acceptanceCommands).some(([criterion, command]) => !acceptance.includes(criterion) || typeof command !== "string" || !command.trim())))
                throw new OrchestratorError("INVALID_ARGUMENT", "acceptance_commands must map registered criteria to non-empty commands");
            const commands = acceptanceCommands;
            const reviewRequired = args.review_required;
            if (reviewRequired !== undefined && typeof reviewRequired !== "boolean") {
                throw new OrchestratorError("INVALID_ARGUMENT", "review_required must be boolean");
            }
            const expectedScope = parseList("expected_scope", false);
            const nonGoals = parseList("non_goals", false);
            const supersedesVersion = args.supersedes_version !== undefined
                ? (() => {
                    if (typeof args.supersedes_version !== "number" || !Number.isSafeInteger(args.supersedes_version) || args.supersedes_version < 1) {
                        throw new OrchestratorError("INVALID_ARGUMENT", "supersedes_version must be a positive integer");
                    }
                    return args.supersedes_version;
                })()
                : undefined;
            const supersedesNote = optionalString(args, "supersedes_note")?.trim();
            const requestedTier = parseRiskTier(args.risk_tier);
            const requestedFlow = optionalString(args, "workflow_id")?.trim();
            const refreshBaseline = args.refresh_baseline === true;
            let registered = false;
            return client.store.mutate((st) => {
                const conv = getOrCreateConversation(st, sessionId);
                const targetCwd = canonicalWorkspace(cwd || conv.cwd || process.cwd());
                if (conv.cwd && !samePath(canonicalWorkspace(conv.cwd), targetCwd)) {
                    throw new OrchestratorError("WORKSPACE_MISMATCH", "Contract workspace differs from the conversation workspace");
                }
                conv.cwd ||= targetCwd;
                const managed = getOrCreateManagedState(st, sessionId);
                const maxExistingVersion = Object.values(managed.contracts)
                    .filter((entry) => entry.taskId === taskId)
                    .reduce((max, entry) => Math.max(max, entry.version), 0);
                if (version < maxExistingVersion) {
                    throw new OrchestratorError("STALE_CONTRACT", `Cannot register or reactivate contract ${taskId} v${version}; newer version v${maxExistingVersion} already exists`);
                }
                const key = contractKey(taskId, version);
                const existing = ownValue(managed.contracts, key);
                // Replay the original policy even if the user has edited or deleted the template.
                const workflow = existing ? existing.workflow : (() => {
                    const current = loadConfig();
                    const choice = requireWorkflow(st, current, sessionId, targetCwd);
                    if (requestedFlow && (choice.source === "session" || choice.source === "project") && requestedFlow !== choice.selection) {
                        throw new OrchestratorError("WORKFLOW_SELECTION_CONFLICT", "Change the session workflow before registering a different flow");
                    }
                    return selectWorkflow({ ...(current.workflows ?? DEFAULT_WORKFLOWS), selection: choice.selection }, requestedFlow || undefined, requestedTier, goal, expectedScope, acceptance);
                })();
                if (existing && ((requestedFlow && requestedFlow !== "auto" && requestedFlow !== workflow?.id) ||
                    (requestedTier && workflow && requestedTier !== workflow.tier))) {
                    throw new OrchestratorError("CONTRACT_VERSION_CONFLICT", "Workflow and risk tier are fixed for this contract version");
                }
                const riskTier = workflow?.tier ?? requestedTier;
                if (workflow && reviewRequired !== undefined && reviewRequired !== (workflow.maxReviews > 0)) {
                    throw new OrchestratorError("INVALID_ARGUMENT", "review_required conflicts with the selected workflow. Choose a matching profile.");
                }
                if (!workflow && reviewRequired === false && riskTier !== "simple") {
                    throw new OrchestratorError("INVALID_ARGUMENT", "Only simple contracts can opt out of independent Review");
                }
                const required = workflow ? workflow.maxReviews > 0 : reviewRequired;
                const contentHash = canonicalContractHash({ taskId, version, supersedesVersion, supersedesNote, goal, acceptance,
                    acceptanceCommands: commands, reviewRequired: required, workflow, expectedScope, nonGoals });
                if (existing) {
                    if (existing.contentHash !== contentHash || !samePath(existing.canonicalCwd, targetCwd)) {
                        throw new OrchestratorError("CONTRACT_VERSION_CONFLICT", `Contract ${taskId} v${version} already exists with different content; increment version instead of overwriting`);
                    }
                }
                else {
                    if (maxExistingVersion > 0 ? supersedesVersion !== maxExistingVersion || !supersedesNote : supersedesVersion !== undefined) {
                        throw new OrchestratorError("INVALID_ARGUMENT", maxExistingVersion > 0
                            ? `A new version must specify supersedes_version=${maxExistingVersion} and supersedes_note`
                            : "The first contract version cannot supersede an unregistered version");
                    }
                    const record = {
                        taskId,
                        version,
                        contentHash,
                        ...(supersedesVersion !== undefined && { supersedesVersion }),
                        ...(supersedesNote && { supersedesNote }),
                        goal,
                        acceptance,
                        ...(commands && { acceptanceCommands: commands }),
                        ...(required !== undefined && { reviewRequired: required }),
                        ...(workflow && { workflow }),
                        expectedScope,
                        nonGoals,
                        canonicalCwd: targetCwd,
                        createdAt: new Date().toISOString(),
                    };
                    Object.defineProperty(managed.contracts, key, {
                        value: record,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                }
                const existingTask = ownValue(managed.tasks, taskId);
                if (existing && existingTask && !refreshBaseline && (managed.enabled || managed.activeTaskId !== taskId)) {
                    const baseline = existingTask.baseline ?? managed.baseline;
                    return {
                        conversationId: sessionId, managedEnabled: managed.enabled,
                        contract_ref: { task_id: taskId, version, content_hash: contentHash },
                        task: { task_id: taskId, phase: existingTask.phase, risk_tier: existingTask.riskTier },
                        workflow: workflowProgress(Object.values(jobs(st)), sessionId, managed, existing),
                        baseline: baseline && { ...baseline, preExistingDirtyFiles: Object.keys(baseline.files).sort() },
                    };
                }
                client.assertBindingIdle(st, sessionId);
                if (managed.activeTaskId === taskId && managed.activeVersion !== version) {
                    managed.lastVerifiedFingerprint = undefined;
                    if (existingTask)
                        existingTask.lastVerifiedFingerprint = undefined;
                }
                const isNewTask = managed.activeTaskId !== taskId;
                if (isNewTask || !managed.baseline || refreshBaseline) {
                    managed.baseline = (!refreshBaseline && existingTask?.baseline) || captureWorkspaceSnapshot(targetCwd);
                    managed.lastVerifiedFingerprint = undefined;
                    managed.sameFailureStreak = 0;
                    managed.lastFailureSignature = undefined;
                }
                const savedRecord = ownValue(managed.contracts, key);
                const taskRecord = syncTaskOnSetContract(managed, savedRecord, managed.baseline, riskTier);
                managed.enabled = true;
                managed.activeTaskId = taskId;
                managed.activeVersion = version;
                managed.activeContentHash = contentHash;
                managed.updatedAt = new Date().toISOString();
                conv.updatedAt = managed.updatedAt;
                registered = true;
                return {
                    conversationId: sessionId,
                    managedEnabled: true,
                    contract_ref: { task_id: taskId, version, content_hash: contentHash },
                    task: { task_id: taskRecord.taskId, phase: taskRecord.phase, risk_tier: taskRecord.riskTier },
                    workflow: workflowProgress(Object.values(jobs(st)), sessionId, managed, savedRecord),
                    baseline: {
                        canonicalCwd: managed.baseline.canonicalCwd,
                        isGit: managed.baseline.isGit,
                        head: managed.baseline.head,
                        fingerprint: managed.baseline.fingerprint,
                        preExistingDirtyFiles: Object.keys(managed.baseline.files).sort(),
                    },
                };
            }, () => registered);
        }
        if (action === "adjudicate") {
            if (!Array.isArray(args.findings) || args.findings.length === 0) {
                throw new OrchestratorError("INVALID_ARGUMENT", "findings must be a non-empty array");
            }
            const parsedFindings = args.findings.map(validateAdjudicationInput);
            const requestedTaskId = optionalString(args, "task_id")?.trim();
            const requestedVersion = args.contract_version !== undefined
                ? (() => {
                    if (typeof args.contract_version !== "number" || !Number.isSafeInteger(args.contract_version) || args.contract_version < 1) {
                        throw new OrchestratorError("INVALID_ARGUMENT", "contract_version must be a positive integer");
                    }
                    return args.contract_version;
                })()
                : undefined;
            return client.store.mutate((st) => {
                const managed = ownValue(st.managed, sessionId);
                if (!managed || !managed.activeTaskId || !managed.activeVersion) {
                    throw new OrchestratorError("CONTRACT_NOT_FOUND", "No active managed contract to adjudicate against");
                }
                const taskId = requestedTaskId ?? managed.activeTaskId;
                if (taskId !== managed.activeTaskId) {
                    throw new OrchestratorError("STALE_CONTRACT", `Task ${taskId} is not the active task (${managed.activeTaskId})`);
                }
                if (requestedVersion !== undefined && requestedVersion !== managed.activeVersion) {
                    throw new OrchestratorError("STALE_CONTRACT", `Adjudication contract_version v${requestedVersion} does not match active v${managed.activeVersion}`);
                }
                const activeContract = ownValue(managed.contracts, contractKey(taskId, managed.activeVersion));
                if (!activeContract || !managed.enabled || requestedVersion === undefined) {
                    throw new OrchestratorError("EVIDENCE_REQUIRED", "Adjudication requires the active contract_version");
                }
                client.assertBindingIdle(st, sessionId);
                const target = captureWorkspaceSnapshot(activeContract.canonicalCwd);
                if (!target.complete)
                    throw new OrchestratorError("EVIDENCE_REQUIRED", "Workspace snapshot is incomplete");
                const targetFingerprint = target.fingerprint;
                const now = new Date().toISOString();
                for (const item of parsedFindings) {
                    const key = adjudicationKey(taskId, item.findingId);
                    const source = item.sourceJobId ? ownValue(jobs(st), item.sourceJobId) : undefined;
                    if (item.sourceJobId && (!source || source.kind !== "review" || source.conversationId !== sessionId ||
                        source.contractRef?.content_hash !== activeContract.contentHash || source.phase !== "terminal" ||
                        source.result?.status !== "completed" || source.result.reviewEvidenceGap || !source.result.reviewText ||
                        source.result.evidenceFingerprint !== targetFingerprint)) {
                        throw new OrchestratorError("STALE_FINDING_ADJUDICATION", "Source Review does not match the current contract and workspace evidence");
                    }
                    if ((!source && (!item.evidenceRef || !item.targetFingerprint)) ||
                        (item.targetFingerprint && item.targetFingerprint !== targetFingerprint)) {
                        throw new OrchestratorError("EVIDENCE_REQUIRED", "Provide matching Review evidence or the inspected target_fingerprint and evidence_ref");
                    }
                    const previous = findAdjudication(managed, taskId, item.findingId);
                    if (item.closed && (previous?.decision !== "ACCEPT" || previous.taskId !== taskId)) {
                        throw new OrchestratorError("INVALID_FINDING_ADJUDICATION", "Only an existing accepted finding can be closed");
                    }
                    if (previous) {
                        (managed.adjudicationHistory ??= []).push(previous);
                        const legacyKey = taskId + ":" + item.findingId;
                        if (ownValue(managed.adjudications, legacyKey) === previous)
                            delete managed.adjudications[legacyKey];
                    }
                    Object.defineProperty(managed.adjudications, key, {
                        value: {
                            findingId: item.findingId,
                            taskId,
                            contractVersion: managed.activeVersion,
                            ...(item.severity && { severity: item.severity }),
                            decision: item.decision,
                            rationale: item.rationale,
                            ...(item.evidenceRef && { evidenceRef: item.evidenceRef }),
                            ...(item.sourceJobId && { sourceJobId: item.sourceJobId }),
                            targetFingerprint,
                            ...(item.closed && { closed: true }),
                            updatedAt: now,
                        },
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                }
                managed.updatedAt = now;
                const taskAdjudications = Object.values(managed.adjudications).filter((entry) => entry.taskId === taskId && entry.contractVersion === managed.activeVersion);
                return {
                    conversationId: sessionId,
                    task_id: taskId,
                    contract_version: managed.activeVersion,
                    targetFingerprint: targetFingerprint ?? null,
                    accepted: taskAdjudications.filter((e) => e.decision === "ACCEPT").map((e) => e.findingId),
                    rejected: taskAdjudications.filter((e) => e.decision === "REJECT").map((e) => ({ finding_id: e.findingId, rationale: e.rationale })),
                    deferred: taskAdjudications.filter((e) => e.decision === "DEFER").map((e) => ({ finding_id: e.findingId, rationale: e.rationale })),
                    needs_evidence: taskAdjudications.filter((e) => e.decision === "NEEDS_EVIDENCE").map((e) => e.findingId),
                };
            });
        }
        if (action === "verify_scope") {
            const markVerified = args.mark_verified === true;
            return client.store.mutate((st) => {
                const managed = ownValue(st.managed, sessionId);
                if (!managed || !managed.activeTaskId || !managed.activeVersion || !managed.baseline) {
                    throw new OrchestratorError("CONTRACT_NOT_FOUND", "No active managed contract or workspace baseline found");
                }
                const contract = ownValue(managed.contracts, contractKey(managed.activeTaskId, managed.activeVersion));
                if (!contract) {
                    throw new OrchestratorError("CONTRACT_NOT_FOUND", "Active contract record is missing");
                }
                const check = checkWorkspaceDiff(contract.canonicalCwd, managed.baseline, contract.expectedScope, managed.lastVerifiedFingerprint);
                if (markVerified) {
                    if (!check.complete)
                        throw new OrchestratorError("EVIDENCE_REQUIRED", "Workspace or baseline snapshot is incomplete");
                    client.assertBindingIdle(st, sessionId);
                    managed.lastVerifiedFingerprint = check.currentFingerprint;
                    const activeTask = ownValue(managed.tasks, contract.taskId);
                    if (activeTask)
                        activeTask.lastVerifiedFingerprint = check.currentFingerprint;
                    managed.updatedAt = new Date().toISOString();
                    check.evidenceStale = false;
                    check.lastVerifiedFingerprint = check.currentFingerprint;
                }
                return {
                    conversationId: sessionId,
                    task_id: contract.taskId,
                    contract_version: contract.version,
                    ...check,
                };
            }, () => markVerified);
        }
        if (action === "close_managed") {
            if (args.confirm_close !== true) {
                throw new OrchestratorError("USER_CONFIRMATION_REQUIRED", "close_managed requires confirm_close: true");
            }
            return client.store.mutate((st) => {
                client.assertBindingIdle(st, sessionId);
                const managed = ownValue(st.managed, sessionId);
                if (!managed) {
                    return { conversationId: sessionId, managedEnabled: false };
                }
                managed.enabled = false;
                managed.updatedAt = new Date().toISOString();
                return {
                    conversationId: sessionId,
                    managedEnabled: false,
                    preservedContracts: Object.keys(managed.contracts).length,
                    preservedAdjudications: Object.keys(managed.adjudications).length,
                };
            });
        }
        if (action === "list_tasks") {
            const managed = ownValue(state.managed, sessionId);
            return {
                conversationId: sessionId,
                managedEnabled: managed?.enabled ?? false,
                activeTaskId: managed?.activeTaskId ?? null,
                tasks: listTasksSummary(managed),
            };
        }
        if (action === "switch_task") {
            const taskId = requiredString(args, "task_id").trim();
            return client.store.mutate((st) => {
                client.assertBindingIdle(st, sessionId);
                const managed = ownValue(st.managed, sessionId);
                if (!managed)
                    throw new OrchestratorError("TASK_NOT_FOUND", "No managed tasks registered in this conversation");
                const switched = switchActiveTask(managed, taskId);
                return {
                    conversationId: sessionId,
                    activeTaskId: switched.taskId,
                    contract_ref: {
                        task_id: switched.taskId,
                        version: switched.activeVersion,
                        content_hash: switched.activeContentHash,
                    },
                    phase: switched.phase,
                    risk_tier: switched.riskTier,
                    workflow: workflowProgress(Object.values(jobs(st)), sessionId, managed, ownValue(managed.contracts, contractKey(switched.taskId, switched.activeVersion))),
                };
            });
        }
        if (action === "update_task") {
            const requestedTaskId = optionalString(args, "task_id")?.trim();
            const nextPhase = args.phase !== undefined ? parseTaskPhase(args.phase) : undefined;
            const nextRiskTier = parseRiskTier(args.risk_tier);
            const note = optionalString(args, "note")?.trim();
            if (nextPhase === undefined && nextRiskTier === undefined) {
                throw new OrchestratorError("INVALID_ARGUMENT", "update_task requires phase and/or risk_tier");
            }
            return client.store.mutate((st) => {
                const managed = ownValue(st.managed, sessionId);
                const taskId = requestedTaskId ?? managed?.activeTaskId;
                if (!managed || !taskId)
                    throw new OrchestratorError("TASK_NOT_FOUND", "No active task to update");
                const task = ownValue(managed.tasks, taskId);
                if (!task)
                    throw new OrchestratorError("TASK_NOT_FOUND", `Task ${taskId} not found`);
                const contract = ownValue(managed.contracts, contractKey(taskId, task.activeVersion));
                if (contract?.workflow && nextRiskTier && nextRiskTier !== contract.workflow.tier) {
                    throw new OrchestratorError("CONTRACT_VERSION_CONFLICT", "Register a new contract version to change the workflow tier");
                }
                if (nextPhase === "completed") {
                    const fingerprint = optionalString(args, "target_fingerprint");
                    const devJobId = optionalString(args, "implementation_job_id");
                    const reviewJobId = optionalString(args, "review_job_id");
                    if (!managed.enabled || managed.activeTaskId !== taskId || managed.activeVersion !== task.activeVersion || !contract || !managed.baseline) {
                        throw new OrchestratorError("STALE_CONTRACT", "Completion requires the active managed contract and its baseline");
                    }
                    client.assertBindingIdle(st, sessionId);
                    const scope = checkWorkspaceDiff(contract.canonicalCwd, managed.baseline, contract.expectedScope, managed.lastVerifiedFingerprint);
                    if (!scope.complete || !fingerprint || scope.evidenceStale || scope.currentFingerprint !== fingerprint || scope.unexpectedFiles.length) {
                        throw new OrchestratorError("EVIDENCE_REQUIRED", "Completion requires verified, current, in-scope workspace evidence");
                    }
                    const devJob = devJobId ? ownValue(jobs(st), devJobId) : undefined;
                    if (!devJob || devJob.conversationId !== sessionId || devJob.contractRef?.content_hash !== contract.contentHash ||
                        devJob.kind !== "turn" || devJob.purpose === "research" || devJob.phase !== "terminal" ||
                        devJob.result?.evidenceFingerprint !== fingerprint) {
                        throw new OrchestratorError("EVIDENCE_REQUIRED", "Completion requires a matching Dev Job with current acceptance evidence");
                    }
                    const report = validateDevReport(devJob.result, devJob, contract);
                    if (report.status !== "valid" || report.outcome !== "COMPLETED") {
                        throw new OrchestratorError("EVIDENCE_REQUIRED", "Acceptance checks remain unresolved: " + report.issues.join("; "));
                    }
                    const findings = Object.values(managed.adjudications).filter((item) => item.taskId === taskId);
                    if (findings.some((item) => item.decision === "NEEDS_EVIDENCE" ||
                        (item.decision === "ACCEPT" && (!item.closed || item.contractVersion !== contract.version || item.targetFingerprint !== fingerprint)))) {
                        throw new OrchestratorError("EVIDENCE_REQUIRED", "Unresolved findings require current evidence and adjudication");
                    }
                    if (contract.workflow) {
                        const { lastDev, reviews } = workflowHistory(Object.values(jobs(st)), sessionId, contract);
                        const latestReview = reviews.at(-1);
                        if (devJobId !== lastDev?.jobId || (contract.reviewRequired && (!latestReview || latestReview.jobId !== reviewJobId ||
                            (latestReview.acceptedSeq ?? 0) <= (devJob.acceptedSeq ?? 0)))) {
                            throw new OrchestratorError("EVIDENCE_REQUIRED", "Use the latest implementation and a review after its last change");
                        }
                    }
                    if (reviewJobId || contract.reviewRequired !== false || (!contract.workflow &&
                        (task.riskTier !== "simple" || (nextRiskTier && nextRiskTier !== "simple")))) {
                        const review = reviewJobId ? ownValue(jobs(st), reviewJobId) : undefined;
                        if (!review || review.conversationId !== sessionId || review.contractRef?.content_hash !== contract.contentHash ||
                            review.kind !== "review" || review.phase !== "terminal" || review.result?.status !== "completed" ||
                            review.result.reviewEvidenceGap || !review.result.reviewText || review.result.evidenceFingerprint !== fingerprint) {
                            throw new OrchestratorError("EVIDENCE_REQUIRED", "Completion requires a matching, current custom Review Job");
                        }
                        const reviewText = review.result.reviewText;
                        const verdict = reviewText.match(/^## Verdict\s*\n\s*(NO_VERIFIED_BLOCKERS|HAS_BLOCKERS)\s*$/m)?.[1];
                        const ids = [...reviewText.matchAll(/^\s*[-*]\s*\[([^\]]+)\]\s*\[P[01]\]/gm)].map((match) => match[1]);
                        if (!verdict || (verdict === "HAS_BLOCKERS" && ids.length === 0) || ids.some((id) => !findings.some((item) => item.findingId === id && item.sourceJobId === reviewJobId && item.targetFingerprint === fingerprint))) {
                            throw new OrchestratorError("EVIDENCE_REQUIRED", "Review verdict or finding adjudication is incomplete");
                        }
                    }
                    task.completionEvidence = { fingerprint, implementationJobId: devJob.jobId, ...(reviewJobId && { reviewJobId }) };
                }
                if (nextPhase !== undefined)
                    transitionTaskPhase(task, nextPhase, note);
                if (nextRiskTier !== undefined)
                    task.riskTier = nextRiskTier;
                managed.updatedAt = task.updatedAt;
                return {
                    conversationId: sessionId,
                    task_id: task.taskId,
                    phase: task.phase,
                    risk_tier: task.riskTier,
                    phase_history: task.phaseHistory,
                    completion_evidence: task.completionEvidence ?? null,
                };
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
                supportedReasoningEfforts: m.supportedReasoningEfforts?.map((e) => e.reasoningEffort) ?? [],
                serviceTiers: m.serviceTiers?.map(t => t.id) ?? m.additionalSpeedTiers ?? [],
                defaultServiceTier: m.defaultServiceTier ?? null,
            })),
        };
    }
    if (name === "codex_config") {
        const action = String(args.action || "");
        if (action === "get") {
            return { configPath: getConfigPath(), statePath: getStatePath(), config: { ...config, workflows: config.workflows ?? DEFAULT_WORKFLOWS } };
        }
        if (action === "set_role") {
            const role = requiredString(args, "role").trim();
            if ((args.sandbox !== undefined && !isSandboxMode(args.sandbox)) ||
                (args.approval_policy !== undefined && !isApprovalPolicy(args.approval_policy))) {
                throw new OrchestratorError("INVALID_ARGUMENT", "Invalid role sandbox or approval policy");
            }
            if (args.reasoning_effort != null)
                requiredString(args, "reasoning_effort");
            const serviceTier = args.service_tier;
            if (serviceTier !== undefined && serviceTier !== "inherit" && !isServiceTier(serviceTier)) {
                throw new OrchestratorError("INVALID_ARGUMENT", "Invalid service_tier");
            }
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
                    serviceTier: serviceTier === "inherit" ? undefined : serviceTier ?? prev.serviceTier,
                    reasoningEffort: args.reasoning_effort === null ? null :
                        typeof args.reasoning_effort === "string" ? args.reasoning_effort : prev.reasoningEffort,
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
        if (action === "set_workflows") {
            const workflows = args.workflows;
            if (!validWorkflows(workflows))
                throw new OrchestratorError("INVALID_ARGUMENT", "Invalid profiles, limits or workflow selection");
            return client.store.locked(() => {
                const current = loadConfig();
                current.workflows = workflows;
                saveConfig(current);
                return { workflows };
            });
        }
        if (action === "set_experimental") {
            return client.store.locked(() => {
                client.store.read();
                const config = loadConfig();
                const current = config.experimental ?? structuredClone(DEFAULT_EXPERIMENTAL_CONFIG);
                if (args.dynamic_tools_handoff !== undefined) {
                    if (typeof args.dynamic_tools_handoff !== "boolean") {
                        throw new OrchestratorError("INVALID_ARGUMENT", "dynamic_tools_handoff must be boolean");
                    }
                    current.dynamicToolsHandoff = args.dynamic_tools_handoff;
                }
                if (args.adaptive_model_routing !== undefined) {
                    if (typeof args.adaptive_model_routing !== "boolean") {
                        throw new OrchestratorError("INVALID_ARGUMENT", "adaptive_model_routing must be boolean");
                    }
                    current.adaptiveModelRouting = args.adaptive_model_routing;
                }
                if (args.routing_tiers !== undefined) {
                    if (!isRecord(args.routing_tiers)) {
                        throw new OrchestratorError("INVALID_ARGUMENT", "routing_tiers must be an object");
                    }
                    const nextTiers = { ...current.routingTiers };
                    for (const [tier, rawOverride] of Object.entries(args.routing_tiers)) {
                        if (!VALID_RISK_TIERS.includes(tier) || !isRecord(rawOverride)) {
                            throw new OrchestratorError("INVALID_ARGUMENT", `Invalid routing_tiers entry: ${tier}`);
                        }
                        const override = {};
                        if (rawOverride.model !== undefined) {
                            if (typeof rawOverride.model !== "string" || !rawOverride.model.trim()) {
                                throw new OrchestratorError("INVALID_ARGUMENT", `routing_tiers.${tier}.model must be non-empty string`);
                            }
                            override.model = rawOverride.model.trim();
                        }
                        if (rawOverride.serviceTier !== undefined) {
                            if (!isServiceTier(rawOverride.serviceTier))
                                throw new OrchestratorError("INVALID_ARGUMENT", "Invalid routing serviceTier");
                            override.serviceTier = rawOverride.serviceTier;
                        }
                        if (rawOverride.reasoningEffort !== undefined) {
                            if (rawOverride.reasoningEffort !== null && (typeof rawOverride.reasoningEffort !== "string" || !rawOverride.reasoningEffort.trim())) {
                                throw new OrchestratorError("INVALID_ARGUMENT", `routing_tiers.${tier}.reasoningEffort must be string or null`);
                            }
                            override.reasoningEffort = rawOverride.reasoningEffort;
                        }
                        nextTiers[tier] = override;
                    }
                    current.routingTiers = nextTiers;
                }
                config.experimental = current;
                saveConfig(config);
                return { experimental: config.experimental, configPath: getConfigPath() };
            });
        }
        throw new Error(`Unsupported config action: ${action}`);
    }
    throw new Error(`Unknown tool: ${name}`);
}
const agy = process.env.CODEX_ORCHESTRATOR_AGY_NATIVE === "1" ? new AgyWakeup() : undefined;
async function dispatchTool(name, args, signal) {
    const autoStart = process.env.CODEX_ORCHESTRATOR_USE_BROKER === "1";
    if (!autoStart && !process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET?.trim()) {
        if (agy)
            throw new OrchestratorError("BROKER_REQUIRED", "AGY native background tasks require the shared Broker");
        return { isError: false, body: await handleToolCall(name, args) };
    }
    const socket = resolveBrokerSocketPath();
    const info = autoStart ? await ensureBroker(socket) : await brokerRequest(socket, "ping", {}, 2000);
    checkWorkflowBroker(info, name, args);
    if (signal && (!isRecord(info) || typeof info.dataDir !== "string" || !samePath(info.dataDir, resolveDataDir()))) {
        throw new OrchestratorError("BROKER_DIRECTORY_MISMATCH", "AGY and Broker must share CODEX_ORCHESTRATOR_DATA_DIR");
    }
    signal?.throwIfAborted();
    return callToolViaBroker(socket, name, args);
}
async function handleRpcMessage(msg) {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {});
    if (id === undefined) {
        if (method === "notifications/cancelled" && validRpcId(params.requestId))
            agy?.cancel(params.requestId);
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
            writeJsonLine({ jsonrpc: "2.0", id, result: { tools: agy ? agyTools(TOOLS) : TOOLS } });
            return;
        }
        if (method === "tools/call") {
            const toolName = String(params.name || "");
            const toolArgs = (isRecord(params.arguments) ? params.arguments : {});
            try {
                if (!validRpcId(id))
                    throw new OrchestratorError("INVALID_ARGUMENT", "Invalid MCP request ID");
                const result = agy?.handles(toolName)
                    ? await agy.run(id, toolName, toolArgs, explicitConversationId(toolArgs), (args, signal) => dispatchTool(toolName, args, signal))
                    : await dispatchTool(toolName, toolArgs);
                if (!result)
                    return;
                if (agy && isRecord(result.body))
                    delete result.body.waitCommand;
                writeJsonLine({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        content: [{ type: "text", text: JSON.stringify(result.body, null, 2) }],
                        isError: result.isError,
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
    pruneOldOutputs();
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
        agy?.close();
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
