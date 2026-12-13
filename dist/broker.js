#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, linkSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "./app-server-client.js";
import { OrchestratorError } from "./app-server-transport.js";
import { isRecord, resolveDataDir } from "./config.js";
import { pruneOldOutputs } from "./job-events.js";
import { handleToolCall } from "./mcp-server.js";
import { createMonitor } from "./monitor.js";
import { waitEndpoint } from "./wait-socket.js";
export function windowsBrokerPipe(data) {
    const normalized = path.win32.normalize(data).toLowerCase();
    const tag = createHash("sha256").update(normalized).digest("hex").slice(0, 32);
    return "\\\\.\\pipe\\codex-orchestrator-broker-" + tag;
}
export function resolveBrokerSocketPath() {
    const explicit = process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET?.trim();
    if (explicit)
        return explicit;
    const data = resolveDataDir(true);
    const canonical = realpathSync.native(data);
    if (process.platform === "win32")
        return windowsBrokerPipe(canonical);
    // Use the same endpoint for aliases, including /var and /private/var on macOS.
    const socket = path.join(canonical, "broker.sock");
    // Leave room for the longer temporary listener path on macOS (sun_path is 104 bytes).
    if (Buffer.byteLength(socket) > 98)
        return waitEndpoint("broker:" + canonical);
    return socket;
}
export function attachBrokerStream(stream, client, onShutdown, openMonitor) {
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    const send = (payload) => {
        if (!stream.destroyed && stream.writable) {
            stream.write(JSON.stringify(payload) + "\n");
        }
    };
    rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let msg;
        try {
            const parsed = JSON.parse(trimmed);
            if (!isRecord(parsed))
                throw new Error("Invalid broker frame");
            msg = parsed;
        }
        catch {
            return;
        }
        const id = msg.id;
        const method = typeof msg.method === "string" ? msg.method : "";
        const params = isRecord(msg.params) ? msg.params : {};
        if (method === "ping") {
            send({ jsonrpc: "2.0", id, result: { ok: true, pid: process.pid, hosts: ["agy", "pi"], sessionWorkflows: true, dataDir: resolveDataDir() } });
            return;
        }
        if (method === "monitor/open" && openMonitor) {
            void openMonitor().then((url) => send({ jsonrpc: "2.0", id, result: { url } }), () => send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Monitor unavailable" } }));
            return;
        }
        if (method === "broker/shutdown") {
            send({ jsonrpc: "2.0", id, result: { shuttingDown: true } });
            onShutdown?.();
            return;
        }
        if (method === "tools/call") {
            if (params.host !== undefined && params.host !== "pi" && params.host !== "agy") {
                send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown host" } });
                return;
            }
            const toolName = String(params.name || "");
            const toolArgs = isRecord(params.arguments) ? params.arguments : {};
            void handleToolCall(toolName, toolArgs, client, params.host === "pi" ? "pi" : "agy")
                .then((result) => {
                send({ jsonrpc: "2.0", id, result: { isError: false, body: result } });
            })
                .catch((err) => {
                const body = err instanceof OrchestratorError
                    ? { ...err.describe(), error: err.message }
                    : { error: err instanceof Error ? err.message : String(err) };
                send({ jsonrpc: "2.0", id, result: { isError: true, body } });
            });
            return;
        }
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown broker method: ${method}` } });
    });
    const cleanup = () => {
        rl.close();
    };
    rl.on("error", cleanup);
    stream.on("close", cleanup);
    stream.on("error", cleanup);
    return cleanup;
}
function probeEndpoint(socketPath) {
    return new Promise((resolve) => {
        const socket = net.createConnection(socketPath);
        const finish = (status) => {
            socket.destroy();
            resolve(status);
        };
        socket.setTimeout(500, () => finish("unknown"));
        socket.once("connect", () => finish("active"));
        socket.once("error", (error) => finish(error.code === "ECONNREFUSED" ? "refused" : "unknown"));
    });
}
export function sameSocketInode(socketPath, expected) {
    if (!expected)
        return false;
    try {
        const current = lstatSync(socketPath, { bigint: true });
        return current.dev === expected.dev && current.ino === expected.ino;
    }
    catch {
        return false;
    }
}
export async function startBrokerServer(socketPath = resolveBrokerSocketPath()) {
    pruneOldOutputs();
    const unix = process.platform !== "win32";
    if (unix) {
        let previous;
        try {
            previous = lstatSync(socketPath, { bigint: true });
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
        }
        if (previous) {
            const status = previous.isSocket() ? await probeEndpoint(socketPath) : "unknown";
            if (status !== "refused" || !sameSocketInode(socketPath, previous)) {
                throw new OrchestratorError(status === "active" ? "BROKER_ALREADY_RUNNING" : "BROKER_ENDPOINT_UNVERIFIED", "Existing Broker endpoint is occupied or could not be verified: " + socketPath);
            }
            unlinkSync(socketPath);
        }
    }
    const client = new CodexAppServerClient();
    const monitor = createMonitor(client);
    let closing;
    let socketIdentity;
    // Node removes the listen path on close. Publish a separate link so Node cannot remove a successor's endpoint.
    const listenPath = unix ? path.join(path.dirname(socketPath), ".b-" + randomBytes(6).toString("hex")) : socketPath;
    const sockets = new Set();
    const close = () => closing ??= (async () => {
        monitor.close();
        for (const sock of sockets)
            sock.destroy();
        await new Promise((resolve) => server.close(() => resolve()));
        await client.shutdown().catch(() => { });
        if (unix && sameSocketInode(socketPath, socketIdentity)) {
            try {
                unlinkSync(socketPath);
            }
            catch {
                // Ignore cleanup errors.
            }
        }
    })();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        attachBrokerStream(socket, client, () => { void close(); }, monitor.open);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPath, () => {
            server.off("error", reject);
            try {
                if (unix) {
                    chmodSync(listenPath, 0o600);
                    socketIdentity = lstatSync(listenPath, { bigint: true });
                    linkSync(listenPath, socketPath);
                }
                resolve();
            }
            catch (error) {
                server.close(() => reject(error));
            }
        });
    });
    return { socketPath, server, client, close };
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
    void startBrokerServer()
        .then((handle) => {
        const stop = () => {
            void handle.close().finally(() => process.exit(0));
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        process.send?.("ready");
        process.stderr.write(`[codex-orchestrator-broker] listening on ${handle.socketPath}\n`);
    })
        .catch((error) => {
        process.stderr.write(`[codex-orchestrator-broker] failed to start: ${String(error)}\n`);
        process.exit(1);
    });
}
