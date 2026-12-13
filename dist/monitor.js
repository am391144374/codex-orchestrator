import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { conversationHost, isRecord, loadConfig } from "./config.js";
import { jobs } from "./job-store.js";
import { handleToolCall } from "./mcp-server.js";
import { DEFAULT_STARTUP, DEFAULT_WORKFLOWS } from "./workflow.js";
const phases = {
    preparing: "准备线程", running: "执行中", cancelling: "正在中断", awaiting_interaction: "等待交互",
    completed: "已完成", interrupted: "已中断", failed: "执行失败", unknown: "需要核对", rejected: "派发失败",
};
const done = new Set(["completed", "failed", "interrupted", "rejected", "unknown"]);
// Older servers and custom IDs can lack an effort catalog.
const legacyEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"];
const tiers = ["simple", "normal", "complex"];
function card(job) {
    const result = job.result;
    return {
        host: job.host ?? conversationHost(job.conversationId),
        tier: job.workflow?.tier, workflow: job.workflow, serviceTier: job.serviceTier, id: job.jobId, project: path.basename(job.canonicalCwd), role: job.role,
        created: job.createdAt, updated: "", status: result?.status ?? (job.failure ? job.phase : "unknown"),
        model: result?.model, effort: result?.reasoningEffort, usage: result?.usage,
        commands: result?.commandsRunTotal ?? 0, files: result?.fileChanges.map(f => path.basename(f.path)).slice(-30) ?? [],
        log: [], plan: [],
    };
}
function updateCard(row, event) {
    row.updated = new Date().toISOString();
    const { status, item, started, plan, note, ...metadata } = event;
    Object.assign(row, metadata);
    let label = note;
    if (status && status !== row.status) {
        row.status = status;
        label ??= phases[status];
    }
    if (Array.isArray(plan)) {
        // Plan text, messages and raw command arguments can contain private user input.
        row.plan = plan.filter(isRecord).slice(0, 50).map((p, i) => ({
            step: "步骤 " + (i + 1), status: p.status === "completed" || p.status === "inProgress" ? p.status : "pending",
        }));
        label = "更新计划 · " + row.plan.filter(p => p.status === "completed").length + "/" + row.plan.length;
    }
    if (item?.type === "commandExecution") {
        const tool = path.basename(item.command.trim().split(/\s+/)[0]);
        const name = /^(git|node|npm|pnpm|cargo|python3?|go|mvn|rg|ls|bash|zsh|sh|test)$/.test(tool) ? tool : "命令";
        label = started ? "正在执行 " + name : name + " · " + item.status + (item.exitCode != null ? " (" + item.exitCode + ")" : "");
        if (!started)
            row.commands++;
    }
    else if (item?.type === "fileChange" && !started) {
        const files = item.changes.map(f => path.basename(f.path));
        row.files = [...new Set([...row.files, ...files])].slice(-30);
        label = "修改文件 · " + files.slice(0, 3).join("、");
    }
    else if (item?.type === "agentMessage" && !started)
        label = "Codex 已输出消息";
    else if (item?.type === "enteredReviewMode")
        label = "进入审查";
    else if (item?.type === "mcpToolCall")
        label = started ? "调用 MCP 工具" : "MCP 工具已返回";
    if (label) {
        row.log.push({ time: row.updated, label: label.slice(0, 240) });
        if (row.log.length > 60)
            row.log.shift();
    }
}
function settings() {
    const { roles, experimental, workflows } = loadConfig();
    return {
        workflows: { ...(workflows ?? DEFAULT_WORKFLOWS), startup: workflows?.startup ?? DEFAULT_STARTUP },
        roles: Object.fromEntries(Object.entries(roles).map(([role, r]) => [role, { model: r.model, reasoningEffort: r.reasoningEffort, serviceTier: r.serviceTier }])),
        adaptive: experimental?.adaptiveModelRouting ?? false, tiers: experimental?.routingTiers ?? {},
    };
}
// Whitelist settings operations. Never expose a generic tools/call endpoint.
async function changeSettings(req, client) {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536)
            throw new Error("Request too large");
    }
    const input = JSON.parse(body);
    const validModel = (v) => typeof v === "string" && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(v);
    const validEffort = async (model, effort) => {
        if (effort === null)
            return true;
        if (typeof effort !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(effort))
            return false;
        if (!model)
            return true; // The effective model depends on the role and workflow stage.
        if (!client.modelEfforts(model))
            await client.listModels(true).catch(() => undefined);
        return (client.modelEfforts(model) ?? legacyEfforts).includes(effort);
    };
    if (!isRecord(input))
        throw new Error("Invalid settings");
    if (input.workflows !== undefined) {
        await handleToolCall("codex_config", { action: "set_workflows", workflows: input.workflows }, client);
    }
    else if (typeof input.role === "string" && Object.hasOwn(settings().roles, input.role) &&
        validModel(input.model) && await validEffort(input.model, input.effort)) {
        await handleToolCall("codex_config", { action: "set_role", role: input.role, model: input.model, reasoning_effort: input.effort, service_tier: input.serviceTier }, client);
    }
    else if (typeof input.adaptive === "boolean" && isRecord(input.tiers)) {
        const routing = {};
        for (const tier of tiers) {
            const value = input.tiers[tier];
            if (!isRecord(value) || (value.model !== undefined && !validModel(value.model)) ||
                (value.reasoningEffort != null && !await validEffort(value.model, value.reasoningEffort)))
                throw new Error("Invalid tier");
            routing[tier] = { model: value.model, reasoningEffort: value.reasoningEffort, serviceTier: value.serviceTier };
        }
        await handleToolCall("codex_config", { action: "set_experimental", adaptive_model_routing: input.adaptive, routing_tiers: routing }, client);
    }
    else
        throw new Error("Invalid settings");
    return settings();
}
export function createMonitor(client) {
    const rows = new Map();
    const streams = new Set();
    const token = randomBytes(32).toString("hex");
    let origin = "";
    let starting;
    const send = (res, value) => {
        if (res.destroyed || res.writableLength > 1024 * 1024)
            return res.destroy();
        res.write("data: " + JSON.stringify(value) + "\n\n");
    };
    client.onActivity = (job, event) => {
        const row = event.status === "preparing" ? card(job) : rows.get(job.jobId) ?? card(job);
        updateCard(row, event);
        rows.set(row.id, row);
        if (rows.size > 100) {
            for (const [id, old] of rows)
                if (done.has(old.status)) {
                    rows.delete(id);
                    break;
                }
        }
        for (const stream of streams)
            send(stream, { job: row });
    };
    const assets = {
        "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"],
    };
    async function serve(req, res) {
        const route = req.url ?? "";
        const fail = (status) => res.writeHead(status).end();
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        if ("http://" + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin))
            return fail(403);
        if (req.method === "GET" && Object.hasOwn(assets, route)) {
            const [file, type] = assets[route];
            const data = readFileSync(new URL("../monitor/" + file, import.meta.url));
            return res.writeHead(200, { "Content-Type": type + "; charset=utf-8" }).end(data);
        }
        if (req.headers.authorization !== "Bearer " + token)
            return fail(401);
        const json = (value) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
        if (req.method === "GET" && route === "/events") {
            const snapshot = new Map(rows);
            for (const job of Object.values(jobs(client.store.read())).reverse()) {
                if (snapshot.size >= 100)
                    break;
                if ((job.result || job.failure) && !snapshot.has(job.jobId))
                    snapshot.set(job.jobId, card(job));
            }
            const initial = { jobs: [...snapshot.values()], settings: settings() };
            res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
            streams.add(res);
            res.on("close", () => streams.delete(res));
            send(res, initial);
            return;
        }
        if (req.method === "GET" && route === "/runtime")
            return json(await client.runtimeInfo());
        if (req.method === "GET" && route === "/models") {
            // Some providers hide the unprefixed IDs already used by existing installations.
            const models = await client.listModels(true);
            const { roles, tiers, workflows } = settings();
            const configured = new Set([
                ...Object.values(roles).map(r => r.model), ...Object.values(tiers).map(t => t.model),
                ...workflows.profiles.flatMap(p => Object.values(p.models)),
            ]);
            return json(models.data.filter(m => !m.hidden || configured.has(m.model)).map(m => ({
                model: m.model, efforts: m.supportedReasoningEfforts?.map(e => e.reasoningEffort),
                serviceTiers: m.serviceTiers?.map(t => t.id) ?? m.additionalSpeedTiers ?? [],
            })));
        }
        if (req.method === "POST" && route === "/settings" && req.headers.origin === origin && req.headers["content-type"] === "application/json") {
            const updated = await changeSettings(req, client);
            for (const stream of streams)
                send(stream, { settings: updated });
            return json(updated);
        }
        return fail(404);
    }
    const server = createServer((req, res) => {
        void serve(req, res).catch(() => {
            if (res.headersSent)
                res.destroy();
            else
                res.writeHead(req.method === "POST" ? 400 : 503).end();
        });
    });
    return {
        open() {
            return starting ??= new Promise((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", () => {
                    server.off("error", reject);
                    const addr = server.address();
                    if (!addr || typeof addr === "string")
                        return reject(new Error("Missing monitor address"));
                    origin = "http://127.0.0.1:" + addr.port;
                    resolve(origin + "/#" + token);
                });
            });
        },
        close() {
            client.onActivity = undefined;
            server.close();
            server.closeAllConnections();
        },
    };
}
