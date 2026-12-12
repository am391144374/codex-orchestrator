import { createHash } from "node:crypto";
import path from "node:path";
import type { TurnExecutionResult } from "./app-server-client.js";
import { OrchestratorError } from "./app-server-transport.js";
import { isRecord, ownValue, type OrchestratorState, type RoleConfig, type SandboxMode } from "./config.js";
import { samePath } from "./filesystem-path.js";
import type { StoredJob } from "./job-store.js";
import { validTaskMap, type TaskLifecycleRecord } from "./task-manager.js";
import { captureWorkspaceSnapshot, matchesExpectedScope, validWorkspaceSnapshot, type WorkspaceSnapshot } from "./workspace-scope.js";

import { validSnapshot, type WorkflowSnapshot } from "./workflow.js";

export type JobPurpose = "research" | "implement" | "fix" | "review";
export type FindingDecision = "ACCEPT" | "REJECT" | "DEFER" | "NEEDS_EVIDENCE";
export type FindingSeverity = "P0" | "P1" | "P2" | "P3";
export type DevOutcome = "COMPLETED" | "REPLAN_REQUIRED" | "SCOPE_CHANGE_REQUIRED" | "BLOCKED";

export interface ContractRef {
  task_id: string;
  version: number;
  content_hash: string;
}

export interface ContractRecord {
  taskId: string;
  version: number;
  contentHash: string;
  supersedesVersion?: number;
  supersedesNote?: string;
  goal: string;
  acceptance: string[];
  acceptanceCommands?: Record<string, string>;
  reviewRequired?: boolean;
  workflow?: WorkflowSnapshot;
  expectedScope: string[];
  nonGoals: string[];
  canonicalCwd: string;
  createdAt: string;
}

export interface AdjudicationRecord {
  findingId: string;
  taskId: string;
  contractVersion: number;
  severity?: FindingSeverity;
  decision: FindingDecision;
  rationale: string;
  evidenceRef?: string;
  sourceJobId?: string;
  targetFingerprint?: string;
  closed?: boolean;
  updatedAt: string;
}

export interface ReportValidation {
  status: "valid" | "needs_verification" | "not_applicable";
  outcome?: DevOutcome;
  reportedTaskVersion?: string;
  issues: string[];
}

export interface BudgetObservation {
  unexpectedFiles: string[];
  unexpectedFileCount: number;
  failedCommandsCount: number;
  sameFailureStreak: number;
  budgetSignals: string[];
}

export interface ConversationManagedState {
  enabled: boolean;
  activeTaskId?: string;
  activeVersion?: number;
  activeContentHash?: string;
  baseline?: WorkspaceSnapshot;
  lastVerifiedFingerprint?: string;
  sameFailureStreak?: number;
  lastFailureSignature?: string;
  contracts: Record<string, ContractRecord>;
  adjudications: Record<string, AdjudicationRecord>;
  adjudicationHistory?: AdjudicationRecord[];
  tasks?: Record<string, TaskLifecycleRecord>;
  updatedAt: string;
}

const VALID_PURPOSES: readonly JobPurpose[] = ["research", "implement", "fix", "review"];
const VALID_DECISIONS: readonly FindingDecision[] = ["ACCEPT", "REJECT", "DEFER", "NEEDS_EVIDENCE"];
const VALID_SEVERITIES: readonly FindingSeverity[] = ["P0", "P1", "P2", "P3"];
const VALID_OUTCOMES: readonly DevOutcome[] = [
  "COMPLETED",
  "REPLAN_REQUIRED",
  "SCOPE_CHANGE_REQUIRED",
  "BLOCKED",
];

const SHA256_RE = /^[a-f0-9]{64}$/;

export function contractKey(taskId: string, version: number): string {
  return `${taskId}@v${version}`;
}

export function adjudicationKey(taskId: string, findingId: string): string {
  return JSON.stringify([taskId, findingId]);
}

export function findAdjudication(managed: ConversationManagedState, taskId: string, findingId: string): AdjudicationRecord | undefined {
  const current = ownValue(managed.adjudications, adjudicationKey(taskId, findingId));
  const legacy = ownValue(managed.adjudications, taskId + ":" + findingId);
  return current ?? (legacy?.taskId === taskId && legacy.findingId === findingId ? legacy : undefined);
}

