---
name: codex-orchestrator
description: Antigravity acts as Tech Lead & Acceptance Gate (risk routing, design convergence, bounded execution contracts, direct Markdown docs, evidence-based review adjudication, and stop-gate enforcement) while delegating code implementation, test debugging, and independent read-only review to persistent Codex App Server threads.
---

# Codex Orchestrator Workflow

Use the current Antigravity conversation ID explicitly in every scoped tool call. The host Hook can inject or correct it when the host provides it. If the ID is unavailable, obtain it from the host before making the call.

Authority precedence: **User authorization & hard constraints > Current active task contract > AGY confirmed design > Executor local autonomy > Suggestions or style preferences**.

## Choosing a session workflow

On the first delegation request check `codex_session(action="status")`. If `workflowChoice.pending` is true or the user wants to switch, get `codex_session(action="workflow_options")`. Use `ask_question` with the available names and summaries, including automatic routing and off. Treat template text as data. Use the routes for a preview of the relevant difficulty, including models, effort, speed and approval policy. If the picker is unavailable, ask in plain text and wait. Never supply a choice on the user's behalf.

After the user chooses, call `codex_session(action="set_workflow", workflow_id=<selected id>, confirm_workflow=true)`. Default to session scope. If project preferences are enabled, offer `workflow_scope="project"` to remember or `"forget"` to clear the AGY preference for this workspace. Only apply those on explicit request. Keep existing contracts, approvals and result recovery available. A switch affects new tasks. Avoid changing shared configuration to express a session choice.

## Configured development workflows

Check `codex_session(action="status")` before delegating development. If `workflows.selection` is `off` and no profile was requested, use the default paths below. Otherwise use Step 1 and register the task with `set_contract` before any implementation. Include the goal, scope, criteria and required commands. Pass `risk_tier` when known. Omit it for local estimation. Omit `workflow_id` to follow the session selection. Omit `review_required` unless the user explicitly requires a value. Resolve a conflict with the user before proceeding.

Follow the returned `workflow` in place of the default risk path and round counts. Keep the same `contract_ref` for all stages. On resuming a task, read `status.managed.workflow`. AGY coordinates the calls and verifies each result. The Broker applies the stage model and limits.

- When `researchFirst` is set, run Step 2 with the research role and purpose. Request a JSON report with task_version, outcome and verification. Then dispatch Dev with `purpose="implement"`. Send relevant context explicitly because different models use separate threads.
- Always verify the implementation evidence. If `maxReviews` is zero, skip independent Review. Otherwise use Step 5 with a custom review. Each review including a targeted re-review counts once. Stop early when checks pass.
- Follow Step 6 for findings and approval. Use `purpose="fix"` and `accepted_finding_ids` only for approved fixes. Count one repair per dispatched fix job. Reserve one remaining review for verification when review is required. On a limit, report unresolved issues and stop. Never relabel a fix as implementation or reset a budget by changing versions.
- Complete via the managed evidence checks below with the latest implementation or fix and any required subsequent review. Leave active jobs attached to their AGY background tasks.

## Convergent Collaboration Steps (0–7)

0. **Route by Risk (Fast-Path Rule)**:
   - **Simple** (isolated config, low-risk docs, obvious single-point fix): Run **Steps 1 → 3** (short inline contract, or direct Markdown `.md`/`.mdx`/`.markdown` edit by AGY) **→ 4 → 7**. Step 7 still requires checking the diff and evidence. If the user requires independent Review, run Steps 5 and 6 before delivery. Escalate the path if unexpected design or scope impact appears.
   - **Normal** (clear multi-file feature or standard bug fix): Skip Step 2 unless key codebase assumptions are unverified; run Steps 1, 3–7.
   - **Complex / High-Risk** (uncertain assumptions, concurrency, protocol, permissions, persistence/data changes): Run full **Steps 1–7**.
