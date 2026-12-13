import { OrchestratorError } from "./app-server-transport.js";
import { conversationHost, isRecord } from "./config.js";
import { storageError } from "./job-store.js";
import { waitForJob } from "./wait-job.js";
// Only the AGY stdio entry point exposes this schema. The shared Broker and Pi keep their own contracts.
const submissions = new Set(["codex_turn", "codex_review", "codex_reply"]);
const recoveryTool = {
    name: "codex_watch",
    description: "Recover an existing Codex job in this AGY conversation after a lost background task. Returns on interaction or completion. End your turn when scheduled. Never poll or resubmit.",
    inputSchema: {
        type: "object", additionalProperties: false,
        properties: { conversation_id: { type: "string" }, job_id: { type: "string" } },
        required: ["conversation_id", "job_id"],
    },
};
export function agyTools(tools) {
    const native = tools.map(tool => {
        if (tool.name === "codex_session") {
            const session = structuredClone(tool);
            const props = session.inputSchema.properties;
            if (props.action?.enum)
                props.action.enum = props.action.enum.filter(action => action !== "wait");
            delete props.timeout_sec;
            session.description = "Manage the current conversation, role bindings, workflows, contracts and interruptions. Use status to recover activeJobs, recentJobs and pendingInteractions after disconnect.";
            return session;
        }
        if (!submissions.has(tool.name))
            return tool;
        const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties)
            .filter(([key]) => key !== "async" && key !== "timeout_sec"));
        const description = tool.name === "codex_turn" ? "Send a prompt to the persistent Codex role thread (default dev)." : tool.description;
        return { ...tool, inputSchema: { ...tool.inputSchema, properties },
            description: description + " AGY runs this in the background. End your turn when scheduled. Completion or a request for user input wakes this session. Do not start a shell waiter or poll." };
    });
    return [...native, recoveryTool];
}
// The host owns the pending MCP request. The Broker owns the job independently of this connection.
export class AgyWakeup {
    requests = new Map();
    handles(name) {
        return submissions.has(name) || name === recoveryTool.name;
    }
    cancel(id) {
        this.requests.get(id)?.abort();
    }
    close() {
        for (const controller of this.requests.values())
            controller.abort();
    }
    async run(id, name, args, conversationId, dispatch) {
        if (conversationHost(conversationId) !== "agy")
            throw new OrchestratorError("INVALID_IDENTITY", "Expected an AGY conversation");
        if (this.requests.has(id))
            throw new OrchestratorError("INVALID_ARGUMENT", "Duplicate live MCP request ID");
        const controller = new AbortController();
        const { signal } = controller;
        this.requests.set(id, controller);
        try {
            let jobId = args.job_id;
            if (name !== recoveryTool.name) {
                // Only the short submit goes through the bounded Broker RPC. Never retry a mutation here.
                const result = await dispatch({ ...args, async: true }, signal);
                const body = result.body;
                if (signal.aborted)
                    return;
                if (result.isError || !isRecord(body) || (body.status !== "running" && body.status !== "cancelling"))
                    return result;
                jobId = body.job_id;
            }
            if (typeof jobId !== "string" || !jobId.trim())
                throw new OrchestratorError("INVALID_ARGUMENT", "Missing job_id");
            // Subscribe from the MCP process, outside run_command. An event before subscription is replayed
            // from durable state or the owner's current interaction. There is no host-side deadline here.
            try {
                const { exitCode, payload } = await waitForJob(jobId, conversationId, signal);
                if (signal.aborted)
                    return;
                return { isError: exitCode !== 0, body: payload };
            }
            catch (error) {
                throw storageError(error, jobId);
            }
        }
        catch (error) {
            // MCP cancellation only detaches the listener. Do not reply or interrupt the Codex turn.
            if (!signal.aborted)
                throw error;
        }
        finally {
            this.requests.delete(id);
        }
    }
}