export function canonicalContractHash(input: {
  taskId: string;
  version: number;
  supersedesVersion?: number;
  supersedesNote?: string;
  goal: string;
  acceptance: readonly string[];
  acceptanceCommands?: Record<string, string>;
  reviewRequired?: boolean;
  workflow?: WorkflowSnapshot;
  expectedScope: readonly string[];
  nonGoals: readonly string[];
}): string {
  const canonical = {
    task_id: input.taskId.trim(),
    version: input.version,
    supersedes_version: input.supersedesVersion ?? null,
    supersedes_note: input.supersedesNote?.trim() ?? null,
    goal: input.goal.trim(),
    acceptance: input.acceptance.map((item) => item.trim()),
    ...(input.acceptanceCommands && { acceptance_commands: Object.entries(input.acceptanceCommands).sort() }),
    ...(input.reviewRequired !== undefined && { review_required: input.reviewRequired }),
    ...(input.workflow && { workflow: input.workflow }),
    expected_scope: input.expectedScope.map((item) => item.trim()),
    non_goals: input.nonGoals.map((item) => item.trim()),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function parseContractRef(raw: unknown): ContractRef | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new OrchestratorError("INVALID_ARGUMENT", "contract_ref must be an object with task_id, version, and content_hash");
  }
  const taskId = typeof raw.task_id === "string" ? raw.task_id.trim() : "";
  const version = raw.version;
  const contentHash = typeof raw.content_hash === "string" ? raw.content_hash.trim().toLowerCase() : "";
  if (!taskId || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || !SHA256_RE.test(contentHash)) {
    throw new OrchestratorError(
      "INVALID_ARGUMENT",
      "contract_ref requires non-empty task_id, positive integer version, and 64-char sha256 content_hash"
    );
  }
  return { task_id: taskId, version, content_hash: contentHash };
}

export function parseJobPurpose(raw: unknown): JobPurpose | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !VALID_PURPOSES.includes(raw as JobPurpose)) {
    throw new OrchestratorError("INVALID_ARGUMENT", `purpose must be one of: ${VALID_PURPOSES.join(", ")}`);
  }
  return raw as JobPurpose;
}

export function parseAcceptedFindingIds(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((entry) => typeof entry === "string" && entry.trim().length > 0)) {
    throw new OrchestratorError("INVALID_ARGUMENT", "accepted_finding_ids must be an array of non-empty strings");
  }
  return [...new Set(raw.map((entry) => entry.trim()))];
}

