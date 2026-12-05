import net from "node:net";
import readline from "node:readline";
import { OrchestratorError } from "./app-server-transport.js";
import { isRecord } from "./config.js";
export function brokerRequest(socketPath, method, params = {}, timeoutMs = 120_000) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        const id = Math.floor(Math.random() * 1_000_000_000);
        let settled = false;
        const finish = (err, value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            rl.close();
            socket.destroy();
            if (err)
                reject(err);
            else
                resolve(value);
        };
        const timer = setTimeout(() => {
            finish(new OrchestratorError("RPC_TIMEOUT", `Broker request ${method} timed out after ${timeoutMs}ms`, true));
        }, timeoutMs);
        const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
        rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed)
                return;
            try {
                const msg = JSON.parse(trimmed);
                if (!isRecord(msg) || msg.id !== id)
                    return;
                if (isRecord(msg.error)) {
                    finish(new OrchestratorError("PROTOCOL_ERROR", String(msg.error.message || "Broker RPC error")));
                    return;
                }
                finish(undefined, msg.result);
            }
            catch (err) {
                finish(err instanceof Error ? err : new Error(String(err)));
            }
        });
        socket.on("error", (err) => {
            finish(new OrchestratorError("TRANSPORT_LOST", `Broker connection failed (${socketPath}): ${err.message}`, true));
        });
        socket.on("close", () => {
            if (!settled) {
                finish(new OrchestratorError("TRANSPORT_LOST", `Broker closed connection before replying to ${method}`, true));
            }
        });
        socket.on("connect", () => {
            socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
    });
}
export async function callToolViaBroker(socketPath, name, args) {
    const result = await brokerRequest(socketPath, "tools/call", { name, arguments: args });
    if (!isRecord(result) || typeof result.isError !== "boolean") {
        throw new OrchestratorError("PROTOCOL_ERROR", "Malformed broker tools/call response");
    }
    return { isError: result.isError, body: result.body };
}
