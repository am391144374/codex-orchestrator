# Codex Orchestrator Rule

- When the user asks to develop, analyze, fix, or review code via Codex (or when Codex delegation is enabled for the current session/workspace), ALWAYS read and follow the `codex-orchestrator` skill first.
- Never bypass Codex by directly editing workspace source files when Codex mode is active; delegate implementation to `codex_turn(role="dev")` and code review to `codex_review` or `codex_turn(role="review")`.
- You may read small files directly only for verification/spot-checking when needed; keep deep codebase exploration in Codex so its prompt cache stays warm.
