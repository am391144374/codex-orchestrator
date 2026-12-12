#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { brokerRequest, ensureBroker } from "./broker-client.js";
import { resolveBrokerSocketPath } from "./broker.js";
import { isRecord } from "./config.js";
async function main() {
    const agy = path.join(os.homedir(), ".gemini", "antigravity-cli", "plugin_data", "codex-orchestrator");
    if (!process.env.CODEX_ORCHESTRATOR_DATA_DIR && !process.env.PLUGIN_DATA && existsSync(agy))
        process.env.PLUGIN_DATA = agy;
    const socket = resolveBrokerSocketPath();
    await ensureBroker(socket);
    const reply = await brokerRequest(socket, "monitor/open", {}, 5000);
    if (!isRecord(reply) || typeof reply.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/#(?:[a-f0-9]{64})$/.test(reply.url)) {
        throw new Error("Invalid monitor address");
    }
    if (process.argv.includes("--url")) {
        process.stdout.write(reply.url + "\n");
        return;
    }
    const [program, ...args] = process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler"] :
        [process.platform === "darwin" ? "open" : "xdg-open"];
    await promisify(execFile)(program, [...args, reply.url]).catch(() => { throw new Error("Unable to open browser"); });
}
void main().catch((error) => {
    process.stderr.write(String(error) + "\n");
    process.exitCode = 1;
});
