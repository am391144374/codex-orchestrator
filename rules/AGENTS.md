# Codex Orchestrator Rule

- Read the codex-orchestrator Skill before delegating analysis, implementation, or review through Codex. When delegation is active, route workspace edits through the Dev role and use the separate Review role for independent review.
- Pass the current `conversation_id` to scoped tools. Keep the `job_id` and `request_id` so retries and result reads refer to the original job.
- Follow `THREAD_BUSY`, `CONVERSATION_BUSY`, and `WORKSPACE_BUSY` in the owning Antigravity window with `codex_session(action="wait")` or `codex_result` (each conversation allows at most one active turn across roles at a time). Prefer `async: true` on `codex_turn`/`codex_review`/`codex_reply` and run the returned `waitCommand` in a background shell (`WaitMsBeforeAsync: 500`) to wake up on completion/interaction without polling. Use `codex_steer` only for an explicitly selected active turn. For uncertain dispatch, preserve the reservation and reconcile the original execution. A quiet wait slice calls for another wait.
- Interrupt only on the user's request and wait for terminal evidence. Reset requires the user's confirmation and `confirm_reset: true` for an idle binding.