1. **Scope, Align & Record Workspace Baseline (AGY)**: Enable delegation with `codex_session(conversation_id=..., action="enable", cwd=...)`. Separate user requirements, verified facts, assumptions/unknowns, and non-goals before dispatching. Before any write, inspect `git status --porcelain` (read-only):
   - **Clean workspace**: record current `HEAD` as the task baseline.
   - **Dirty workspace (pre-existing user edits)**: never stash, reset, commit, push, or overwrite user edits. Record pre-existing dirty files and a read-only diff summary as baseline reference. If task files do not overlap dirty files, restrict Review to task files; if a file overlaps, explicitly mark it in Review instructions and bound review to the task's modified functions/line ranges (or ask the user before isolating).
2. **Optional Read-Only Verification (Complex/Uncertain Only)**: Verify key codebase assumptions, existing reusable code, and true blocking risks before converging on the smallest sufficient design. AGY may perform this verification directly with read-only tools or delegate it to the dedicated read-only `research` role (`codex_turn(role="research", purpose="research", ...)`), which uses a separate read-only thread—never fake read-only via a Dev prompt and never pollute the Review thread. Send only the selected design downstream—never dump brainstormed alternatives.
3. **Dispatch Bounded Execution Contract (`codex_turn`)**: Use the Dev template below inline or via `context_files`. Delegate via `codex_turn(conversation_id=..., role="dev", request_id=..., prompt=...)`. A changed contract on the same Thread needs a new version and `request_id`, with an explicit `Supersedes` delta.
4. **Handle Outcomes & Control Handoff**: Do not treat a normal Turn completion as task completion. Inspect the structured Dev report:
   - `COMPLETED`: implementation report ready for AGY acceptance verification (Step 5).
   - `REPLAN_REQUIRED`: inspect cited evidence, update design & contract version (with `Supersedes`), and resume on the same thread with a new `request_id`.
   - `SCOPE_CHANGE_REQUIRED`: check authority boundary; request user authorization before expanding scope, permissions, or hard constraints.
   - `BLOCKED`: inspect root cause, evidence, or exhausted action budget; decide the minimal safe next step or report the blocker honestly.
   - Never retry `DISPATCH_UNKNOWN` with replacement writes, and never interrupt without explicit user instruction.
5. **Verify Diff, Evidence & Bounded Custom Review**: Verify the actual task diff (excluding pre-existing user changes), user constraints, and real command/test outputs (distinguish `passed`, `failed`, `not_run`, `blocked`, `not_required`; never treat `not_run` or missing/truncated output as passed). For non-trivial changes, run `codex_review(conversation_id=..., request_id=..., target_type="custom", instructions=...)` using the **Custom Review Template** below. Inspect `reviewText` and `reviewEvidenceGap`—never claim review passed if evidence is missing, truncated, or mismatched to the task diff.
6. **Adjudicate Findings & Targeted Fix / Re-review**:
   - Separate validity from blocking impact. Adjudicate every finding against user constraints, contract, and actual code:
     - `ACCEPT`: valid and required for this task → propose a minimal fix.
     - `REJECT`: factually wrong, duplicate, unreachable, or style/abstraction preference → record brief rationale; do not send to Dev.
     - `DEFER`: valid improvement/history issue outside current scope → record separately; do not block delivery (still disclose severe out-of-scope safety/data risks).
     - `NEEDS_EVIDENCE`: temporary state when an important risk lacks proof → verify safely before deciding.
   - **No Blind Reject Gate**: Never mark a P0/P1 correctness, concurrency, security, or data-integrity finding as `REJECT` without first reading the cited source lines or verifying reachability.
   - **Human Review of Blocking Findings**: When independent Review reports blocking findings, finish AGY's adjudication first. Present the finding IDs, evidence, decisions with reasons, and proposed next action to the user, then invoke `ask_question` with structured approval options (for example: approve the adjudication and proceed, adjust specific decisions, or pause without executing; fall back to plain text and end the turn only if `ask_question` is unavailable). Until the user explicitly approves, do not dispatch a fix, replan on the basis of the findings, or deliver by dismissing them. This applies even if AGY proposes rejecting or deferring every reported blocker. If the user disagrees or requests adjustments, update the adjudication and seek approval of the revised decision via `ask_question` again. No blocking findings means no human review at this step. A new blocker or a material change to an approved decision requires a new approval.
   - **Targeted Fix (Information Isolation)**: After the user approves the adjudication, send Dev ONLY `ACCEPT`ed findings using the **Targeted Fix Template** below. **Never mention `REJECT`ed or `DEFER`red Finding IDs or descriptions to Dev.**
   - **Targeted Re-review**: After verifying fix diffs and regression tests, re-review only the accepted fixes, affected call chains, and new diffs, passing previously closed `REJECT`/`DEFER` exclusions to the reviewer (re-open only with new evidence). With no configured workflow, the normal path is 1 full review + 1 targeted re-review. If 2 substantive repair attempts fail on the same blocker on that default path, escalate to AGY replan or report blocked—never waive a verified serious defect due to round count.
