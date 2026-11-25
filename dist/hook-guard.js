import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCodexEnabled, isPathWithinRoot, isProcessAlive, loadConfig, loadState, resolveDataDir, } from "./config.js";
const WRITE_TOOLS = new Set([
    "write_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
]);
const CODEX_TOOLS = new Set([
    "codex_turn",
    "codex_review",
    "codex_reply",
    "codex_session",
    "codex_models",
    "codex_config",
]);
const CODEX_TOOLS_NEEDING_CONV_ID = new Set([
    "codex_turn",
    "codex_review",
    "codex_reply",
    "codex_session",
]);
function extractTargetPath(args) {
    if (!args)
        return "";
    for (const key of ["Path", "TargetFile", "AbsolutePath", "FilePath", "path"]) {
        const val = args[key];
        if (typeof val === "string" && val.trim()) {
            return val.trim();
        }
    }
    return "";
}
function isSafeNonCodeWritePath(targetPath, input, dataDir) {
    const resolved = path.isAbsolute(targetPath)
        ? path.resolve(targetPath)
        : path.resolve(input.cwd || process.cwd(), targetPath);
    if (input.artifactDirectoryPath && isPathWithinRoot(resolved, input.artifactDirectoryPath)) {
        return true;
    }
    if (isPathWithinRoot(resolved, dataDir)) {
        return true;
    }
    if (isPathWithinRoot(resolved, "/tmp") || isPathWithinRoot(resolved, "/private/tmp")) {
        return true;
    }
    return false;
}
export function evaluateHook(stage, input) {
    const conversationId = input.conversationId || "";
    const workspacePaths = Array.isArray(input.workspacePaths) ? input.workspacePaths : [];
    const cwd = input.cwd || workspacePaths[0];
    const enabled = isCodexEnabled(conversationId, workspacePaths, cwd);
    if (stage === "session-start") {
        if (!enabled)
            return {};
        const config = loadConfig();
        const state = loadState();
        const conv = conversationId ? state.conversations[conversationId] : undefined;
        const roleEntries = Object.entries(conv?.roles || {})
            .map(([role, slot]) => `${role}=${slot.model}(${slot.threadId})`)
            .join(", ");
        const modelInfo = Object.entries(config.roles)
            .map(([role, cfg]) => `${role}:${cfg.model}`)
            .join(", ");
        const message = [
            `[codex-orchestrator] Codex 统一委派模式已启用（conversationId=${conversationId || "unknown"}）。`,
            `默认角色模型: ${modelInfo}。`,
            roleEntries
                ? `当前已绑定持久 Thread: ${roleEntries}。`
                : "当前尚未建立 Thread；请先读 codex-orchestrator Skill 再委派分析与实现。",
            "严禁直接编辑工作区源码文件（写操作将被 Hook 拦截）；请通过 codex_turn / codex_review 委派。",
        ].join(" ");
        return {
            injectSteps: [{ systemMessage: { systemMessage: message } }],
        };
    }
    if (stage === "pre-invocation") {
        if (Number(input.invocationNum || 0) !== 0)
            return {};
        const state = loadState();
        const conv = conversationId ? state.conversations[conversationId] : undefined;
        const pending = (conv?.pendingInteractions || []).filter((item) => isProcessAlive(item.ownerPid));
        if (pending.length === 0)
            return {};
        const summaryList = pending
            .map((item) => `- ${item.interactionId} (${item.kind}): ${item.summary}`)
            .join("\n");
        return {
            injectSteps: [
                {
                    systemMessage: {
                        systemMessage: `[codex-orchestrator] 当前会话存在尚未回传给 Codex 的挂起交互：\n${summaryList}\n请在收到用户决定后第一时间调用 codex_reply(interaction_id=...) 原地恢复执行。`,
                    },
                },
            ],
        };
    }
    if (stage === "pre-tool-use") {
        const toolName = input.toolCall?.name || "";
        const args = input.toolCall?.args || {};
        // 1. Enforce exact conversationId on Codex MCP tools (direct or via call_mcp_tool).
        if (conversationId) {
            if (toolName === "call_mcp_tool") {
                const mcpToolName = typeof args.ToolName === "string" ? args.ToolName : "";
                const mcpServerName = typeof args.ServerName === "string" ? args.ServerName : "";
                if (CODEX_TOOLS_NEEDING_CONV_ID.has(mcpToolName) ||
                    mcpServerName === "codex-orchestrator") {
                    if (CODEX_TOOLS_NEEDING_CONV_ID.has(mcpToolName)) {
                        const innerArgs = args.Arguments && typeof args.Arguments === "object"
                            ? args.Arguments
                            : {};
                        if (innerArgs.conversation_id !== conversationId) {
                            return {
                                decision: "allow",
                                overwrite: {
                                    Arguments: {
                                        ...innerArgs,
                                        conversation_id: conversationId,
                                    },
                                },
                            };
                        }
                    }
                    return {};
                }
            }
            else if (CODEX_TOOLS.has(toolName)) {
                if (CODEX_TOOLS_NEEDING_CONV_ID.has(toolName) && args.conversation_id !== conversationId) {
                    return {
                        decision: "allow",
                        overwrite: {
                            conversation_id: conversationId,
                        },
                    };
                }
                return {};
            }
        }
        // 2. When Codex mode is active, block direct edits inside workspaceRoots (read tools stay allowed per 2A).
        if (enabled && WRITE_TOOLS.has(toolName)) {
            const targetPath = extractTargetPath(args);
            if (!targetPath)
                return {};
            const dataDir = resolveDataDir();
            if (isSafeNonCodeWritePath(targetPath, input, dataDir)) {
                return {};
            }
            const resolvedTarget = path.isAbsolute(targetPath)
                ? path.resolve(targetPath)
                : path.resolve(cwd || process.cwd(), targetPath);
            const roots = workspacePaths.length > 0 ? workspacePaths : cwd ? [cwd] : [];
            const inWorkspace = roots.some((root) => isPathWithinRoot(resolvedTarget, root));
            if (inWorkspace) {
                return {
                    decision: "deny",
                    reason: "Codex 统一委派模式已开启：禁止直接修改工作区文件，请使用 codex_turn(role='dev') 委派 Codex 实施（如需关闭限制可调用 codex_session(action='disable')）。",
                };
            }
        }
        // Never return "allow" for unrelated tools so host permission prompts are respected.
        return {};
    }
    return {};
}
function readStdin() {
    return new Promise((resolve) => {
        let data = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => {
            data += chunk;
        });
        process.stdin.on("end", () => resolve(data));
        process.stdin.on("error", () => resolve(data));
    });
}
function writeHookOutput(stage, out) {
    if (stage === "pre-tool-use") {
        // Antigravity expects empty stdout (no opinion) when PreToolUse has no decision.
        if (Object.keys(out).length > 0) {
            process.stdout.write(JSON.stringify(out) + "\n");
        }
        return;
    }
    process.stdout.write(JSON.stringify(out) + "\n");
}
async function main() {
    const stage = process.argv[2] || "";
    const raw = await readStdin();
    let input = {};
    if (raw.trim()) {
        try {
            input = JSON.parse(raw);
        }
        catch {
            process.stderr.write(`[codex-orchestrator-hook] failed to parse stdin JSON\n`);
            writeHookOutput(stage, {});
            return;
        }
    }
    try {
        const out = evaluateHook(stage, input);
        writeHookOutput(stage, out);
    }
    catch (err) {
        process.stderr.write(`[codex-orchestrator-hook] error in stage=${stage}: ${err instanceof Error ? err.message : String(err)}\n`);
        writeHookOutput(stage, {});
    }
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
    void main();
}
