import { OrchestratorError } from "./app-server-transport.js";
import type { ContractRecord, JobPurpose, ConversationManagedState } from "./convergence.js";
import type { StoredJob } from "./job-store.js";
import { isServiceTier, type ServiceTier } from "./model-router.js";
import type { TaskRiskTier } from "./task-manager.js";

export interface WorkflowProfile {
  id: string;
  name: string;
  researchFirst: boolean;
  maxReviews: number;
  maxFixes: number;
  models: Partial<Record<JobPurpose, string>>;
  serviceTiers?: Partial<Record<JobPurpose, ServiceTier>>;
}

export interface WorkflowStartup {
  pi: { ask: boolean; selection?: string };
  agy: { ask: boolean; selection?: string };
  restore: boolean;
  rememberProjects: boolean;
  showStatus: boolean;
}

export const DEFAULT_STARTUP: WorkflowStartup = {
  pi: { ask: true }, agy: { ask: true }, restore: true, rememberProjects: true, showStatus: true,
};

export interface WorkflowConfig {
  startup?: WorkflowStartup;
  selection: string;
  byTier: Record<TaskRiskTier, string>;
  profiles: WorkflowProfile[];
}

export interface WorkflowSnapshot extends WorkflowProfile {
  tier: TaskRiskTier;
  source: "explicit" | "estimated";
}

export const DEFAULT_WORKFLOWS: WorkflowConfig = {
  selection: "off",
  byTier: { simple: "quick", normal: "standard", complex: "careful" },
  profiles: [
    { id: "quick", name: "快速交付", researchFirst: false, maxReviews: 0, maxFixes: 0, models: {} },
    { id: "standard", name: "标准开发", researchFirst: false, maxReviews: 2, maxFixes: 1, models: {} },
    { id: "careful", name: "先调研再开发", researchFirst: true, maxReviews: 3, maxFixes: 2, models: {} },
  ],
};

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const tier = (x: unknown) => x === "simple" || x === "normal" || x === "complex";
const limit = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const stages = ["research", "implement", "review", "fix"];
function validProfile(p: unknown): p is WorkflowProfile {
  return record(p) && typeof p.id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(p.id) && !["off", "auto"].includes(p.id) &&
    typeof p.name === "string" && !!p.name.trim() && p.name.length <= 64 && typeof p.researchFirst === "boolean" &&
    (p.serviceTiers === undefined || (record(p.serviceTiers) && Object.entries(p.serviceTiers).every(([key, speed]) =>
      stages.includes(key) && isServiceTier(speed)))) &&
    limit(p.maxReviews) && limit(p.maxFixes) && record(p.models) && Object.entries(p.models).every(([key, model]) =>
      stages.includes(key) && typeof model === "string" && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model));
}

export function validWorkflows(value: unknown): value is WorkflowConfig {
  if (!record(value) || !record(value.byTier) || !Array.isArray(value.profiles) || !value.profiles.length ||
      !value.profiles.every(p => validProfile(p) && Object.keys(p).every(k =>
        ["id", "name", "researchFirst", "maxReviews", "maxFixes", "models", "serviceTiers"].includes(k)))) return false;
  if (Object.keys(value).some(k => !["selection", "byTier", "profiles", "startup"].includes(k)) ||
      Object.keys(value.byTier).some(k => !tier(k))) return false;
  const ids = new Set(value.profiles.map(p => p.id));
  const startup = value.startup;
  if (startup !== undefined) {
    if (!record(startup) || Object.keys(startup).some(k => !Object.hasOwn(DEFAULT_STARTUP, k)) ||
        typeof startup.restore !== "boolean" || typeof startup.rememberProjects !== "boolean" || typeof startup.showStatus !== "boolean") return false;
    for (const pref of [startup.pi, startup.agy]) {
      if (!record(pref) || typeof pref.ask !== "boolean" || Object.keys(pref).some(k => !["ask", "selection"].includes(k)) ||
          (pref.selection !== undefined && pref.selection !== "off" && pref.selection !== "auto" && !ids.has(pref.selection as string))) return false;
    }
  }
  const map = value.byTier;
  return ids.size === value.profiles.length && (value.selection === "auto" || value.selection === "off" || ids.has(value.selection)) &&
    ["simple", "normal", "complex"].every(key => ids.has(map[key]));
}

export function validSnapshot(value: unknown): value is WorkflowSnapshot {
  return record(value) && tier(value.tier) && (value.source === "explicit" || value.source === "estimated") && validProfile(value);
}

// An explicit risk tier wins. Only a narrowly scoped documentation change defaults to simple.
export function estimateTier(goal: string, scope: string[], acceptance: string[]): TaskRiskTier {
  const text = [goal, ...scope, ...acceptance].join(" ");
  if (/权限|鉴权|认证|支付|迁移|并发|跨服务|安全|架构|回滚|auth|permission|payment|migration|concurren|security|schema|rollback/i.test(text) ||
      scope.length >= 5 || acceptance.length >= 5) return "complex";
  if (scope.length === 1 && /\.(md|txt|rst)$/i.test(scope[0]) && acceptance.length <= 2 &&
      !/[*?]/.test(scope[0]) && !/重构|重写|refactor|rewrite/i.test(goal)) return "simple";
  return "normal";
}

export function selectWorkflow(config: WorkflowConfig, requested: string | undefined, risk: TaskRiskTier | undefined,
  goal: string, scope: string[], acceptance: string[]): WorkflowSnapshot | undefined {
  const selection = requested ?? config.selection;
  if (!requested && selection === "off") return;
  const tier = risk ?? estimateTier(goal, scope, acceptance);
  const id = selection === "auto" ? config.byTier[tier] : selection;
  const profile = config.profiles.find(p => p.id === id);
  if (!profile) throw new OrchestratorError("INVALID_ARGUMENT", "Unknown workflow profile: " + id);
  return { ...profile, tier, source: risk ? "explicit" : "estimated" };
}