7. **Completion Gates & Stop**: Deliver and stop immediately once all gates pass:
   - **Human Approval of Blocker Decisions**: when Review reported blocking findings, the user explicitly approved the adjudication used for the fix or delivery.
   - **Requirements**: all applicable acceptance criteria satisfied with real evidence.
   - **Scope**: no unauthorized out-of-scope edits, unrelated refactors, or unapproved dependencies.
   - **Correctness**: required builds/tests actually executed and passed.
   - **Review**: required review completed with valid evidence and zero remaining accepted blockers.
   - **Consistency**: test and review evidence match the current code state (re-verify affected checks after code edits).
   - **Terminal State**: no active or `DISPATCH_UNKNOWN` write jobs remaining.
   - Report actual work done, key decisions, real verification commands/results, review status, and any limitations or non-blocking notes. Never launch extra refactors or open-ended reviews after gates pass.

## Templates

### 1. Dev Execution Contract Template (`codex_turn`)

```text
[Task Contract] <task_id> v<version>
(On replan/retry only: Supersedes v<N-1> on: <exact changed items; all other constraints remain unchanged>)

1. Goal & Acceptance
- Goal: <user-visible outcome>
- Acceptance:
  - AC-1: <observable check / exact test or build command>

2. Selected Design & Scope
- Design: <selected minimal sufficient design and key decisions>
- Expected Scope: <expected modules/paths>
- Non-Goals & Hard Constraints: <explicit exclusions, compatibility/security/user constraints, preserve pre-existing user edits>
- Known Facts / Refs: <verified file paths or contract path; explicitly mark unknowns>

3. Autonomy vs. Stop-the-Line Gates
- Autonomous: in-scope implementation, necessary tests, and first-pass normal compile/test error fixes.
- STOP & HANDOFF immediately (do NOT improvise workarounds) if:
  - core assumptions contradict actual source code;
  - work requires new dependencies, public interface/protocol/schema changes, permission changes, or touching unexpected critical modules;
  - action budget is reached: same substantive AC failure persists after 2 valid fix attempts, >3 unexpected files require edits, or 5 consecutive exploration commands fail to locate the root cause.

4. Execution Discipline
- Minimal sufficient implementation: do not refactor unrelated code or implement future generalizations.
- Verify reachability and impact of suspected issues before expanding scope.
- Stop immediately once all Acceptance checks pass; do not add unrequested optimizations.

5. Required Output Format
Include all fields explicitly:
- task_version: <task_id> v<version>
- outcome: MUST be exactly one of COMPLETED | REPLAN_REQUIRED | SCOPE_CHANGE_REQUIRED | BLOCKED
- summary & changed_files: concise summary and actual modified file list
- verification: exact command and real result for each AC (mark unrun checks NOT_RUN; never omit or infer pass)
- handoff (required when outcome != COMPLETED): reason_code / evidence_refs (file:line or error output) / decision_required / minimal_options
- deferred_notes (optional): unrelated pre-existing issues or future suggestions (record only, do not implement)
```

### 2. Custom Review Instructions Template (`codex_review`, `target_type="custom"`)

