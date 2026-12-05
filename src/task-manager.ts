import { OrchestratorError } from "./app-server-transport.js";
import { isRecord, ownValue } from "./config.js";
import type { ContractRecord, ConversationManagedState, DevOutcome, JobPurpose } from "./convergence.js";
import { validWorkspaceSnapshot, type WorkspaceSnapshot } from "./workspace-scope.js";

export type TaskPhase =
  | "planning"
  | "researching"
  | "implementing"
  | "reviewing"
  | "fixing"
  | "verifying"
  | "completed"
  | "blocked"
  | "cancelled";

export type TaskRiskTier = "simple" | "normal" | "complex";

export interface TaskPhaseEntry {
  phase: TaskPhase;
  at: string;
  note?: string;
}

export interface TaskLifecycleRecord {
  taskId: string;
  activeVersion: number;
  activeContentHash: string;
  phase: TaskPhase;
  riskTier: TaskRiskTier;
  phaseHistory: TaskPhaseEntry[];
  jobIds: string[];
  baseline?: WorkspaceSnapshot;
  lastVerifiedFingerprint?: string;
  completionEvidence?: { fingerprint: string; implementationJobId: string; reviewJobId?: string };
  sameFailureStreak?: number;
  lastFailureSignature?: string;
  updatedAt: string;
}

export const VALID_TASK_PHASES: readonly TaskPhase[] = [
  "planning",
  "researching",
  "implementing",
  "reviewing",
  "fixing",
  "verifying",
  "completed",
  "blocked",
  "cancelled",
];

export const VALID_RISK_TIERS: readonly TaskRiskTier[] = ["simple", "normal", "complex"];

const MAX_PHASE_HISTORY = 20;
const MAX_TASK_JOBS = 50;
const SHA256_RE = /^[a-f0-9]{64}$/;

export function parseTaskPhase(raw: unknown): TaskPhase {
  if (typeof raw !== "string" || !VALID_TASK_PHASES.includes(raw as TaskPhase)) {
    throw new OrchestratorError("INVALID_ARGUMENT", `phase must be one of: ${VALID_TASK_PHASES.join(", ")}`);
  }
  return raw as TaskPhase;
}

export function parseRiskTier(raw: unknown): TaskRiskTier | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !VALID_RISK_TIERS.includes(raw as TaskRiskTier)) {
    throw new OrchestratorError("INVALID_ARGUMENT", `risk_tier must be one of: ${VALID_RISK_TIERS.join(", ")}`);
  }
  return raw as TaskRiskTier;
}

export function appendPhaseHistory(task: TaskLifecycleRecord, phase: TaskPhase, note?: string): void {
  const now = new Date().toISOString();
  task.phase = phase;
  if (phase !== "completed") delete task.completionEvidence;
  task.updatedAt = now;
  const last = task.phaseHistory.at(-1);
  if (!last || last.phase !== phase || (note && last.note !== note)) {
    task.phaseHistory.push({ phase, at: now, ...(note ? { note: note.slice(0, 200) } : {}) });
    if (task.phaseHistory.length > MAX_PHASE_HISTORY) {
      task.phaseHistory.splice(0, task.phaseHistory.length - MAX_PHASE_HISTORY);
    }
  }
}

export function transitionTaskPhase(task: TaskLifecycleRecord, nextPhase: TaskPhase, note?: string): void {
  if (task.phase === "cancelled" && nextPhase !== "planning") {
    throw new OrchestratorError(
      "INVALID_TASK_TRANSITION",
      `Cannot transition cancelled task ${task.taskId} to ${nextPhase}; reopen to 'planning' first`
    );
  }
  if (task.phase === "completed" && !["planning", "fixing", "completed"].includes(nextPhase)) {
    throw new OrchestratorError(
      "INVALID_TASK_TRANSITION",
      `Cannot transition completed task ${task.taskId} to ${nextPhase}; reopen to 'planning' or 'fixing'`
    );
  }
  appendPhaseHistory(task, nextPhase, note);
}

