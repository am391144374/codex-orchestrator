import { fork } from "node:child_process";
import net from "node:net";
import readline from "node:readline";
import { OrchestratorError } from "./app-server-transport.js";
import { isRecord, resolveDataDir } from "./config.js";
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
        const onError = (err) => {
            finish(new OrchestratorError("TRANSPORT_LOST", `Broker connection failed (${socketPath}): ${err.message}`, true));
        };
        rl.on("error", onError);
        socket.on("error", onError);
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
// Probe only the control channel. Never retry a submitted tool call.
export async function ensureBroker(socketPath) {
    try {
        return await brokerRequest(socketPath, "ping", {}, 2000);
    }
    catch (error) {
        if (!(error instanceof OrchestratorError) || error.code !== "TRANSPORT_LOST" || !/ENOENT|ECONNREFUSED/.test(error.message))
            throw error;
    }
    const child = fork(new URL("./broker.js", import.meta.url), [], {
        detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
        env: { ...process.env, CODEX_ORCHESTRATOR_DATA_DIR: resolveDataDir(true), CODEX_ORCHESTRATOR_BROKER_SOCKET: socketPath },
    });
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Broker startup timed out")), 10000);
            const finish = () => { clearTimeout(timer); resolve(); };
            child.once("error", (error) => { clearTimeout(timer); reject(error); });
            child.once("message", finish);
            child.once("exit", finish); // A concurrent launcher may have won the bind.
        });
    }
    finally {
        if (child.connected)
            child.disconnect();
        child.unref();
    }
    return brokerRequest(socketPath, "ping", {}, 2000);
}
// Old Brokers can still finish existing work, but cannot enforce a new session's choice.
export function checkWorkflowBroker(info, name, args) {
    if (isRecord(info) && info.sessionWorkflows === true)
        return;
    if (name === "codex_turn" || name === "codex_review" || (name === "codex_session" &&
        ["prepare_workflow", "workflow_options", "set_workflow", "set_contract"].includes(String(args.action)))) {
        throw new OrchestratorError("BROKER_UPGRADE_REQUIRED", "当前 Broker 不支持会话流程。请在任务结束后停止旧版 Broker，升级各宿主后重新启动。");
    }
}
export async function callToolViaBroker(socketPath, name, args, host = "agy") {
    const result = await brokerRequest(socketPath, "tools/call", { name, arguments: args, host });
    if (!isRecord(result) || typeof result.isError !== "boolean") {
        throw new OrchestratorError("PROTOCOL_ERROR", "Malformed broker tools/call response");
    }
    return { isError: result.isError, body: result.body };
}
