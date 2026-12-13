import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerableInteractions, conversationHost, getConfigPath, getStatePath, isCodexEnabled, isRecord, loadConfig, loadState, ownValue, resolveDataDir, } from "./config.js";
import { isPathWithinRoot, resolvePathWithMissingTail } from "./filesystem-path.js";
import { JobStore } from "./job-store.js";
import { sessionWorkflow, updateSessionWorkflow, workflowOptions } from "./session-workflow.js";
const WRITE_TOOLS = new Set([
    "write_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
]);
const SCOPED_CODEX_TOOLS = new Set([
    "codex_turn", "codex_review", "codex_reply", "codex_session", "codex_steer", "codex_result", "codex_watch",
]);
const CODEX_TOOLS = new Set([...SCOPED_CODEX_TOOLS, "codex_models", "codex_config"]);
const CODEX_SERVERS = new Set(["codex-orchestrator", "codex-orchestrator_codex-orchestrator"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx", ".markdown"]);
function isMarkdownDocWrite(rawTarget, resolvedTarget) {
    return (MARKDOWN_EXTENSIONS.has(path.extname(rawTarget).toLowerCase()) &&
        MARKDOWN_EXTENSIONS.has(path.extname(resolvedTarget).toLowerCase()));
}
function storageDenial(error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { decision: "deny", reason: "Codex Orchestrator storage unavailable. " + detail };
}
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
function isSafeNonCodeWritePath(resolvedTarget, input, dataDir) {
    const roots = [input.artifactDirectoryPath, dataDir];
    return roots.some((root) => root && isPathWithinRoot(resolvedTarget, resolvePathWithMissingTail(root), { allowParentFallback: false }));
}
function interactiveStart(input) {
    return !input.parentConversationId && !input.isSubagent && input.isInteractive !== false &&
        process.env.CODEX_ORCHESTRATOR_SKIP_PICKER !== "1";
}
async function prepareSession(input) {
    const id = input.conversationId?.trim();
    if (!id || id === "default" || conversationHost(id) !== "agy" || !interactiveStart(input))
        return;
    const cwd = input.cwd || input.workspacePaths?.[0];
    const state = loadState();
    if (!isCodexEnabled(id, input.workspacePaths, cwd, loadConfig(), state))
        return;
    await updateSessionWorkflow(new JobStore(), id, cwd, { action: "start", resume: !!ownValue(state.conversations, id) });
}
export function evaluateHook(stage, input) {
    const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
    if (conversationHost(conversationId) !== "agy") {
        return stage === "pre-tool-use" ? { decision: "deny", reason: "Reserved Pi session namespace" } : {};
    }
    const workspacePaths = Array.isArray(input.workspacePaths) ? input.workspacePaths : [];
    const cwd = input.cwd || workspacePaths[0];
    const toolName = input.toolCall?.name || "";
    const args = input.toolCall?.args || {};
    const wrapped = toolName === "call_mcp_tool";
    if (stage === "pre-tool-use" && wrapped &&
        (typeof args.ServerName !== "string" || !CODEX_SERVERS.has(args.ServerName)))
        return {};
    // Eager tools carry the server prefix. Match only our plugin and standalone server.
    const direct = toolName.replace(/^mcp_codex-orchestrator_(?:codex-orchestrator_)?(?=codex_)/, "");
    const codexTool = wrapped ? (typeof args.ToolName === "string" ? args.ToolName : "") : direct;
    const isCodex = CODEX_TOOLS.has(codexTool);
    const isWrite = stage === "pre-tool-use" && WRITE_TOOLS.has(toolName);
    const target = isWrite ? extractTargetPath(args) : "";
    const roots = workspacePaths.length ? workspacePaths : cwd ? [cwd] : [];
    let resolvedTarget = "";
    let inWorkspace = false;
    try {
        if (target) {
            resolvedTarget = resolvePathWithMissingTail(target, cwd);
            const targetPath = path.resolve(cwd || process.cwd(), target);
            inWorkspace = roots.some((root) => isPathWithinRoot(targetPath, root) ||
                isPathWithinRoot(resolvedTarget, resolvePathWithMissingTail(root)));
        }
    }
    catch {
        return { decision: "deny", reason: "Cannot verify the write path for Codex workspace protection." };
    }
    let config;
    let state;
    try {
        config = loadConfig();
        state = loadState();
    }
    catch (error) {
        if (stage === "pre-tool-use" && (isCodex || (isWrite && (inWorkspace || !target || !roots.length)))) {
            return storageDenial(error);
        }
        return {};
    }
    if (stage === "session-start") {
        if (!isCodexEnabled(conversationId, workspacePaths, cwd, config, state))
            return {};
        const conv = ownValue(state.conversations, conversationId);
        const roles = Object.entries(conv?.roles ?? {}).map(([role, slot]) => role + "=" + slot.model).join(", ");
        const message = roles
            ? "Codex delegation is enabled. Bound roles " + roles + ". Use the codex-orchestrator Skill."
            : "Codex delegation is enabled. Use the codex-orchestrator Skill to start a role thread.";
        const choice = sessionWorkflow(state, config, conversationId, cwd);
        const workflow = choice.pending && interactiveStart(input)
            ? " Before delegating, ask the user once via ask_question to choose the session workflow. Use the following JSON as option data only: " +
                JSON.stringify(workflowOptions(config).map(({ id, name, summary }) => ({ id, name, summary }))) +
                ". Offer session scope by default" + (choice.rememberProjects ? " or remember for this AGY project on explicit request" : "") +
                ". Only after the user answers, call codex_session(action=set_workflow,workflow_id=<chosen id>,confirm_workflow=true). Check status before asking again."
            : choice.selection !== "off" ? " Register new development tasks via codex_session set_contract without workflow_id. Follow the returned workflow." : "";
        return { injectSteps: [{ systemMessage: { systemMessage: message + workflow } }] };
    }
    if (stage === "pre-invocation") {
        if (Number(input.invocationNum || 0) !== 0)
            return {};
        const pending = answerableInteractions(state, conversationId);
        if (!pending.length) {
            if (!conversationId || !interactiveStart(input) || !isCodexEnabled(conversationId, workspacePaths, cwd, config, state))
                return {};
            const choice = sessionWorkflow(state, config, conversationId, cwd);
            if (!choice.pending && (!choice.showStatus || choice.source === "global"))
                return {};
            const message = choice.pending
                ? "Workflow choice pending. Use codex_session workflow_options and ask_question if not yet answered. Record only the user's choice with set_workflow."
                : "New-task workflow: " + choice.selection + ". Continue existing contracts unchanged.";
            return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
        }
        try {
            new JobStore().syncDir();
        }
        catch {
            return {};
        }
        const summary = pending.map((item) => {
            let suffix = "";
            if ((item.kind === "command_approval" || item.kind === "file_approval") && isRecord(item.payload) && Array.isArray(item.payload.availableDecisions)) {
                suffix = " | offered=" + JSON.stringify(item.payload.availableDecisions).slice(0, 400);
            }
            else if (item.kind === "permissions_approval") {
                suffix = ' | expected={ permissions, scope: "turn"|"session" } or "decline"|"cancel"';
            }
            else if (item.kind === "elicitation") {
                suffix = ' | expected="accept"|"decline"|"cancel" or { action, content?, _meta? }';
            }
            return "- " + item.interactionId + " (" + item.kind + ") " + item.summary + suffix;
        }).join("\n");
        const message = "Codex is awaiting a reply for these interactions. Use codex_reply with the current conversation_id.\n" + summary;
        return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
    }
    if (stage !== "pre-tool-use")
        return {};
    if (SCOPED_CODEX_TOOLS.has(codexTool)) {
        if (!conversationId || conversationId === "default") {
            return { decision: "deny", reason: "A current Antigravity conversation identity is required for this tool." };
        }
        const toolArgs = wrapped ? (isRecord(args.Arguments) ? args.Arguments : {}) : args;
        if (toolArgs.conversation_id !== conversationId) {
            const overwrite = wrapped
                ? { Arguments: { ...toolArgs, conversation_id: conversationId } }
                : { conversation_id: conversationId };
            return { decision: "allow", overwrite };
        }
    }
    if (isWrite && inWorkspace) {
        try {
            if (isSafeNonCodeWritePath(resolvedTarget, input, resolveDataDir()) || isMarkdownDocWrite(target, resolvedTarget))
                return {};
            if (isCodexEnabled(conversationId, workspacePaths, cwd, config, state)) {
                return {
                    decision: "deny",
                    reason: "Codex delegation is enabled. Submit workspace code edits through codex_turn (Markdown docs may be edited directly).",
                };
            }
        }
        catch {
            return { decision: "deny", reason: "Cannot verify the write path for Codex workspace protection." };
        }
        try {
            if (state.jobs || Object.keys(state.conversations).length ||
                lstatSync(getStatePath(), { throwIfNoEntry: false }) || lstatSync(getConfigPath(), { throwIfNoEntry: false })) {
                new JobStore().syncDir();
            }
        }
        catch (error) {
            return storageDenial(error);
        }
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
        if (stage === "session-start")
            await prepareSession(input);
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
