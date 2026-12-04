#!/usr/bin/env node
import { watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ensureEventDir, eventFilePath, readJobEvent, resolveEventDir } from "./job-events.js";
function isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error?.code === "EPERM";
    }
}
export function waitForJobEvent(options) {
    const { jobId, conversationId, afterSeq = 0, timeoutSec = 0 } = options;
    const eventDir = ensureEventDir(options.eventDir || resolveEventDir());
    const file = eventFilePath(jobId, eventDir);
    const targetName = path.basename(file);
    return new Promise((resolve) => {
        let settled = false;
        let lastOwnerPid;
        let watcher;
        let livenessTimer;
        let timeoutTimer;
        const cleanup = () => {
            if (watcher) {
                try {
                    watcher.close();
                }
                catch { /* ignore */ }
                watcher = undefined;
            }
            if (livenessTimer) {
                clearInterval(livenessTimer);
                livenessTimer = undefined;
            }
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = undefined;
            }
            process.off("SIGINT", onSigInt);
            process.off("SIGTERM", onSigTerm);
        };
        const finish = (exitCode, payload) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolve({ exitCode, payload });
        };
        const onSigInt = () => finish(130, { code: "INTERRUPTED", message: "wait-job interrupted by SIGINT", job_id: jobId });
        const onSigTerm = () => finish(143, { code: "INTERRUPTED", message: "wait-job terminated by SIGTERM", job_id: jobId });
        const check = () => {
            if (settled)
                return;
            const record = readJobEvent(file);
            if (!record || record.jobId !== jobId)
                return;
            if (conversationId && record.conversationId !== conversationId) {
                finish(1, {
                    code: "JOB_NOT_FOUND",
                    message: "Job does not belong to this conversation",
                    retryable: false,
                    requires_reconcile: false,
                    job_id: jobId,
                });
                return;
            }
            lastOwnerPid = record.ownerPid;
            if (record.state === "terminal") {
                finish(0, record.result);
                return;
            }
            if (record.state === "error") {
                const err = record.error ?? {
                    code: "DISPATCH_UNKNOWN",
                    message: "Job failed",
                    retryable: false,
                    requires_reconcile: true,
                    job_id: jobId,
                };
                finish(1, { ...err, error: err.message });
                return;
            }
            if (record.state === "awaiting_interaction" && record.seq > afterSeq) {
                finish(0, record.result);
            }
        };
        process.on("SIGINT", onSigInt);
        process.on("SIGTERM", onSigTerm);
        // Attach the kernel directory watcher before the initial read so rapid transitions cannot be missed.
        watcher = watch(eventDir, { persistent: true }, (_eventType, filename) => {
            if (!filename || filename === targetName || filename.startsWith(targetName))
                check();
        });
        watcher.on("error", (err) => {
            finish(1, {
                code: "STORAGE_UNAVAILABLE",
                message: "Event watcher failed: " + (err instanceof Error ? err.message : String(err)),
                retryable: true,
                requires_reconcile: true,
                job_id: jobId,
            });
        });
        check();
        if (settled)
            return;
        livenessTimer = setInterval(() => {
            if (settled || !lastOwnerPid || isAlive(lastOwnerPid))
                return;
            check();
            if (!settled) {
                finish(1, {
                    code: "DISPATCH_UNKNOWN",
                    message: "Owning MCP server exited before job settled",
                    retryable: false,
                    requires_reconcile: true,
                    job_id: jobId,
                });
            }
        }, 2000);
        if (timeoutSec > 0) {
            timeoutTimer = setTimeout(() => {
                finish(0, { job_id: jobId, status: "running", timedOut: true });
            }, Math.ceil(timeoutSec * 1000));
        }
    });
}
async function main() {
    const { values } = parseArgs({
        options: {
            job: { type: "string" },
            conversation: { type: "string" },
            "after-seq": { type: "string" },
            "event-dir": { type: "string" },
            timeout: { type: "string" },
        },
        allowPositionals: false,
    });
    const jobId = values.job?.trim();
    if (!jobId) {
        process.stderr.write("Usage: wait-job --job <jobId> [--conversation <id>] [--after-seq <n>] [--event-dir <dir>] [--timeout <sec>]\n");
        process.exitCode = 2;
        return;
    }
    const afterSeq = values["after-seq"] !== undefined ? Number(values["after-seq"]) : 0;
    const timeoutSec = values.timeout !== undefined ? Number(values.timeout) : 0;
    if (!Number.isFinite(afterSeq) || afterSeq < 0 || !Number.isFinite(timeoutSec) || timeoutSec < 0) {
        process.stderr.write("Invalid --after-seq or --timeout value\n");
        process.exitCode = 2;
        return;
    }
    const outcome = await waitForJobEvent({
        jobId,
        conversationId: values.conversation?.trim() || undefined,
        afterSeq: Math.floor(afterSeq),
        eventDir: values["event-dir"]?.trim() || undefined,
        timeoutSec,
    });
    process.stdout.write(JSON.stringify(outcome.payload, null, 2) + "\n");
    process.exitCode = outcome.exitCode;
}
const isDirect = (() => {
    try {
        return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
})();
if (isDirect) {
    void main().catch((error) => {
        process.stderr.write(String(error) + "\n");
        process.exitCode = 1;
    });
}