export function syncTaskOnSetContract(
  managed: ConversationManagedState,
  contract: ContractRecord,
  baseline: WorkspaceSnapshot,
  riskTier?: TaskRiskTier
): TaskLifecycleRecord {
  const tasks = (managed.tasks ??= {});
  const existing = ownValue(tasks, contract.taskId);
  const now = new Date().toISOString();
  if (existing) {
    existing.activeVersion = contract.version;
    existing.activeContentHash = contract.contentHash;
    existing.baseline = baseline;
    if (riskTier) existing.riskTier = riskTier;
    if (existing.phase === "blocked" || existing.phase === "completed" || existing.phase === "cancelled") {
      appendPhaseHistory(existing, "planning", `Contract updated to v${contract.version}`);
    } else {
      existing.updatedAt = now;
    }
    return existing;
  }

  const created: TaskLifecycleRecord = {
    taskId: contract.taskId,
    activeVersion: contract.version,
    activeContentHash: contract.contentHash,
    phase: "planning",
    riskTier: riskTier ?? "normal",
    phaseHistory: [{ phase: "planning", at: now, note: `Contract v${contract.version} registered` }],
    jobIds: [],
    baseline,
    sameFailureStreak: 0,
    updatedAt: now,
  };
  Object.defineProperty(tasks, contract.taskId, {
    value: created,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return created;
}

export function switchActiveTask(managed: ConversationManagedState, taskId: string): TaskLifecycleRecord {
  const target = ownValue(managed.tasks, taskId);
  if (!target) {
    throw new OrchestratorError("TASK_NOT_FOUND", `Task ${taskId} is not registered in this conversation`);
  }
  // Persist current active task snapshot fields before switching away.
  if (managed.activeTaskId && managed.activeTaskId !== taskId) {
    const prev = ownValue(managed.tasks, managed.activeTaskId);
    if (prev) {
      prev.baseline = managed.baseline;
      prev.lastVerifiedFingerprint = managed.lastVerifiedFingerprint;
      prev.sameFailureStreak = managed.sameFailureStreak;
      prev.lastFailureSignature = managed.lastFailureSignature;
    }
  }
  managed.enabled = true;
  managed.activeTaskId = target.taskId;
  managed.activeVersion = target.activeVersion;
  managed.activeContentHash = target.activeContentHash;
  managed.baseline = target.baseline;
  managed.lastVerifiedFingerprint = target.lastVerifiedFingerprint;
  managed.sameFailureStreak = target.sameFailureStreak ?? 0;
  managed.lastFailureSignature = target.lastFailureSignature;
  managed.updatedAt = new Date().toISOString();
  return target;
}

export function recordTaskJobDispatch(
  managed: ConversationManagedState | undefined,
  taskId: string,
  jobId: string,
  purpose?: JobPurpose
): void {
  const task = ownValue(managed?.tasks, taskId);
  if (!task) return;
  if (!task.jobIds.includes(jobId)) {
    task.jobIds.push(jobId);
    if (task.jobIds.length > MAX_TASK_JOBS) {
      task.jobIds.splice(0, task.jobIds.length - MAX_TASK_JOBS);
    }
  }
  const phaseByPurpose: Record<JobPurpose, TaskPhase> = {
    research: "researching",
    implement: "implementing",
    review: "reviewing",
    fix: "fixing",
  };
  if (purpose) {
    appendPhaseHistory(task, phaseByPurpose[purpose], `Dispatched ${purpose} (${jobId})`);
  }
}

export function recordTaskJobSettlement(
  managed: ConversationManagedState | undefined,
  taskId: string,
  jobId: string,
  purpose: JobPurpose | undefined,
  outcome: DevOutcome | undefined
): void {
  const task = ownValue(managed?.tasks, taskId);
  if (!task) return;
  if (outcome === "REPLAN_REQUIRED" || outcome === "SCOPE_CHANGE_REQUIRED" || outcome === "BLOCKED") {
    appendPhaseHistory(task, "blocked", `${outcome} (${jobId})`);
  } else if (outcome === "COMPLETED" && (purpose === "implement" || purpose === "fix")) {
    appendPhaseHistory(task, "verifying", `Implementation ready for verification (${jobId})`);
  }
}

export function listTasksSummary(managed: ConversationManagedState | undefined) {
  if (!managed?.tasks) return [];
  return Object.values(managed.tasks).map((task) => ({
    task_id: task.taskId,
    active: managed.activeTaskId === task.taskId,
    version: task.activeVersion,
    content_hash: task.activeContentHash,
    phase: task.phase,
    risk_tier: task.riskTier,
    job_count: task.jobIds.length,
    baseline_fingerprint: task.baseline?.fingerprint ?? null,
    last_verified_fingerprint: task.lastVerifiedFingerprint ?? null,
    updated_at: task.updatedAt,
    completion_evidence: task.completionEvidence ?? null,
  }));
}

export function validTaskMap(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([key, entry]) => {
    if (!isRecord(entry) || entry.taskId !== key || typeof entry.taskId !== "string" || !entry.taskId.trim()) return false;
    if (typeof entry.activeVersion !== "number" || !Number.isSafeInteger(entry.activeVersion) || entry.activeVersion < 1) return false;
    if (typeof entry.activeContentHash !== "string" || !SHA256_RE.test(entry.activeContentHash)) return false;
    if (typeof entry.phase !== "string" || !VALID_TASK_PHASES.includes(entry.phase as TaskPhase)) return false;
    if (typeof entry.riskTier !== "string" || !VALID_RISK_TIERS.includes(entry.riskTier as TaskRiskTier)) return false;
    if (!Array.isArray(entry.phaseHistory) || !entry.phaseHistory.every((h) =>
      isRecord(h) && typeof h.phase === "string" && VALID_TASK_PHASES.includes(h.phase as TaskPhase) &&
      typeof h.at === "string" && (h.note === undefined || typeof h.note === "string")
    )) return false;
    if (!Array.isArray(entry.jobIds) || !entry.jobIds.every((id) => typeof id === "string" && id.trim().length > 0)) return false;
    if (entry.baseline !== undefined && !validWorkspaceSnapshot(entry.baseline)) return false;
    if (entry.lastVerifiedFingerprint !== undefined && (typeof entry.lastVerifiedFingerprint !== "string" || !SHA256_RE.test(entry.lastVerifiedFingerprint))) return false;
    if (entry.sameFailureStreak !== undefined && (typeof entry.sameFailureStreak !== "number" || !Number.isSafeInteger(entry.sameFailureStreak) || entry.sameFailureStreak < 0)) return false;
    if (entry.lastFailureSignature !== undefined && typeof entry.lastFailureSignature !== "string") return false;
    if (entry.completionEvidence !== undefined && (!isRecord(entry.completionEvidence) ||
        typeof entry.completionEvidence.fingerprint !== "string" || !SHA256_RE.test(entry.completionEvidence.fingerprint) ||
        typeof entry.completionEvidence.implementationJobId !== "string" ||
        (entry.completionEvidence.reviewJobId !== undefined && typeof entry.completionEvidence.reviewJobId !== "string"))) return false;
    if (typeof entry.updatedAt !== "string") return false;
    return true;
  });
}
