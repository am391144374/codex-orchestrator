import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync, } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDataDir } from "./config.js";
export const COMPACT_MESSAGE_CHARS = 3_000;
export const COMPACT_MAX_FILES = 20;
export const COMPACT_MAX_COMMANDS = 5;
export const COMPACT_COMMAND_CHARS = 240;
export function resolveOutputDir() {
    const override = process.env.CODEX_ORCHESTRATOR_EVENT_DIR?.trim();
    if (override)
        return override;
    if (process.platform === "win32")
        return path.join(os.tmpdir(), "codex-orchestrator-events");
    const uid = typeof process.getuid === "function" ? process.getuid() : "user";
    return `/tmp/codex-orchestrator-events-${uid}`;
}
function assertSafeOutputDir(dir) {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error("Unsafe output directory: " + dir);
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
        throw new Error("Output directory is not owned by the current user: " + dir);
    }
}
export function ensureOutputDir(dir = resolveOutputDir()) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertSafeOutputDir(dir);
    return dir;
}
export function pruneOldOutputs(maxAgeMs = 24 * 60 * 60 * 1000, dir = resolveOutputDir()) {
    try {
        assertSafeOutputDir(dir);
        const cutoff = Date.now() - maxAgeMs;
        for (const name of readdirSync(dir)) {
            if (!name.endsWith(".output.md") && !name.includes(".output.md.tmp."))
                continue;
            const target = path.join(dir, name);
            try {
                const stat = lstatSync(target);
                if (!stat.isSymbolicLink() && stat.isFile() && stat.mtimeMs < cutoff)
                    unlinkSync(target);
            }
            catch { /* ignore per-entry failure */ }
        }
    }
    catch {
        // Best-effort cleanup; ignore missing or inaccessible output dirs.
    }
}
export function outputFilePath(jobId, dir = resolveOutputDir()) {
    if (!/^[\w.-]+$/.test(jobId)) {
        throw new Error("Invalid jobId for output file: " + jobId);
    }
    return path.join(dir, `${jobId}.output.md`);
}
export function writeFullOutputFile(jobId, content, dir = resolveOutputDir()) {
    ensureOutputDir(dir);
    const file = outputFilePath(jobId, dir);
    const tmp = `${file}.tmp.${randomUUID()}`;
    let created = false;
    let renamed = false;
    try {
        const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        created = true;
        try {
            writeFileSync(fd, content, "utf8");
        }
        finally {
            closeSync(fd);
        }
        renameSync(tmp, file);
        renamed = true;
        return file;
    }
    finally {
        if (created && !renamed) {
            try {
                unlinkSync(tmp);
            }
            catch { /* ignore cleanup error */ }
        }
    }
}
export function compactTurnResult(result, options = {}) {
    const longFinal = result.finalMessage.length > COMPACT_MESSAGE_CHARS;
    const longReview = typeof result.reviewText === "string" && result.reviewText.length > COMPACT_MESSAGE_CHARS;
    const manyFiles = result.fileChanges.length > COMPACT_MAX_FILES;
    const manyCommands = result.commandsRun.length > COMPACT_MAX_COMMANDS;
    const longCommand = result.commandsRun.some((cmd) => cmd.command.length > COMPACT_COMMAND_CHARS);
    if (!longFinal && !longReview && !manyFiles && !manyCommands && !longCommand) {
        return result;
    }
    let fullOutputPath = result.fullOutputPath;
    if ((longFinal || longReview) && options.writeOutputFile !== false) {
        const fullText = longReview && result.reviewText ? result.reviewText : result.finalMessage;
        try {
            fullOutputPath = writeFullOutputFile(result.job_id, fullText, options.dir);
        }
        catch {
            // Best-effort reference file write; compaction still succeeds.
        }
    }
    const truncateText = (text) => text.slice(0, COMPACT_MESSAGE_CHARS) +
        `\n...[truncated: ${text.length} chars total; read fullOutputPath or call codex_result(full=true)]`;
    let selectedCommands = result.commandsRun;
    if (manyCommands) {
        const keepIndices = new Set();
        for (let i = 0; i < result.commandsRun.length && keepIndices.size < COMPACT_MAX_COMMANDS; i++) {
            const cmd = result.commandsRun[i];
            if ((cmd.exitCode !== null && cmd.exitCode !== 0) || cmd.status !== "completed")
                keepIndices.add(i);
        }
        for (let i = result.commandsRun.length - 1; i >= 0 && keepIndices.size < COMPACT_MAX_COMMANDS; i--) {
            keepIndices.add(i);
        }
        selectedCommands = result.commandsRun.filter((_, idx) => keepIndices.has(idx));
    }
    const compactedCommands = selectedCommands.map((cmd) => cmd.command.length > COMPACT_COMMAND_CHARS
        ? { ...cmd, command: cmd.command.slice(0, COMPACT_COMMAND_CHARS) + "..." }
        : cmd);
    return {
        ...result,
        finalMessage: longFinal ? truncateText(result.finalMessage) : result.finalMessage,
        ...(result.reviewText !== undefined && {
            reviewText: longReview ? truncateText(result.reviewText) : result.reviewText,
        }),
        fileChanges: manyFiles ? result.fileChanges.slice(-COMPACT_MAX_FILES) : result.fileChanges,
        commandsRun: compactedCommands,
        outputTruncated: true,
        ...(fullOutputPath ? { fullOutputPath } : {}),
    };
}
export function shellQuoteArg(arg) {
    if (/^[A-Za-z0-9_./:-]+$/.test(arg))
        return arg;
    if (process.platform === "win32") {
        return `"${arg.replace(/"/g, '\\"')}"`;
    }
    return `'${arg.replace(/'/g, "'\\''")}'`;
}
export function buildWaitCommand(input) {
    return [
        "node", shellQuoteArg(input.scriptPath),
        "--job", shellQuoteArg(input.jobId),
        "--conversation", shellQuoteArg(input.conversationId),
        "--data-dir", shellQuoteArg(path.resolve(resolveDataDir())),
    ].join(" ");
}
