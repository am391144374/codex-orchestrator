---
name: codex-orchestrator
description: >-
  Orchestrate code analysis, implementation, and code review through persistent
  Codex app-server role threads while keeping Antigravity as the single user-facing
  planner and gateway. Use when the user asks to enable Codex mode, develop/analyze/review
  with Codex, manage Codex role models, or resume a bound Codex session.
---

# Codex Orchestrator Workflow

Use Antigravity as the **sole user-facing planner & conversation gateway**, and delegate code analysis, editing, command execution, and code review to persistent role-isolated Codex `app-server` threads.

## 1. Activation & Session Consistency

- To enable Codex delegation for this conversation (or permanently for a workspace):
  - Per conversation: call `codex_session(action="enable", cwd="<workspace_root>")`
  - Per workspace: call `codex_config(action="add_workspace", workspace="<workspace_root>")`
  - Global default: call `codex_config(action="set_default_enabled", default_enabled=true)`
- The `PreToolUse` hook automatically injects the real `conversation_id` into all Codex MCP calls, and blocks direct writes to workspace files while Codex mode is enabled.
- **Role isolation (critical for prompt cache)**:
  - `dev` role (default model `gpt-6.2-sol`, `danger-full-access`): handles codebase analysis, implementation, tests, and fixes on its own persistent `threadId`.
  - `review` role (default model `gpt-6.2-astra`, `read-only`): handles code review via `codex_review` or `codex_turn(role="review")` on its own separate `threadId`.
  - **Never switch models mid-thread.** Each role owns its own Thread so KV/Prompt Cache prefixes remain intact.

## 2. Standard 4-Stage Execution Loop

1. **Clarify & Enable**: Clarify ambiguous requirements with the user. Ensure Codex mode is enabled for the conversation if the user wants Codex delegation.
2. **Analyze via Codex (`dev`)**: Send a read-only analysis prompt to `codex_turn(role="dev", prompt="Analyze ... Do NOT modify any files in this turn.")`.
3. **Align Plan with User**: Summarize Codex's findings into a clear plan for the user. Wait for user confirmation before implementing non-trivial changes.
4. **Implement (`dev`) & Review (`review`)**:
   - Send incremental execution instructions via `codex_turn(role="dev", prompt=...)`.
   - When implementation finishes, run `codex_review(target_type="uncommittedChanges")` (uses the `review` role model) to perform independent verification.
   - If review finds issues, pass concise review findings back to `codex_turn(role="dev", prompt=...)` to fix on the warm `dev` thread.

## 3. Prompt-Cache Hygiene Rules

- **Append-only incremental prompts**: Do NOT re-paste long prior plans, file contents, or earlier summaries into subsequent `codex_turn` calls on the same Thread. Refer incrementally (e.g., `"Proceed with Step 2 of the approved plan"` or `"Fix the 2 review findings: ..."`).
- **Keep parameters locked per Thread**: Do not change sandbox, approval policy, or model mid-task on an active Thread.
- **Start fresh only when switching unrelated tasks**: Call `codex_session(action="reset", role="dev")` between unrelated large tasks to avoid premature context compaction.
- **Never `reset` on upstream stalls/timeouts without user confirmation**: If a turn produces no output (`status: "running"`, `usage: null`, empty `recentProgress`), call `codex_session(action="interrupt", role=...)` and report the stall to the user rather than calling `reset` and discarding the warm prompt-cache Thread.
- **Re-attaching an existing local Thread**: Use `codex_session(action="attach", role="dev", thread_id="<existing_thread_id>")` to bind an existing persisted local Codex Thread to the current conversation without losing its history/cache.
- **Report cache telemetry every turn**: Always mention the Codex `role`, `model`, `threadId`, and `usage.cacheHitRatePct` (`cachedInputTokens / inputTokens`) returned by `codex_turn` / `codex_review`.

## 4. Handling Paused Interactions (`status: "awaiting_interaction"`)

When Codex pauses mid-turn, `codex_turn` returns `status: "awaiting_interaction"` with `interaction.interactionId`, `interaction.kind`, and `interaction.payload`:

- **`kind === "user_input"` (e.g. Plan A vs Plan B choice from Codex)**:
  - Present the questions and options cleanly to the user using `ask_question` (or plain text if open-ended).
  - Once the user chooses, call `codex_reply(interaction_id=..., response={ answers: { "<question_id>": "<chosen_label>" } })` so Codex resumes the **exact same turn in place** with zero cache loss.
- **`kind === "command_approval"` / `"file_approval"` / `"permissions_approval"`**:
  - Safe non-high-risk commands are auto-approved by the bridge. Only high-risk commands (or extra permission requests) surface here.
  - Show the exact command/cwd/reason to the user and ask for confirmation, then call `codex_reply(interaction_id=..., response="accept")` (or `"acceptForSession"`, `"decline"`, `"cancel"`).
- **`status === "running"` (long-running turn slice)**:
  - Each wait slice defaults to `60s` and is hard-capped at `90s` by the bridge (never pass `timeout_sec > 90`, to stay well below Antigravity's 3m0s MCP tool deadline).
  - Codex continues executing uninterrupted in the background when a slice returns `status: "running"`.
  - Report brief `recentProgress` if helpful and call `codex_session(action="wait", role=...)` to collect the next slice or final result (for very heavy builds/compiles, you may optionally set a 30–60s `schedule` timer before calling `wait`). Even if Codex finishes between slices, the next `codex_session(action="wait")` returns the completed result immediately without losing state.
  - Call `codex_session(action="interrupt", role=...)` only if the user asks to stop.

## 5. Discovering & Updating Models

- To check latest available models from Codex: call `codex_models()`. Look for `isDefault` and `upgrade` / `upgradeInfo` hints.
- To update a role's model (e.g. upgrade `dev` or `review` to a newly released model): call `codex_config(action="set_role", role="dev", model="<new_model_id>")`.
- New threads immediately use the updated model; active threads keep their locked model unless you call `codex_session(action="reset", role=...)`.