export function workflowHistory(entries: StoredJob[], conversationId: string, contract: ContractRecord) {
  const history = entries.filter(j => j.conversationId === conversationId && j.contractRef?.content_hash === contract.contentHash &&
    j.phase !== "rejected").sort((a,b) => (a.acceptedSeq ?? 0) - (b.acceptedSeq ?? 0));
  const reviews = history.filter(j => j.kind === "review");
  const fixes = history.filter(j => j.purpose === "fix");
  const lastDev = history.filter(j => j.purpose === "implement" || j.purpose === "fix").at(-1);
  const researched = history.some(j => j.purpose === "research" && j.result?.status === "completed" &&
    j.result.reportValidation?.status === "valid" && j.result.reportValidation.outcome === "COMPLETED");
  return { history, reviews, fixes, lastDev, researched };
}

export function workflowProgress(entries: StoredJob[], conversationId: string, managed: ConversationManagedState,
  contract: ContractRecord | undefined) {
  const flow = contract?.workflow;
  if (!flow || !contract) return;
  const { history, reviews, fixes, lastDev, researched } = workflowHistory(entries, conversationId, contract);
  const latest = history.at(-1);
  const task = managed.tasks?.[contract.taskId];
  const findings = Object.values(managed.adjudications).filter(a => a.taskId === contract.taskId && a.contractVersion === contract.version);
  const accepted = findings.some(a => a.decision === "ACCEPT" && !a.closed);
  const review = reviews.at(-1);
  const result = review?.result;
  const reviewed = lastDev && review && (review.acceptedSeq ?? 0) > (lastDev.acceptedSeq ?? 0) &&
    result?.status === "completed" && !result.reviewEvidenceGap && result.evidenceFingerprint === lastDev.result?.evidenceFingerprint;
  const verdict = reviewed && result.reviewText?.match(/^## Verdict\s*\n\s*(NO_VERIFIED_BLOCKERS|HAS_BLOCKERS)\s*$/m)?.[1];
  let next: string;
  if (task?.phase === "completed" || task?.phase === "cancelled") next = task.phase;
  else if (latest?.phase === "unknown") next = "reconcile";
  else if (latest && latest.phase !== "terminal") next = "wait";
  else if (task?.phase === "blocked") next = "blocked";
  else if (flow.researchFirst && !researched) next = "research";
  else if (!lastDev) next = "implement";
  else if (lastDev.result?.status !== "completed" || lastDev.result.reportValidation?.status !== "valid" ||
      lastDev.result.reportValidation.outcome !== "COMPLETED") next = "verify_dev";
  else if (findings.some(a => a.decision === "NEEDS_EVIDENCE")) next = "adjudicate";
  else if (accepted && latest?.purpose === "fix") next = "verify_fix";
  else if (accepted && fixes.length >= flow.maxFixes) next = "fix_limit";
  else if (accepted && flow.maxReviews && reviews.length >= flow.maxReviews) next = "review_limit";
  else if (accepted) next = "confirm_fix";
  else if (verdict === "HAS_BLOCKERS" && review && !findings.some(a => a.sourceJobId === review.jobId)) next = "adjudicate";
  else if (flow.maxReviews && !verdict) next = reviews.length >= flow.maxReviews ? "review_limit" : "review";
  else next = "verify_scope";
  return { ...flow, reviews: reviews.length, fixes: fixes.length, next };
}

export function checkStage(entries: StoredJob[], conversationId: string, contract: ContractRecord, stage: JobPurpose,
  role: string, kind: StoredJob["kind"], risk?: TaskRiskTier) {
  const flow = contract.workflow!;
  const { reviews, fixes, lastDev, researched } = workflowHistory(entries, conversationId, contract);
  const expectedRole = stage === "research" || stage === "review" ? stage : "dev";
  if (role !== expectedRole || (stage === "review") !== (kind === "review") || (risk && risk !== flow.tier)) {
    throw new OrchestratorError("WORKFLOW_STAGE_INVALID", "Use the registered tier and the role for this workflow stage");
  }
  if (stage === "review" && reviews.length >= flow.maxReviews) {
    throw new OrchestratorError("WORKFLOW_REVIEW_LIMIT", "No review rounds left for this contract version");
  }
  if (stage === "fix" && fixes.length >= flow.maxFixes) {
    throw new OrchestratorError("WORKFLOW_FIX_LIMIT", "No fix rounds left for this contract version");
  }
  if (stage === "fix" && flow.maxReviews && reviews.length >= flow.maxReviews) {
    throw new OrchestratorError("WORKFLOW_REVIEW_LIMIT", "A fix requires a remaining review round for verification");
  }
  if (stage !== "research" && flow.researchFirst && !researched) {
    throw new OrchestratorError("WORKFLOW_STAGE_INVALID", "Complete read-only research before implementation");
  }
  if ((stage === "review" || stage === "fix") && !lastDev) {
    throw new OrchestratorError("WORKFLOW_STAGE_INVALID", "Implement the contract before review or repair");
  }
  if (stage === "implement" && (reviews.length || fixes.length || (lastDev?.result?.reportValidation?.status === "valid" &&
      lastDev.result.reportValidation.outcome === "COMPLETED"))) {
    throw new OrchestratorError("WORKFLOW_STAGE_INVALID", "Use adjudicated fixes after review or register a superseding version");
  }
  return { name: flow.name, tier: flow.tier, modelOverride: !!flow.models[stage], stage, maxReviews: flow.maxReviews, maxFixes: flow.maxFixes,
    reviews: reviews.length + Number(stage === "review"), fixes: fixes.length + Number(stage === "fix") };
}
