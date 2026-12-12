import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
// Version of the CLI used to generate src/protocol. The running server can differ.
export const CODEX_PROTOCOL_VERSION = "0.177.3";
export function codexRuntimeInfo(command, userAgent) {
    // Only the first product token is the App Server. The suffix contains the client version.
    const version = userAgent?.match(/^codex-orchestrator\/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)(?:\s|$)/)?.[1] ?? null;
    return { command, version, protocolVersion: CODEX_PROTOCOL_VERSION,
        compatibility: !version ? "unknown" : version === CODEX_PROTOCOL_VERSION ? "match" : "different" };
}
export const OPT_OUT_NOTIFICATION_METHODS = [
    "item/agentMessage/delta",
    "item/plan/delta",
    "item/reasoning/textDelta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/commandExecution/outputDelta",
    "item/fileChange/outputDelta",
    "rawResponseItem/completed",
    "rawResponse/completed",
];
export class OrchestratorError extends Error {
    code;
    retryable;
    requires_reconcile;
    job_id;
    rpcCode;
    rpcData;
    definitelyUnsent;
    constructor(code, message, retryable = false, requires_reconcile = false, job_id, rpcCode, rpcData, definitelyUnsent = false) {
        super(message);
        this.code = code;
        this.retryable = retryable;
        this.requires_reconcile = requires_reconcile;
        this.job_id = job_id;
        this.rpcCode = rpcCode;
        this.rpcData = rpcData;
        this.definitelyUnsent = definitelyUnsent;
    }
    beforeWrite() {
        return new OrchestratorError(this.code, this.message, this.retryable, false, this.job_id, this.rpcCode, this.rpcData, true);
    }
    describe() {
        const { code, message, retryable, requires_reconcile, job_id } = this;
        return { code, message, retryable, requires_reconcile, job_id };
    }
}
export function validProtocolId(value) {
    return typeof value === "string" && value.length > 0 && value === value.trim();
}
export function validRpcId(value) {
    return validProtocolId(value) || Number.isSafeInteger(value);
}
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_QUEUE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING = 256;
function methodTimeout(method) {
    const override = Number(process.env.CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS);
    if (Number.isFinite(override) && override > 0)
        return override;
    return method === "turn/start" || method === "review/start" ? 15_000 : 10_000;
}
function serverMessage(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
    if (Object.hasOwn(value, "jsonrpc") && value.jsonrpc !== "2.0")
        return false;
    const msg = value;
    const validId = validRpcId(msg.id);
    if (msg.id !== undefined && !validId)
        return false;
    const hasResult = Object.hasOwn(msg, "result");
    const hasError = Object.hasOwn(msg, "error");
    if (msg.method !== undefined)
        return typeof msg.method === "string" && !!msg.method && !hasResult && !hasError;
    return validId && hasResult !== hasError && (!hasError || (!!msg.error && !Array.isArray(msg.error) &&
        typeof msg.error.message === "string" && Number.isInteger(msg.error.code)));
}
export class AppServerTransport {
    generation;
    onMessage;
    onLoss;
    child;
    pending = new Map();
    outstanding = new Set();
    queue = [];
    queuedBytes = 0;
    blocked = false;
    acquiringWrite = false;
    chunks = [];
    lineBytes = 0;
    nextId = 1;
    starting = true;
    closed = false;
    drainError;
    drainTimer;
    stopped;
    serverInfo;
    executable;
    runtimeInfo() {
        return codexRuntimeInfo(this.executable, this.serverInfo?.userAgent);
    }
    constructor(generation, config, onMessage, onLoss) {
        this.generation = generation;
        this.onMessage = onMessage;
        this.onLoss = onLoss;
        let command = process.env.CODEX_APP_SERVER_CMD || config.codexBin;
        let args = ["app-server", "--listen", "stdio://"];
        try {
            const override = JSON.parse(process.env.CODEX_APP_SERVER_ARGS || "null");
            if (Array.isArray(override))
                args = override.map(String);
        }
        catch {
            // Keep the default invocation for an invalid override.
        }
        let entry;
        // npm on Windows installs a .cmd shim. Run its official Node entry point without a shell.
        if (process.platform === "win32" && /^(codex|codex\.exe|codex\.cmd)$/i.test(command)) {
            for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
                if (!path.isAbsolute(directory))
                    continue;
                const exe = path.join(directory, "codex.exe");
                if (existsSync(exe)) {
                    command = exe;
                    break;
                }
                const cli = path.join(directory, "node_modules", "@openai", "codex", "bin", "codex.js");
                if (existsSync(cli) && existsSync(path.join(directory, "codex.cmd"))) {
                    command = process.execPath;
                    entry = cli;
                    args.unshift(cli);
                    break;
                }
            }
        }
        this.executable = entry ?? (path.isAbsolute(command) ? command : (process.env.PATH ?? "").split(path.delimiter)
            .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, command)).find(file => existsSync(file)) ?? command);
        this.child = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        this.child.on("error", (error) => this.lost(error.message));
        this.child.once("exit", (code, signal) => this.drainOutput("App Server exited (" + (signal ?? code) + ")"));
        this.child.once("close", () => this.lost("App Server closed"));
        this.child.stdin.on("error", (error) => this.drainOutput(error.message));
        this.child.stdout.on("error", (error) => this.lost(error.message));
        this.child.stdout.on("data", (chunk) => this.receive(chunk));
        this.child.stdout.once("end", () => this.lost("App Server stdout reached EOF"));
        this.child.stdout.once("close", () => this.lost("App Server stdout closed"));
        this.child.stderr.on("error", (error) => this.lost(error.message));
        this.child.stderr.on("data", (chunk) => {
            if (!this.closed)
                process.stderr.write("[codex-app-server] " + chunk.toString());
        });
        this.child.stdin.on("drain", () => {
            this.blocked = false;
            this.flush();
        });
    }
    async initialize(deadline) {
        const params = {
            clientInfo: { name: "codex-orchestrator", title: "Codex Orchestrator", version: "0.1.1" },
            capabilities: {
                experimentalApi: true,
                requestAttestation: false,
                optOutNotificationMethods: [...OPT_OUT_NOTIFICATION_METHODS],
            },
        };
        this.serverInfo = await this.request("initialize", params, { deadline });
        const initialized = { method: "initialized" };
        await this.send(initialized, deadline);
        this.starting = false;
    }
    request(method, params, options = {}) {
        const id = this.nextId++;
        const deadline = Math.min(options.deadline ?? Infinity, performance.now() + methodTimeout(method));
        return this.enqueue({ id, method, params }, deadline, id, options.mutation ?? false, options.jobId, options.beforeWrite, options.aroundWrite);
    }
    send(message, deadline = performance.now() + methodTimeout(message.method), canWrite) {
        const beforeWrite = canWrite && (() => {
            if (!canWrite())
                throw new OrchestratorError("STALE_INTERACTION", "Server request changed before the reply could be written");
        });
        return this.enqueue(message, deadline, undefined, message.id !== undefined, undefined, beforeWrite);
    }
    enqueue(message, deadline, id, mutation = false, jobId, beforeWrite, aroundWrite) {
        if (this.closed || this.drainError)
            return Promise.reject(this.transportError("App Server is closed for writes").beforeWrite());
        if (deadline <= performance.now()) {
            return Promise.reject(new OrchestratorError("RPC_TIMEOUT", "RPC deadline expired before write", true).beforeWrite());
        }
        const data = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
        const bytes = Buffer.byteLength(data);
        if (bytes > MAX_QUEUE_BYTES) {
            return Promise.reject(new OrchestratorError("PROTOCOL_ERROR", "App Server frame exceeds the write limit").beforeWrite());
        }
        if (this.queuedBytes + bytes > MAX_QUEUE_BYTES || this.outstanding.size >= MAX_PENDING) {
            return Promise.reject(new OrchestratorError("BACKPRESSURE", "App Server write queue is full", true).beforeWrite());
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => this.expire(frame), Math.ceil(deadline - performance.now()));
            const frame = { data, bytes, deadline, sent: false, timer, id, mutation, jobId, beforeWrite, aroundWrite, resolve, reject };
            if (id !== undefined)
                this.pending.set(id, frame);
            this.outstanding.add(frame);
            this.queue.push(frame);
            this.queuedBytes += bytes;
            this.flush();
        });
    }
    expire(frame) {
        if (!this.outstanding.has(frame))
            return;
        this.finish(frame);
        frame.reject(this.forFrame(frame, new OrchestratorError("RPC_TIMEOUT", "App Server RPC deadline exceeded", true)));
    }
    flush() {
        while (!this.closed && !this.drainError && !this.blocked && !this.acquiringWrite && this.queue.length) {
            const frame = this.queue[0];
            if (frame.deadline <= performance.now())
                this.expire(frame);
            else if (frame.aroundWrite)
                void this.writeWithLock(frame, frame.aroundWrite);
            else
                this.writeFrame(frame);
        }
    }
    async writeWithLock(frame, aroundWrite) {
        this.acquiringWrite = true;
        try {
            await aroundWrite(() => this.writeFrame(frame));
        }
        catch (error) {
            if (!frame.sent)
                this.rejectWrite(frame, error);
        }
        finally {
            this.acquiringWrite = false;
            this.flush();
        }
    }
    writeFrame(frame) {
        // This callback can run after a deadline or connection loss while awaiting the snapshot lock.
        if (!this.outstanding.has(frame) || frame.sent || this.closed || this.drainError)
            return;
        if (frame.deadline <= performance.now()) {
            this.expire(frame);
            return;
        }
        this.removeQueued(frame);
        try {
            frame.beforeWrite?.();
        }
        catch (error) {
            this.rejectWrite(frame, error);
            return;
        }
        try {
            this.blocked = !this.child.stdin.write(frame.data, (error) => {
                if (this.closed)
                    return;
                if (error)
                    this.drainOutput(error.message);
                else if (frame.id === undefined && this.outstanding.has(frame)) {
                    this.finish(frame);
                    frame.resolve();
                }
            });
            frame.sent = true;
        }
        catch (error) {
            this.rejectWrite(frame, this.transportError(String(error)));
            this.drainOutput(String(error));
        }
    }
    rejectWrite(frame, error) {
        if (!this.outstanding.has(frame))
            return;
        this.finish(frame);
        frame.reject(this.forFrame(frame, error instanceof OrchestratorError ? error :
            new OrchestratorError("PROTOCOL_ERROR", "A pre-write guard rejected the frame")));
    }
    removeQueued(frame) {
        const index = this.queue.indexOf(frame);
        if (index === -1)
            return;
        this.queue.splice(index, 1);
        this.queuedBytes -= frame.bytes;
    }
    finish(frame) {
        this.removeQueued(frame);
        clearTimeout(frame.timer);
        this.outstanding.delete(frame);
        if (frame.id !== undefined)
            this.pending.delete(frame.id);
    }
    receive(chunk) {
        let offset = 0;
        while (!this.closed && offset < chunk.length) {
            const end = chunk.indexOf(10, offset);
            const piece = chunk.subarray(offset, end === -1 ? chunk.length : end);
            this.lineBytes += piece.length;
            if (this.lineBytes > MAX_LINE_BYTES) {
                this.close(new OrchestratorError("PROTOCOL_ERROR", "App Server JSON line exceeded the size limit"));
                return;
            }
            if (piece.length)
                this.chunks.push(piece);
            if (end === -1)
                return;
            const line = Buffer.concat(this.chunks, this.lineBytes).toString("utf8");
            this.chunks = [];
            this.lineBytes = 0;
            offset = end + 1;
            if (!line.trim())
                continue;
            try {
                const value = JSON.parse(line);
                if (!serverMessage(value))
                    throw new Error("invalid JSON-RPC frame");
                if (value.method !== undefined)
                    this.onMessage(value);
                else if (typeof value.id === "number") {
                    const frame = this.pending.get(value.id);
                    if (!frame?.sent)
                        continue; // Late replies and replies to unsent requests cannot settle a frame.
                    this.finish(frame);
                    if (value.error) {
                        const { code, message, data } = value.error;
                        frame.reject(new OrchestratorError("PROTOCOL_ERROR", message, false, false, frame.jobId, code, data));
                    }
                    else
                        frame.resolve(value.result);
                }
            }
            catch (error) {
                this.close(new OrchestratorError("PROTOCOL_ERROR", "Malformed App Server frame: " + String(error)));
            }
        }
    }
    forFrame(frame, error) {
        if (!frame.sent)
            return error.beforeWrite();
        return frame.mutation
            ? new OrchestratorError(error.code === "PROTOCOL_ERROR" ? error.code : "DISPATCH_UNKNOWN", error.message, false, true, frame.jobId)
            : error;
    }
    transportError(message) {
        return new OrchestratorError(this.starting ? "APP_SERVER_START_FAILED" : "TRANSPORT_LOST", message, true);
    }
    drainOutput(message) {
        if (this.closed || this.drainError)
            return;
        const error = this.transportError(message);
        this.drainError = error;
        for (const frame of [...this.queue]) {
            this.finish(frame);
            frame.reject(this.forFrame(frame, error));
        }
        this.queue = [];
        this.queuedBytes = 0;
        // A terminal event or RPC reply can still be buffered in the stdout pipe.
        this.drainTimer = setTimeout(() => this.close(error), 100);
    }
    lost(message) {
        this.close(this.drainError ?? this.transportError(message));
    }
    close(error = new OrchestratorError("TRANSPORT_LOST", "App Server connection closed", true)) {
        if (this.closed)
            return this.stopped ?? Promise.resolve();
        this.closed = true;
        clearTimeout(this.drainTimer);
        this.child.stdout.removeAllListeners("data");
        this.child.stderr.removeAllListeners("data");
        this.child.stdin.removeAllListeners("drain");
        for (const frame of this.outstanding) {
            this.finish(frame);
            frame.reject(this.forFrame(frame, error));
        }
        this.queue = [];
        this.queuedBytes = 0;
        this.chunks = [];
        this.lineBytes = 0;
        this.child.stdin.destroy();
        this.child.stdout.destroy();
        this.child.stderr.destroy();
        this.stopped = this.stopChild();
        this.onLoss(error);
        return this.stopped;
    }
    stopChild() {
        if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode !== null)
            return Promise.resolve();
        return new Promise((resolve) => {
            const finish = () => {
                clearTimeout(kill);
                clearTimeout(timeout);
                this.child.off("exit", finish);
                this.child.off("close", finish);
                resolve();
            };
            const kill = setTimeout(() => this.child.kill("SIGKILL"), 500);
            const timeout = setTimeout(finish, 1000);
            this.child.once("exit", finish);
            this.child.once("close", finish);
            this.child.kill();
        });
    }
}
