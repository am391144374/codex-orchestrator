import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

function assertIncludesAll(label, text, requiredSnippets) {
  for (const snippet of requiredSnippets) {
    assert.ok(
      text.includes(snippet),
      `${label} is missing required rule/token: ${JSON.stringify(snippet)}`
    );
  }
}

export function runConvergenceRuleTests() {
  const agentsPath = path.join(pluginRoot, "rules", "AGENTS.md");
  const skillPath = path.join(pluginRoot, "skills", "codex-orchestrator", "SKILL.md");

  const agents = readFileSync(agentsPath, "utf8");
  const skill = readFileSync(skillPath, "utf8");

  // AC-1: Stage A convergence rules in AGENTS.md
  assertIncludesAll("rules/AGENTS.md", agents, [
    "Plan Before Delegating",
    "Bounded Execution",
    "Evidence Over Speculation",
    "Human Review of Blocking Findings",
    "AGY first adjudicates them",
    "ask_question",
    "Decouple Review from Fix",
    "No Blind Reject",
    "Strict Stop Condition",
    "REPLAN_REQUIRED",
    "SCOPE_CHANGE_REQUIRED",
    "BLOCKED",
    "Supersedes",
    'target_type="custom"',
    "ACCEPT",
    "REJECT",
    "DEFER",
    "NEEDS_EVIDENCE",
  ]);

  // AC-2: Existing protocol, safety, idempotency, busy, unknown, wait, steer, reset rules preserved in AGENTS.md
  assertIncludesAll("rules/AGENTS.md", agents, [
    "codex-orchestrator",
    "context_files",
    "fullOutputPath",
    "codex_result(full=true)",
    "conversation_id",
    "job_id",
    "request_id",
    "THREAD_BUSY",
    "CONVERSATION_BUSY",
    "WORKSPACE_BUSY",
    "async: true",
    "waitCommand",
    "WaitMsBeforeAsync: 500",
    "NotificationTimeoutSeconds",
    "codex_steer",
    "DISPATCH_UNKNOWN",
    "Interrupt only on the user's request",
    "confirm_reset: true",
  ]);

  // AC-1: Stage A workflow, gates, and 3 templates in SKILL.md
  assertIncludesAll("skills/codex-orchestrator/SKILL.md", skill, [
    "Route by Risk",
    "If the user requires independent Review, run Steps 5 and 6 before delivery",
    "Verify Diff, Evidence & Bounded Custom Review",
    "When independent Review reports blocking findings, finish AGY's adjudication first",
    "invoke `ask_question` with structured approval options",
    "No blocking findings means no human review at this step",
    "After the user approves the adjudication, send Dev ONLY",
    "Human Approval of Blocker Decisions",
    "run Steps 1, 3–7",
    "Run full **Steps 1–7**",
    "## Optional Managed Tasks and Routing",
    "git status --porcelain",
    "Optional Read-Only Verification",
    "Supersedes",
    "COMPLETED | REPLAN_REQUIRED | SCOPE_CHANGE_REQUIRED | BLOCKED",
    "NOT_RUN",
    "2 valid fix attempts",
    ">3 unexpected files",
    "5 consecutive exploration commands",
    'target_type="custom"',
    "Self-Filter Before Reporting Any Blocker",
    "NO_VERIFIED_BLOCKERS | HAS_BLOCKERS | EVIDENCE_GAP",
    "No Blind Reject Gate",
    "NEEDS_EVIDENCE",
    "Targeted Fix Contract Template",
    "Never mention `REJECT`ed or `DEFER`red",
    "Completion Gates & Stop",
    "reviewEvidenceGap",
  ]);

  // AC-2: Existing protocol & recovery rules preserved in SKILL.md
  assertIncludesAll("skills/codex-orchestrator/SKILL.md", skill, [
    'action="enable"',
    "IDEMPOTENCY_CONFLICT",
    "waitCommand",
    "awaiting_interaction",
    "prompt with `ask_question` using the offered choices/decisions",
    "codex_reply",
    "availableDecisions",
    "THREAD_BUSY",
    "CONVERSATION_BUSY",
    "WORKSPACE_BUSY",
    "codex_steer",
    "DISPATCH_UNKNOWN",
    "confirm_reset=true",
    "codex_models",
    "codex_config",
    "fullOutputPath",
  ]);

  const verifyStart = skill.indexOf("5. **Verify Diff");
  const adjudicateStart = skill.indexOf("6. **Adjudicate Findings");
  const parseVerdict = skill.indexOf("Separate validity from blocking impact", adjudicateStart);
  const humanReview = skill.indexOf("**Human Review of Blocking Findings**", adjudicateStart);
  const dispatchFix = skill.indexOf("**Targeted Fix (Information Isolation)**", adjudicateStart);
  assert.ok(verifyStart >= 0 && verifyStart < adjudicateStart && adjudicateStart < parseVerdict &&
    parseVerdict < humanReview && humanReview < dispatchFix, "Human review must follow AGY adjudication and precede fix dispatch");
  assert.doesNotMatch(skill.slice(verifyStart, adjudicateStart), /human approval|human review/i);

  // Ensure deprecated/conflicting Stage 0 guidance is removed
  assert.ok(
    !skill.includes('target_type="uncommittedChanges"'),
    "SKILL.md should default to task-bound custom review rather than uncommittedChanges"
  );
  assert.ok(
    !skill.includes("break large tasks into 1–3 min milestones"),
    "SKILL.md should not force artificial 1-3 min turn splits"
  );

  console.log("SUITE 4 (Stage A Convergence Rule & Template Checks): PASS");
}

if (path.resolve(process.argv[1] || "") === path.resolve(fileURLToPath(import.meta.url))) {
  runConvergenceRuleTests();
}