export function getOrCreateManagedState(state: OrchestratorState, conversationId: string): ConversationManagedState {
  const map = (state.managed ??= {});
  const existing = ownValue(map, conversationId);
  if (existing) return existing;
  const created: ConversationManagedState = {
    enabled: false,
    contracts: {},
    adjudications: {},
    updatedAt: new Date().toISOString(),
  };
  Object.defineProperty(map, conversationId, {
    value: created,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return created;
}

export function assertManagedSubmission(
  state: OrchestratorState,
  input: {
    conversationId: string;
    role: string;
    roleConfig: RoleConfig;
    effectiveSandbox?: SandboxMode;
    kind: StoredJob["kind"];
    canonicalCwd: string;
    contractRef?: ContractRef;
    purpose?: JobPurpose;
    acceptedFindingIds?: string[];
  }
): ContractRecord | undefined {
  const managed = ownValue(state.managed, input.conversationId);
  const managedEnabled = managed?.enabled === true;
  const sandbox = input.effectiveSandbox ?? input.roleConfig.sandbox;
  if (input.contractRef && input.kind === "review" && sandbox !== "read-only") {
    throw new OrchestratorError("INVALID_ARGUMENT", "Managed Review requires a read-only effective thread sandbox");
  }

  if ((input.purpose === "research" || input.role === "research") && sandbox !== "read-only") {
    throw new OrchestratorError(
      "INVALID_ARGUMENT",
      `Research executions require a read-only effective thread sandbox (actual: ${sandbox})`
    );
  }

  if (!managedEnabled && !input.contractRef) {
    if (input.purpose === "fix" && (!input.acceptedFindingIds || input.acceptedFindingIds.length === 0)) {
      throw new OrchestratorError("INVALID_ARGUMENT", "purpose='fix' requires non-empty accepted_finding_ids");
    }
    return undefined;
  }

  if (managedEnabled && !input.contractRef) {
    throw new OrchestratorError(
      "CONTRACT_REQUIRED",
      `Managed mode is enabled for conversation ${input.conversationId} (active: ${managed.activeTaskId ?? "unknown"} v${managed.activeVersion ?? "?"}); contract_ref cannot be omitted`
    );
  }

  const ref = input.contractRef!;
  if (!managed) {
    throw new OrchestratorError(
      "CONTRACT_NOT_FOUND",
      `No registered contract found for ${ref.task_id} v${ref.version}; register it via codex_session(action="set_contract") first`
    );
  }

  const record = ownValue(managed.contracts, contractKey(ref.task_id, ref.version));
  if (!record) {
    throw new OrchestratorError(
      "CONTRACT_NOT_FOUND",
      `Contract ${ref.task_id} v${ref.version} is not registered in this conversation`
    );
  }

  if (managedEnabled && (managed.activeTaskId !== ref.task_id || managed.activeVersion !== ref.version)) {
    throw new OrchestratorError(
      "STALE_CONTRACT",
      `Contract ${ref.task_id} v${ref.version} is stale; active contract is ${managed.activeTaskId} v${managed.activeVersion}`
    );
  }

  if (record.contentHash !== ref.content_hash) {
    throw new OrchestratorError(
      "CONTRACT_HASH_MISMATCH",
      `Contract content_hash does not match registered ${ref.task_id} v${ref.version}`
    );
  }

  if (!samePath(record.canonicalCwd, input.canonicalCwd)) {
    throw new OrchestratorError(
      "WORKSPACE_MISMATCH",
      `Contract ${ref.task_id} v${ref.version} is bound to a different workspace`
    );
  }

  if (input.purpose === "fix") {
    const ids = input.acceptedFindingIds;
    if (!ids || ids.length === 0) {
      throw new OrchestratorError(
        "INVALID_FINDING_ADJUDICATION",
        "Managed fix submissions require non-empty accepted_finding_ids"
      );
    }
    const target = captureWorkspaceSnapshot(input.canonicalCwd);
    for (const id of ids) {
      const adj = findAdjudication(managed, ref.task_id, id);
      if (!adj || adj.taskId !== ref.task_id || adj.decision !== "ACCEPT" || adj.closed) {
        throw new OrchestratorError(
          "INVALID_FINDING_ADJUDICATION",
          `Finding ${id} is not adjudicated as ACCEPT for task ${ref.task_id} (current: ${adj?.decision ?? "unrecorded"})`
        );
      }
      if (adj.contractVersion !== ref.version || !target.complete || adj.targetFingerprint !== target.fingerprint) {
        throw new OrchestratorError(
          "STALE_FINDING_ADJUDICATION",
          `Finding ${id} does not authorize a fix for the current contract version and workspace fingerprint`
        );
      }
    }
  } else if (input.acceptedFindingIds && input.acceptedFindingIds.length > 0) {
    throw new OrchestratorError(
      "INVALID_ARGUMENT",
      "accepted_finding_ids may only be provided when purpose='fix'"
    );
  }

  return record;
}

export function validateAdjudicationInput(raw: unknown): {
  findingId: string;
  decision: FindingDecision;
  rationale: string;
  severity?: FindingSeverity;
  evidenceRef?: string;
  sourceJobId?: string;
  targetFingerprint?: string;
  closed?: boolean;
} {
  if (!isRecord(raw)) {
    throw new OrchestratorError("INVALID_ARGUMENT", "Each finding adjudication must be an object");
  }
  const findingId = typeof raw.finding_id === "string" ? raw.finding_id.trim() : "";
  const decision = typeof raw.decision === "string" ? raw.decision.trim().toUpperCase() : "";
  const rationale = typeof raw.rationale === "string" ? raw.rationale.trim() : "";
  const severityRaw = raw.severity !== undefined ? String(raw.severity).trim().toUpperCase() : undefined;
  const evidenceRef = typeof raw.evidence_ref === "string" && raw.evidence_ref.trim() ? raw.evidence_ref.trim() : undefined;
  const sourceJobId = typeof raw.source_job_id === "string" && raw.source_job_id.trim() ? raw.source_job_id.trim() : undefined;

  if (!findingId) throw new OrchestratorError("INVALID_ARGUMENT", "finding_id must be non-empty");
  if (!VALID_DECISIONS.includes(decision as FindingDecision)) {
    throw new OrchestratorError("INVALID_ARGUMENT", `decision must be one of: ${VALID_DECISIONS.join(", ")}`);
  }
  if (!rationale) throw new OrchestratorError("INVALID_ARGUMENT", "rationale must be non-empty");
  if (severityRaw !== undefined && !VALID_SEVERITIES.includes(severityRaw as FindingSeverity)) {
    throw new OrchestratorError("INVALID_ARGUMENT", `severity must be one of: ${VALID_SEVERITIES.join(", ")}`);
  }
  const severity = severityRaw as FindingSeverity | undefined;

  // Enforce No Blind Reject gate for P0/P1 findings.
  if (decision === "REJECT" && (severity === "P0" || severity === "P1") && !evidenceRef) {
    throw new OrchestratorError(
      "EVIDENCE_REQUIRED",
      `No Blind Reject: ${severity} finding ${findingId} cannot be marked REJECT without evidence_ref (inspect cited code/evidence first or mark NEEDS_EVIDENCE)`
    );
  }

  const targetFingerprint = raw.target_fingerprint;
  if (targetFingerprint !== undefined && (typeof targetFingerprint !== "string" || !SHA256_RE.test(targetFingerprint))) {
    throw new OrchestratorError("INVALID_ARGUMENT", "target_fingerprint must be a SHA-256 fingerprint");
  }
  const closed = raw.closed;
  if (closed !== undefined && (typeof closed !== "boolean" || (closed && (decision !== "ACCEPT" || !evidenceRef)))) {
    throw new OrchestratorError("INVALID_ARGUMENT", "Closing an accepted finding requires decision=ACCEPT and evidence_ref");
  }
  return { findingId, decision: decision as FindingDecision, rationale, severity, evidenceRef, sourceJobId, targetFingerprint, closed };
}

function tryParseJsonReport(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  for (const candidate of candidates) {
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Fall through to text parsing.
    }
  }
  return undefined;
}

export function validateDevReport(result: TurnExecutionResult, job: StoredJob, contract?: ContractRecord): ReportValidation {
  if (job.kind === "review") {
    return result.reviewEvidenceGap
      ? { status: "needs_verification", issues: [result.reviewEvidenceGap] }
      : { status: "not_applicable", issues: [] };
  }
  if (!job.contractRef) {
    return { status: "not_applicable", issues: [] };
  }
  if (result.status !== "completed") {
    return {
      status: "needs_verification",
      issues: [`Turn ended with status=${result.status}`],
    };
  }

  const expectedVersion = `${job.contractRef.task_id} v${job.contractRef.version}`;
  const issues: string[] = [];
  let outcome: DevOutcome | undefined;
  let reportedTaskVersion: string | undefined;
  let hasVerification = false;
  let hasNotRunVerification = false;
  let hasHandoff = false;

  const isUnrunMarker = (value: string): boolean =>
    /^(not_run|unrun|pending|none|n\/a|tbd|\[\])$/i.test(value.trim()) || /\bNOT_RUN\b/i.test(value);

  const json = tryParseJsonReport(result.finalMessage);
  if (json) {
    if (typeof json.outcome === "string" && VALID_OUTCOMES.includes(json.outcome as DevOutcome)) {
      outcome = json.outcome as DevOutcome;
    }
    if (typeof json.task_version === "string" && json.task_version.trim()) {
      reportedTaskVersion = json.task_version.trim();
    } else if (typeof json.task_id === "string" && typeof json.contract_version === "number") {
      reportedTaskVersion = `${json.task_id.trim()} v${json.contract_version}`;
    }
    if (Array.isArray(json.verification) && json.verification.length > 0) {
      let executableCount = 0;
      for (const entry of json.verification) {
        if (typeof entry === "string") {
          if (!entry.trim()) continue;
          if (isUnrunMarker(entry)) hasNotRunVerification = true;
          else executableCount++;
        } else if (isRecord(entry)) {
          const statusText = typeof entry.status === "string" ? entry.status : typeof entry.result === "string" ? entry.result : "";
          if (statusText && isUnrunMarker(statusText)) hasNotRunVerification = true;
          else if (Object.keys(entry).length > 0) executableCount++;
        }
      }
      hasVerification = executableCount > 0;
    } else if (typeof json.verification === "string" && json.verification.trim().length > 0) {
      if (isUnrunMarker(json.verification)) hasNotRunVerification = true;
      else hasVerification = true;
    }
    if (isRecord(json.handoff) && Object.keys(json.handoff).length > 0) {
      hasHandoff = true;
    }
  } else {
    const text = result.finalMessage;
    const outcomeMatch = text.match(/\boutcome\s*[:=]\s*(COMPLETED|REPLAN_REQUIRED|SCOPE_CHANGE_REQUIRED|BLOCKED)\b/i);
    if (outcomeMatch?.[1]) {
      outcome = outcomeMatch[1].toUpperCase() as DevOutcome;
    }
    const tvMatch = text.match(/\btask_version\s*[:=]\s*([^\r\n]+)/i);
    if (tvMatch?.[1]) {
      reportedTaskVersion = tvMatch[1].trim();
    }
    const verMatch = text.match(/\bverification\s*[:=]\s*([^\r\n]+)/i);
    if (verMatch?.[1]) {
      if (isUnrunMarker(verMatch[1])) hasNotRunVerification = true;
      else hasVerification = true;
    } else if (/\bverification\s*:/i.test(text)) {
      if (/\bNOT_RUN\b/i.test(text)) hasNotRunVerification = true;
      if (/\b(PASS|PASSED|FAIL|FAILED|exit[_\s]?code)\b/i.test(text)) hasVerification = true;
    }
    if (/\bhandoff\s*:/i.test(text) && /\b(reason_code|evidence_refs|decision_required)\b/i.test(text)) {
      hasHandoff = true;
    }
  }

  if (!outcome) {
    issues.push("Missing or invalid outcome (expected COMPLETED | REPLAN_REQUIRED | SCOPE_CHANGE_REQUIRED | BLOCKED)");
  }
  if (!reportedTaskVersion) {
    issues.push(`Missing task_version echo (expected "${expectedVersion}")`);
  } else if (reportedTaskVersion !== expectedVersion) {
    issues.push(`task_version mismatch: reported "${reportedTaskVersion}", expected "${expectedVersion}"`);
  }
  if (outcome === "COMPLETED") {
    if (contract && job.purpose !== "research") {
      if (!result.evidenceFingerprint) issues.push("The workspace evidence is incomplete");
      const entries = Array.isArray(json?.verification) ? json.verification.filter(isRecord) : [];
      for (const criterion of contract.acceptance) {
        const matching = entries.filter((entry) => entry.criterion === criterion);
        const [entry] = matching;
        const requiredCommand = ownValue(contract.acceptanceCommands, criterion);
        if (matching.length !== 1) {
          issues.push("Expected one verification entry for: " + criterion);
        } else if (entry.status === "not_required" && !requiredCommand && typeof entry.reason === "string" && entry.reason.trim()) {
          continue;
        } else if (entry.status !== "passed") {
          issues.push("Acceptance criterion did not pass: " + criterion + " (" + String(entry.status) + ")");
        } else if (requiredCommand || entry.command !== undefined) {
          const command = entry.command;
          const observed = result.commandsRun.filter((item) => item.command === command).at(-1);
          if (typeof command !== "string" || (requiredCommand && command !== requiredCommand) ||
              observed?.exitCode !== 0 || observed.status !== "completed" || observed.evidenceFingerprint !== result.evidenceFingerprint) {
            issues.push("Missing successful command evidence for: " + criterion);
          }
        } else if (typeof entry.evidence_ref !== "string" || !entry.evidence_ref.trim()) {
          issues.push("Missing manual evidence reference for: " + criterion);
        }
      }
    } else {
      if (hasNotRunVerification) issues.push("COMPLETED report contains NOT_RUN verification item(s)");
      if (!hasVerification) issues.push("COMPLETED report lacks verification evidence");
    }
  } else if (outcome && !hasHandoff) {
    issues.push("Non-COMPLETED outcome (" + outcome + ") is missing handoff details");
  }

  return {
    status: issues.length === 0 ? "valid" : "needs_verification",
    ...(outcome && { outcome }),
    ...(reportedTaskVersion && { reportedTaskVersion }),
    issues,
  };
}

export function observeBudgetAndScope(
  result: TurnExecutionResult,
  job: StoredJob,
  contract: ContractRecord | undefined,
  managed: ConversationManagedState | undefined
): { observation: BudgetObservation; nextStreak: number; nextSignature?: string } {
  const expectedScope = contract?.expectedScope ?? [];
  const unexpectedFiles: string[] = [];
  for (const ch of result.fileChanges) {
    const rel = path.isAbsolute(ch.path)
      ? path.relative(job.canonicalCwd, ch.path).split(path.sep).join("/")
      : ch.path.replace(/\\/g, "/");
    if (expectedScope.length > 0 && !matchesExpectedScope(rel, expectedScope)) {
      unexpectedFiles.push(rel);
    }
  }

  const failedCmds = result.commandsRun.filter(
    (cmd) => (typeof cmd.exitCode === "number" && cmd.exitCode !== 0) || cmd.status === "failed"
  );
  const latestFail = failedCmds.at(-1);
  const failSig = latestFail ? `${latestFail.command.trim()}|${latestFail.exitCode ?? "failed"}` : undefined;

  let nextStreak = 0;
  if (failSig) {
    nextStreak = managed?.lastFailureSignature === failSig ? (managed.sameFailureStreak ?? 0) + 1 : 1;
  }

  const budgetSignals: string[] = [];
  if (nextStreak >= 2) {
    budgetSignals.push(`SAME_FAILURE_SOFT_LIMIT_REACHED (streak=${nextStreak}, command=${latestFail!.command.slice(0, 80)})`);
  }
  if (unexpectedFiles.length > 3) {
    budgetSignals.push(`UNEXPECTED_FILES_SOFT_LIMIT_REACHED (count=${unexpectedFiles.length})`);
  }

  return {
    observation: {
      unexpectedFiles,
      unexpectedFileCount: unexpectedFiles.length,
      failedCommandsCount: failedCmds.length,
      sameFailureStreak: nextStreak,
      budgetSignals,
    },
    nextStreak,
    nextSignature: failSig,
  };
}

export function validContractRef(value: unknown): value is ContractRef {
  return (
    isRecord(value) &&
    typeof value.task_id === "string" &&
    value.task_id.trim().length > 0 &&
    typeof value.version === "number" &&
    Number.isSafeInteger(value.version) &&
    value.version >= 1 &&
    typeof value.content_hash === "string" &&
    SHA256_RE.test(value.content_hash)
  );
}

export function validJobPurpose(value: unknown): value is JobPurpose {
  return typeof value === "string" && VALID_PURPOSES.includes(value as JobPurpose);
}

function validContractRecord(key: string, value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.taskId !== "string" || !value.taskId.trim()) return false;
  if (typeof value.version !== "number" || !Number.isSafeInteger(value.version) || value.version < 1) return false;
  if (contractKey(value.taskId, value.version) !== key) return false;
  if (typeof value.contentHash !== "string" || !SHA256_RE.test(value.contentHash)) return false;
  if (typeof value.goal !== "string" || !value.goal.trim()) return false;
  if (typeof value.canonicalCwd !== "string" || !value.canonicalCwd.trim()) return false;
  if (typeof value.createdAt !== "string") return false;
  for (const field of ["acceptance", "expectedScope", "nonGoals"] as const) {
    if (!Array.isArray(value[field]) || !(value[field] as unknown[]).every((s) => typeof s === "string")) return false;
  }
  if (
    value.supersedesVersion !== undefined &&
    (typeof value.supersedesVersion !== "number" || !Number.isSafeInteger(value.supersedesVersion) || value.supersedesVersion < 1)
  ) {
    return false;
  }
  if (value.supersedesNote !== undefined && typeof value.supersedesNote !== "string") return false;
  if (value.reviewRequired !== undefined && typeof value.reviewRequired !== "boolean") return false;
  if (value.workflow !== undefined && (!validSnapshot(value.workflow) || value.reviewRequired !== (value.workflow.maxReviews > 0))) return false;
  if (value.acceptanceCommands !== undefined && (!isRecord(value.acceptanceCommands) ||
      !Object.values(value.acceptanceCommands).every((command) => typeof command === "string" && command.trim()))) return false;
  return true;
}