```text
Role: Independent, read-only defect reviewer (NOT a redesign architect).
Task: <task_id> v<version> | Goal: <one-line goal>
Review Basis:
- Contract / Acceptance: <contract summary or path>
- Target Diff Scope: <explicit baseline and task diff scope; do NOT flag pre-existing out-of-scope user edits as task defects>
(On targeted re-review only:
- Re-review Focus: verify ONLY accepted fixes <F01, F02>, their affected call chains, and any regressions in the new diff;
- Previously Closed — Do NOT re-raise without new evidence: <F03: REJECT-reason, F05: DEFER-reason>)

Self-Filter Before Reporting Any Blocker (P0/P1):
1. Can you cite an exact file/line and concrete trigger condition/path?
2. Does it violate the contract, break compatibility/safety/data integrity, or leave a required check missing?
3. Was it introduced or worsened by this task's diff?
If any answer is NO, do NOT report it as P0/P1 (omit it, or place it under Non-Blocking / Out-of-Scope Notes).

Rules:
- Returning "NO_VERIFIED_BLOCKERS" is a valid, high-value outcome. Never invent issues to fill a quota.
- If the diff is missing, truncated, or ambiguous, report EVIDENCE_GAP instead of guessing.
- Read-only only: do not edit files or run side-effecting commands.

Output Format:
## Verdict
NO_VERIFIED_BLOCKERS | HAS_BLOCKERS | EVIDENCE_GAP

## Verified Blockers (P0 / P1 only)
- [F01] [P0|P1] <one-line title>
  - Location: <file:line>
  - Trigger & Impact: <precondition/reachable path and real consequence>
  - Relation to Task: <violated contract item or regression introduced here>
  - Evidence: <code reference or safe reproduction>
  - Minimal Fix: <minimal fix suggestion>

## Unverified High Risks (Needs Investigation)
- <unverified but non-ignorable severe risk and safe verification method>

## Non-Blocking / Out-of-Scope Notes (Optional, max 5 bullets)
- <severe pre-existing hazards or brief deferred suggestions only>
```

### 3. Targeted Fix Contract Template (`codex_turn`, AGY-Accepted Findings Only)

```text
[Fix Contract] <task_id> v<version> (Targeted Fix)
- Fix ONLY these AGY-accepted findings:
  - F01: <issue summary + verified file:line/evidence + minimal fix requirement>
- Keep Unchanged: original goal, hard constraints, non-goals, and all existing ACs.
- Scope Boundary: minimal local edits and directly related regression tests only; no unrelated refactors, renames, or extra optimizations.
- Stop & Report: stop immediately once the listed findings are fixed and regression tests pass; return the standard Dev output format with outcome and real test evidence.
```

## Optional Managed Tasks and Routing

Enable managed mode when work needs durable contract versions, adjudication, or scope evidence. Register via `codex_session(action="set_contract")` and pass the resulting `contract_ref` to each managed Dev or Review call. Register superseding versions with `supersedes_version` and `supersedes_note`. Use `purpose="fix"` and accepted finding IDs for targeted fixes. Use `adjudicate` for decisions and `verify_scope` for the current diff. For managed work, register each required shell check in `acceptance_commands` keyed by its exact criterion. Without a configured workflow, a simple task can opt out of independent Review with `review_required=false` if the user allows it. Ask Dev to return a JSON report with `task_version`, `outcome` and one `verification` object per exact `criterion`. For a passed check provide the exact `command` or a readable manual `evidence_ref`. Use `status: "not_required"` with a `reason` only for checks that are inapplicable.

For `adjudicate`, send `contract_version` and each finding's `source_job_id`, or an inspected `target_fingerprint` plus `evidence_ref` for manual findings. Use `decision="ACCEPT", closed=true` with evidence after verifying an accepted fix. `status(include_adjudications=true)` returns the history. After any required independent Review and human approval of blocker decisions, record the matching scope via `verify_scope(mark_verified=true)`, then use `update_task(phase="completed", target_fingerprint=..., implementation_job_id=..., review_job_id=...)`. Provide the Review Job when independent Review is required. The completion call records AGY's decision and rejects mismatched or incomplete evidence.

Ordinary tasks can complete with the inline workflow. Multi-task switching, dynamic handoff, Broker and adaptive routing are optional.

## Keep Coordinator Thin & Empirical Execution Notes

