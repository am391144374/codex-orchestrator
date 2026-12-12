import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import net from "node:net";
import { OrchestratorError } from "./app-server-transport.js";
import { isRecord } from "./config.js";
export function waitError(error) {
    return { exitCode: 1, payload: { ...error.describe(), error: error.message } };
}
// The owner instance is unique across MCP processes, brokers and PID reuse.
export function waitEndpoint(instanceId) {
    const tag = createHash("sha256").update(instanceId).digest("hex").slice(0, 32);
    if (process.platform === "win32")
        return "\\\\.\\pipe\\codex-wait-" + tag;
    // Keep the path short even when PLUGIN_DATA exceeds the Unix socket path limit.
    const dir = "/tmp/codex-wait-" + process.getuid();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
        throw new Error("Unsafe wait socket directory: " + dir);
    }
    return dir + "/" + tag + ".sock";
}
// A dedicated, read-only endpoint. One request and one response per connection.
export async function startWaitServer(instanceId, wait) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
        const controller = new AbortController();
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
            controller.abort();
            sockets.delete(socket);
        });
        let line = "";
        socket.setEncoding("utf8");
        socket.on("data", function receive(chunk) {
            line += chunk;
            if (line.length > 65536)
                return socket.destroy();
            if (!line.includes("\n"))
                return;
            socket.off("data", receive);
            let request;
            try {
                request = JSON.parse(line);
            }
            catch {
                return socket.destroy();
            }
            if (!isRecord(request) || request.instanceId !== instanceId ||
                typeof request.jobId !== "string" || typeof request.conversationId !== "string")
                return socket.destroy();
            const { jobId, conversationId, afterInteraction } = request;
            if (afterInteraction !== undefined && typeof afterInteraction !== "string")
                return socket.destroy();
            const send = (outcome) => {
                if (!socket.destroyed)
                    socket.end(JSON.stringify(outcome) + "\n");
            };
            void wait(conversationId, jobId, controller.signal, afterInteraction).then((payload) => send({ exitCode: 0, payload }), (error) => send(waitError(error instanceof OrchestratorError ? error :
                new OrchestratorError("WAIT_FAILED", String(error), false, true, jobId))));
        });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(waitEndpoint(instanceId), () => {
            server.off("error", reject);
            server.on("error", (error) => process.stderr.write("[codex-orchestrator] Wait socket error: " + error.message + "\n"));
            server.unref();
            resolve();
        });
    });
    return () => {
        server.close();
        for (const socket of sockets)
            socket.destroy();
    };
}