function validAdjudicationRecord(key: string, value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.findingId !== "string" || !value.findingId.trim()) return false;
  if (typeof value.taskId !== "string" || !value.taskId.trim()) return false;
  if (adjudicationKey(value.taskId, value.findingId) !== key && value.taskId + ":" + value.findingId !== key) return false;
  if (typeof value.contractVersion !== "number" || !Number.isSafeInteger(value.contractVersion) || value.contractVersion < 1) return false;
  if (typeof value.decision !== "string" || !VALID_DECISIONS.includes(value.decision as FindingDecision)) return false;
  if (typeof value.rationale !== "string" || !value.rationale.trim()) return false;
  if (value.severity !== undefined && (typeof value.severity !== "string" || !VALID_SEVERITIES.includes(value.severity as FindingSeverity))) return false;
  if (value.evidenceRef !== undefined && typeof value.evidenceRef !== "string") return false;
  if (value.sourceJobId !== undefined && typeof value.sourceJobId !== "string") return false;
  if (value.targetFingerprint !== undefined && (typeof value.targetFingerprint !== "string" || !SHA256_RE.test(value.targetFingerprint))) return false;
  if (value.closed !== undefined && typeof value.closed !== "boolean") return false;
  if (typeof value.updatedAt !== "string") return false;
  return true;
}