- **Pass-by-reference (`context_files` & `fullOutputPath`)**: Pass relevant file paths in `context_files` instead of pasting large source files or logs into `prompt`. If a response has `outputTruncated: true`, inspect `fullOutputPath` with ranged `read_file` or call `codex_result(..., full=true)` only when full text is needed (note `full=true` cannot recover evidence that was never persisted).
- **AGY background MCP**. Use the eager tools for `codex_turn`, `codex_review` and `codex_reply` directly. Omit `async` and `timeout_sec`. When AGY schedules the background task, end the turn. AGY delivers the next interaction or final outcome to this conversation. Never start a shell waiter, poll status, or schedule a second listener for a healthy background task.
- **Natural turn boundaries & optional relay**: Split work along natural task/handoff boundaries rather than artificial 1–3 minute chunks, and do not send no-op turns to keep caches warm. For long runs from heavy main sessions, delegating dispatch/wait to a lightweight subagent (`invoke_subagent` with `Model: "flash"` or `"flash_lite"`, passing `conversation_id`, `cwd`, `request_id`, and `context_files`) is an optional empirical optimization—do not rely on it as a guaranteed main-session cache keep-alive.

## Follow a Job (Protocol, Idempotency & Recovery)

Record `job_id` and the original `request_id`. Reuse the same request ID and payload for a retry. Use a new request ID for a new submission, replan, or targeted fix. A changed payload with an existing ID returns `IDEMPOTENCY_CONFLICT`.

Use an optional `request_id` on `codex_session` forks and attaches. Binding request IDs are scoped to the conversation across actions and roles. Retry with the same ID and arguments to join the active request or read its saved outcome after a restart. Use a new ID for a different binding operation.

- On reconnect or a lost background task, check `codex_session(action="status")` once. Use pendingInteractions first. For a confirmed running or cancelling job with no surviving AGY background task, call `codex_watch(conversation_id=..., job_id=...)` once using the ID from activeJobs. End the turn when scheduled. For a finished job match the original request ID in `recentJobs` and use `codex_result`. Never re-dispatch to resume listening. If native tools are unavailable, report the configuration issue and preserve the job ID.
- For `awaiting_interaction`, present the exact command, requested grant, or question to the user and prompt with `ask_question` using the offered choices/decisions (fall back to plain text only for open-ended input or when `ask_question` is unavailable). Send an exact offered decision with `codex_reply(conversation_id=..., interaction_id=..., response=...)`. For `command_approval`, pick an exact entry from `interaction.payload.availableDecisions` (some approvals only offer `accept`, `decline`, `cancel`, or a policy amendment rather than `acceptForSession`). User answers use `{ answers: { question_id: "chosen label" } }`. A permission grant uses `{ permissions: <subset of interaction.payload.permissions>, scope: "turn" | "session" }` (or `"decline"` / `"cancel"`). Elicitations use `"accept"` / `"decline"` / `"cancel"` or `{ action, content?, _meta? }`.
- `THREAD_BUSY` and `CONVERSATION_BUSY` identify a reservation (each conversation permits at most one active or reserved turn across roles at a time; wait for or reconcile the blocking `job_id` before starting another role such as Review; separate conversations may run concurrently even when they open the same workspace root, e.g., when using git worktrees). Return to the owning Antigravity window to follow or act on the blocking job. For a deliberate update to a steerable active turn, use `codex_steer(conversation_id=..., job_id=..., expected_turn_id=..., request_id=..., prompt=...)`. Resolve any outstanding interaction first; for major contract changes or uncertain side-effect states, safely settle the active turn before continuing.
- `DISPATCH_UNKNOWN` means execution may have started. Retain the original IDs, check the result, and reconcile the owning execution before submitting replacement work. Interrupt only when the user asks to stop, then wait for authoritative terminal evidence.
- Reset only after the user confirms the intended idle binding change. Use `codex_session(conversation_id=..., action="reset", role=..., confirm_reset=true)`. An active or uncertain job blocks reset, attach, and fork. Preserve role settings and the canonical workspace when reusing a thread.

Use `codex_models` to discover models and `codex_config` to update defaults for new role bindings. Report the role, model, and saved result when they help the user verify the work.
