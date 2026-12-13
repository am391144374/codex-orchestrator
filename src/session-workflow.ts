import { OrchestratorError } from "./app-server-transport.js";
import { canonicalWorkspace, conversationHost, getOrCreateConversation, loadConfig, ownValue,
  type OrchestratorConfig, type OrchestratorState } from "./config.js";
import { samePath } from "./filesystem-path.js";
import { jobs, reserved, type JobStore } from "./job-store.js";
import { resolveTurnRouting } from "./model-router.js";
import { DEFAULT_STARTUP, DEFAULT_WORKFLOWS, type WorkflowConfig, type WorkflowProfile } from "./workflow.js";
import type { TaskRiskTier } from "./task-manager.js";

function available(flows: WorkflowConfig, id: string) {
  return id === "off" || id === "auto" || flows.profiles.some(p => p.id === id);
}

export function sessionWorkflow(state: OrchestratorState, config: OrchestratorConfig, id: string, cwd?: string) {
  const flows = config.workflows ?? DEFAULT_WORKFLOWS;
  const startup = flows.startup ?? DEFAULT_STARTUP;
  const host = conversationHost(id);
  const conv = ownValue(state.conversations, id);
  const root = conv?.cwd ?? cwd;
  const project = startup.rememberProjects && root ? state.workflowProjects?.find(p =>
    p.host === host && samePath(p.cwd, root) && available(flows, p.selection)) : undefined;
  const choice = conv?.workflowChoice;
  const pending = choice === null || (choice !== undefined && !available(flows, choice));
  const fallback = project?.selection ?? startup[host].selection ?? flows.selection;
  const selection = pending ? fallback : choice ?? fallback;
  const name = selection === "off" ? "关闭流程" : selection === "auto" ? "智能编排" : flows.profiles.find(p => p.id === selection)!.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return { selection, name, pending, project: project?.selection, rememberProjects: startup.rememberProjects,
    showStatus: startup.showStatus, source: pending ? "pending" : choice ? "session" : project ? "project" : startup[host].selection ? "host" : "global" };
}

// Only new work consults this gate. Replays and previously registered contracts keep their snapshot.
export function requireWorkflow(state: OrchestratorState, config: OrchestratorConfig, id: string, cwd?: string) {
  const choice = sessionWorkflow(state, config, id, cwd);
  if (choice.pending) throw new OrchestratorError("WORKFLOW_SELECTION_REQUIRED", conversationHost(id) === "pi"
    ? "请通过 /codex-flow 选择本次会话的流程。" : "Ask the user via ask_question, then call codex_session(action=set_workflow). Do not choose for them.");
  return choice;
}

function stagePreview(config: OrchestratorConfig, p: WorkflowProfile, tier: TaskRiskTier) {
  const stages = ["research", "implement", "review", "fix"] as const;
  return stages.filter(stage => stage === "research" ? p.researchFirst : stage === "review" ? p.maxReviews > 0 :
    stage === "fix" ? p.maxFixes > 0 : true).map(stage => {
    const role = stage === "implement" || stage === "fix" ? "dev" : stage;
    const base = ownValue(config.roles, role);
    const routed = base && resolveTurnRouting(base, tier, config.experimental).roleConfig;
    return { stage, role, approvalPolicy: base?.approvalPolicy, model: p.models[stage] ?? routed?.model, effort: routed?.reasoningEffort ?? null,
      speed: p.serviceTiers?.[stage] ?? routed?.serviceTier ?? "inherit" };
  });
}

export function workflowOptions(config: OrchestratorConfig) {
  const flows = config.workflows ?? DEFAULT_WORKFLOWS;
  return [
    { id: "auto", name: "智能编排", summary: "按任务难度自动选择", byTier: flows.byTier },
    ...flows.profiles.map(p => ({ id:p.id, name:p.name,
      summary: [p.researchFirst ? "先调研" : "直接开发", p.maxReviews ? "审查 ≤ " + p.maxReviews : "免审查", "修复 ≤ " + p.maxFixes].join(" · "),
      routes: { simple: stagePreview(config,p,"simple"), normal: stagePreview(config,p,"normal"), complex: stagePreview(config,p,"complex") },
    })),
    { id: "off", name: "关闭流程", summary: "沿用原有委派方式" },
  ];
}

type Decision = { action: "start"; resume: boolean } | { action: "choose"; selection: string; scope: "session" | "project" | "forget" };

// Both the AGY hook and the Broker use the same transaction. No lock is held during human input.
export function updateSessionWorkflow(store: JobStore, id: string, cwd: string | undefined, decision: Decision) {
  return store.mutate(state => {
    const config = loadConfig();
    const flows = config.workflows ?? DEFAULT_WORKFLOWS;
    const startup = flows.startup ?? DEFAULT_STARTUP;
    const host = conversationHost(id);
    const conv = getOrCreateConversation(state, id);
    const root = cwd ? canonicalWorkspace(cwd) : conv.cwd;
    if (root && [conv.cwd, ...Object.values(conv.roles).map(r => r.cwd)].some(dir => dir && !samePath(dir,root))) {
      throw new OrchestratorError("WORKSPACE_MISMATCH", "Conversation belongs to another workspace");
    }
    const active = !!ownValue(state.managed,id)?.enabled || Object.values(jobs(state)).some(j => j.conversationId === id && reserved(j));
    if (decision.action === "choose") {
      if (!available(flows, decision.selection)) throw new OrchestratorError("INVALID_ARGUMENT", "Unknown workflow profile");
      if (decision.scope !== "session") {
        if (!root || !startup.rememberProjects) throw new OrchestratorError("INVALID_ARGUMENT", "Project preferences require an enabled workspace default and cwd");
        state.workflowProjects = (state.workflowProjects ?? []).filter(p => p.host !== host || !samePath(p.cwd,root));
        if (decision.scope === "project") state.workflowProjects.push({host, cwd:root, selection:decision.selection});
      }
      conv.workflowChoice = decision.selection;
    } else {
      if (decision.resume && !startup.restore && !active) delete conv.workflowChoice;
      const current = sessionWorkflow(state,config,id,root);
      if (!active && (current.pending || conv.workflowChoice === undefined)) {
        if (current.project) conv.workflowChoice = current.project;
        else if (startup[host].ask) conv.workflowChoice = null;
        else delete conv.workflowChoice;
      }
    }
    if (root && conv.workflowChoice !== undefined) conv.cwd ??= root;
    conv.updatedAt = new Date().toISOString();
    return { ...sessionWorkflow(state,config,id,root), active, options:workflowOptions(config) };
  });
}