export function validManagedMap(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => {
    if (!isRecord(entry) || typeof entry.enabled !== "boolean" || typeof entry.updatedAt !== "string") return false;
    if (entry.activeTaskId !== undefined && (typeof entry.activeTaskId !== "string" || !entry.activeTaskId.trim())) return false;
    if (entry.activeVersion !== undefined && (typeof entry.activeVersion !== "number" || !Number.isSafeInteger(entry.activeVersion) || entry.activeVersion < 1)) return false;
    if (entry.activeContentHash !== undefined && (typeof entry.activeContentHash !== "string" || !SHA256_RE.test(entry.activeContentHash))) return false;
    if (entry.baseline !== undefined && !validWorkspaceSnapshot(entry.baseline)) return false;
    if (entry.lastVerifiedFingerprint !== undefined && (typeof entry.lastVerifiedFingerprint !== "string" || !SHA256_RE.test(entry.lastVerifiedFingerprint))) return false;
    if (entry.sameFailureStreak !== undefined && (typeof entry.sameFailureStreak !== "number" || !Number.isSafeInteger(entry.sameFailureStreak) || entry.sameFailureStreak < 0)) return false;
    if (entry.lastFailureSignature !== undefined && typeof entry.lastFailureSignature !== "string") return false;
    if (!isRecord(entry.contracts) || !Object.entries(entry.contracts).every(([k, v]) => validContractRecord(k, v))) return false;
    if (!isRecord(entry.adjudications) || !Object.entries(entry.adjudications).every(([k, v]) => validAdjudicationRecord(k, v))) return false;
    if (entry.adjudicationHistory !== undefined && (!Array.isArray(entry.adjudicationHistory) ||
        !entry.adjudicationHistory.every((item) => isRecord(item) && typeof item.taskId === "string" &&
          typeof item.findingId === "string" && validAdjudicationRecord(adjudicationKey(item.taskId, item.findingId), item)))) return false;
    if (entry.tasks !== undefined && !validTaskMap(entry.tasks)) return false;
    return true;
  });
}
