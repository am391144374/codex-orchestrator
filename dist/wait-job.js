#!/usr/bin/env node
import net from "node:net";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { OrchestratorError } from "./app-server-transport.js";
import { isProcessAlive, isRecord, ownValue } from "./config.js";
import { compactTurnResult } from "./job-events.js";
import { JobStore, jobs, storageError, storedError } from "./job-store.js";
import { waitEndpoint, waitError } from "./wait-socket.js";
async function receive(job, signal, afterInteraction) {
    const { jobId, conversationId, owner: { instanceId } } = job;
    const socket = net.createConnection({ path: waitEndpoint(instanceId), signal });
    try {
        socket.setEncoding("utf8");
        socket.once("connect", () => socket.write(JSON.stringify({ jobId, conversationId, instanceId, afterInteraction }) + "\n"));
        let response = "";
        for await (const chunk of socket)
            response += chunk;
        const reply = JSON.parse(response);
        if (!isRecord(reply) || (reply.exitCode !== 0 && reply.exitCode !== 1) || !isRecord(reply.payload)) {
            throw new Error("Invalid wait response");
        }
        return { exitCode: reply.exitCode, payload: reply.payload };
    }
    finally {
        socket.destroy();
    }
}
export async function waitForJob(jobId, conversationId, signal, afterInteraction) {
    signal.throwIfAborted();
    const store = new JobStore();
    // Read once to locate the owner, then only on disconnect or an explicit timeout.
    // One reconnect covers transient disconnects without turning failures into a polling loop.
    let failure = "Job owner exited";
    for (let attempt = 0; attempt <= 2; attempt++) {
        const job = ownValue(jobs(store.read()), jobId);
        if (!job || job.conversationId !== conversationId) {
            return waitError(new OrchestratorError("JOB_NOT_FOUND", "Job not found", false, false, jobId));
        }
        if (job.failure || job.result) {
            store.syncDir();
            if (job.failure)
                return waitError(storedError(job.failure));
            return { exitCode: 0, payload: compactTurnResult(job.result) };
        }
        if (signal.aborted)
            return signal.reason;
        if (attempt === 2 || !isProcessAlive(job.owner.pid))
            break;
        try {
            return await receive(job, signal, afterInteraction);
        }
        catch (error) {
            if (signal.aborted && signal.reason.exitCode !== 0)
                return signal.reason;
            failure = error.code ?? "Connection closed without a valid response";
        }
    }
    return waitError(new OrchestratorError("DISPATCH_UNKNOWN", failure + ". Reconcile via codex_result or codex_session(wait).", false, true, jobId));
}
async function main() {
    const { values } = parseArgs({
        options: {
            job: { type: "string" },
            conversation: { type: "string" },
            "data-dir": { type: "string" },
            timeout: { type: "string" },
        },
        allowPositionals: false,
    });
    const jobId = values.job?.trim();
    const conversationId = values.conversation?.trim();
    const timeoutSec = Number(values.timeout ?? 0);
    if (!jobId || !conversationId || !Number.isFinite(timeoutSec) || timeoutSec < 0 || timeoutSec * 1000 > 2147483647) {
        process.stderr.write("Usage: wait-job --job <jobId> --conversation <id> [--data-dir <dir>] [--timeout <sec>]\n");
        process.exitCode = 2;
        return;
    }
    if (values["data-dir"])
        process.env.CODEX_ORCHESTRATOR_DATA_DIR = values["data-dir"];
    const controller = new AbortController();
    const interrupt = (exitCode, signal) => controller.abort({
        exitCode, payload: { code: "INTERRUPTED", message: "wait-job interrupted by " + signal, job_id: jobId },
    });
    process.once("SIGINT", () => interrupt(130, "SIGINT"));
    process.once("SIGTERM", () => interrupt(143, "SIGTERM"));
    if (timeoutSec > 0) {
        setTimeout(() => controller.abort({
            exitCode: 0, payload: { job_id: jobId, status: "running", timedOut: true },
        }), Math.ceil(timeoutSec * 1000)).unref();
    }
    const outcome = await waitForJob(jobId, conversationId, controller.signal)
        .catch((error) => waitError(storageError(error, jobId)));
    process.stdout.write(JSON.stringify(outcome.payload, null, 2) + "\n");
    process.exitCode = outcome.exitCode;
}
function isDirectRun() {
    try {
        return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
}
if (isDirectRun()) {
    void main().catch((error) => {
        process.stderr.write(String(error) + "\n");
        process.exitCode = 1;
    });
}
