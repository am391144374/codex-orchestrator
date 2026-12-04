---
name: codex-orchestrator
description: Delegate implementation and review through persistent, role-isolated Codex App Server threads while Antigravity handles planning, decisions, and user interaction.
---

# Codex Orchestrator Workflow

Use the current Antigravity conversation ID explicitly in every scoped tool call. The host Hook can inject or correct it when the host provides it. If the ID is unavailable, obtain it from the host before making the call.

1. Enable delegation with `codex_session(conversation_id=..., action="enable", cwd=...)`. The workspace stays bound to this conversation.
2. Ask Dev to analyze the task incrementally. Describe any write limits in the prompt and keep the approved role permissions. Summarize the plan for the user and obtain confirmation for non-trivial implementation.
3. Submit approved implementation with `codex_turn(conversation_id=..., role="dev", request_id=..., context_files=[...], prompt=...)`. Keep the Dev thread warm by sending concise follow-ups.
4. Use `codex_review(conversation_id=..., request_id=..., target_type="uncommittedChanges")` for independent review. The Review thread has a separate role binding. Read `reviewText` and report any `reviewEvidenceGap` before treating the review as evidence.

## Keep Coordinator Thin & Protect Prompt Cache

- **Pass-by-reference (`context_files` & `fullOutputPath`)**: Pass relevant file paths in `context_files` instead of pasting large source files or logs into `prompt`, and ask Codex to return a concise structured summary (changed files, key decisions, verification results). If a response has `outputTruncated: true`, inspect `fullOutputPath` with ranged `read_file` or call `codex_result(..., full=true)` only when full text is needed.
- **Background wakeup without 300s chatter**: When launching `waitCommand` via background `run_command` (`WaitMsBeforeAsync: 500`), **do not set a short `NotificationTimeoutSeconds`** (omit it or use a long fallback such as `1800`). If a reminder fires while `wait-job` is still running, wait for it instead of calling `codex_result`.
- **Tiered relay for long tasks (>4–5 min)**: Prompt caches typically expire after ~3–5 minutes of inactivity. Either break large tasks into 1–3 min milestones on the same persistent Codex thread (keeping both sides warm), or delegate long Codex runs from heavy main sessions to a lightweight subagent (`invoke_subagent` with `Model: "flash"` or `"flash_lite"`, passing `conversation_id`, `cwd`, `request_id`, and `context_files`) so the main coordinator avoids full cold-start cache recomputation.

## Follow a job

Record `job_id` and the original `request_id`. Reuse the same request ID and payload for a retry. Use a new request ID for a new submission. A changed payload with an existing ID returns `IDEMPOTENCY_CONFLICT`.

Use an optional `request_id` on `codex_session` forks and attaches. Binding request IDs are scoped to the conversation across actions and roles. Retry with the same ID and arguments to join the active request or read its saved outcome after a restart. Use a new ID for a different binding operation.

- For `running` or `cancelling`, prefer zero-polling wakeup: pass `async: true` to `codex_turn`, `codex_review`, or `codex_reply` (or read `waitCommand` from any `running` response), launch the returned `waitCommand` via a background `run_command` (`WaitMsBeforeAsync: 500`), and end your turn to wake up automatically on completion or interaction. As a synchronous fallback when background shell execution is unavailable, call `codex_session(conversation_id=..., action="wait", job_id=...)` (wait slices default to 60 seconds and are capped at 90 seconds). Once the job settles, `codex_result(conversation_id=..., job_id=...)` reads the saved result repeatedly.
- For `awaiting_interaction`, present the exact command, requested grant, or question to the user. Send an exact offered decision with `codex_reply(conversation_id=..., interaction_id=..., response=...)`. For `command_approval`, pick an exact entry from `interaction.payload.availableDecisions` (some approvals only offer `accept`, `decline`, `cancel`, or a policy amendment rather than `acceptForSession`). User answers use `{ answers: { question_id: "chosen label" } }`. A permission grant uses `{ permissions: <subset of interaction.payload.permissions>, scope: "turn" | "session" }` (or `"decline"` / `"cancel"`). Elicitations use `"accept"` / `"decline"` / `"cancel"` or `{ action, content?, _meta? }`.
- `THREAD_BUSY`, `CONVERSATION_BUSY`, and `WORKSPACE_BUSY` identify a reservation (each conversation permits at most one active or reserved turn across roles at a time; wait for or reconcile the blocking `job_id` before starting another role such as Review). Return to the owning Antigravity window to follow or act on the blocking job. For a deliberate update to a steerable active turn, use `codex_steer(conversation_id=..., job_id=..., expected_turn_id=..., request_id=..., prompt=...)`. Resolve any outstanding interaction first.
- `DISPATCH_UNKNOWN` means execution may have started. Retain the original IDs, check the result, and reconcile the owning execution before submitting replacement work. A quiet slice warrants another wait. Interrupt only when the user asks to stop, then wait for authoritative terminal evidence.
- Reset only after the user confirms the intended idle binding change. Use `codex_session(conversation_id=..., action="reset", role=..., confirm_reset=true)`. An active or uncertain job blocks reset, attach, and fork. Preserve role settings and the canonical workspace when reusing a thread.

Use `codex_models` to discover models and `codex_config` to update defaults for new role bindings. Report the role, model, and saved result when they help the user verify the work.
