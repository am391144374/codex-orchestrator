import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, } from "node:fs";
import os from "node:os";
import path from "node:path";
export function resolveEventDir() {
    const override = process.env.CODEX_ORCHESTRATOR_EVENT_DIR?.trim();
    if (override)
        return override;
    if (process.platform === "win32")
        return path.join(os.tmpdir(), "codex-orchestrator-events");
    const uid = typeof process.getuid === "function" ? process.getuid() : "user";
    return `/tmp/codex-orchestrator-events-${uid}`;
}
function assertSafeEventDir(dir) {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error("Unsafe event directory: " + dir);
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
        throw new Error("Event directory is not owned by the current user: " + dir);
    }
}
export function ensureEventDir(dir = resolveEventDir()) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertSafeEventDir(dir);
    return dir;
}
export function eventFilePath(jobId, dir = resolveEventDir()) {
    if (!/^[\w.-]+$/.test(jobId)) {
        throw new Error("Invalid jobId for event file: " + jobId);
    }
    return path.join(dir, `${jobId}.json`);
}
export function publishJobEvent(record, dir = resolveEventDir()) {
    ensureEventDir(dir);
    const file = eventFilePath(record.jobId, dir);
    const tmp = `${file}.tmp.${randomUUID()}`;
    let created = false;
    let renamed = false;
    try {
        const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        created = true;
        try {
            writeFileSync(fd, JSON.stringify(record) + "\n", "utf8");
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
export function readJobEvent(filePath) {
    let raw;
    try {
        raw = readFileSync(filePath, "utf8");
    }
    catch (error) {
        if (error?.code === "ENOENT")
            return undefined;
        return undefined;
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return undefined;
        const record = parsed;
        if (record.version !== 1 || typeof record.jobId !== "string" || typeof record.seq !== "number")
            return undefined;
        return record;
    }
    catch {
        return undefined;
    }
}
export function pruneOldJobEvents(maxAgeMs = 24 * 60 * 60 * 1000, dir = resolveEventDir()) {
    try {
        assertSafeEventDir(dir);
        const cutoff = Date.now() - maxAgeMs;
        for (const name of readdirSync(dir)) {
            if (!name.endsWith(".json") && !name.includes(".tmp."))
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
        // Best-effort cleanup; ignore missing or inaccessible event dirs.
    }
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
    const parts = [
        "node",
        shellQuoteArg(input.scriptPath),
        "--job", shellQuoteArg(input.jobId),
        "--conversation", shellQuoteArg(input.conversationId),
        "--after-seq", String(Math.max(0, Math.floor(input.afterSeq))),
    ];
    const defaultDir = (() => {
        const prev = process.env.CODEX_ORCHESTRATOR_EVENT_DIR;
        delete process.env.CODEX_ORCHESTRATOR_EVENT_DIR;
        try {
            return resolveEventDir();
        }
        finally {
            if (prev !== undefined)
                process.env.CODEX_ORCHESTRATOR_EVENT_DIR = prev;
        }
    })();
    if (process.env.CODEX_ORCHESTRATOR_EVENT_DIR?.trim() || (input.eventDir && input.eventDir !== defaultDir)) {
        parts.push("--event-dir", shellQuoteArg(input.eventDir ?? resolveEventDir()));
    }
    return parts.join(" ");
}
