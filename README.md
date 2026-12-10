# Codex Orchestrator 0.1.1

Antigravity acts as the quota-conscious Tech Lead and acceptance gate (scoping, task contracts, direct Markdown doc edits, and lightweight diff/evidence checks) while offloading codebase/external research, code implementation, and deep review to persistent Codex App Server threads. Workspace code edits route through Codex `dev` (Markdown `.md`/`.mdx`/`.markdown` files may be edited directly by Antigravity), and `review` uses its dedicated read-only role.

## Use the MCP tools

- Pass the current Antigravity **conversation_id** explicitly to `codex_turn`, `codex_review`, `codex_reply`, `codex_session`, `codex_steer`, and `codex_result`. The PreToolUse Hook can supply or correct the ID from the host context. `codex_models` and `codex_config` are global.
- Use `codex_turn` or `codex_review` to start a job. Give each intended submission a unique **request_id** and reuse it with the same payload when retrying. A reused ID with a changed payload returns `IDEMPOTENCY_CONFLICT`.
- For `codex_session` actions `fork` and `attach`, use an optional `request_id` scoped to the conversation. Retry with the same arguments to join an active request or replay its saved outcome across windows and restarts. Use a new ID for a different binding operation, including a different action or role.
- Use `codex_session(action="wait", job_id=...)` for another wait slice, or pass `async: true` to `codex_turn` / `codex_review` / `codex_reply` and run the returned `waitCommand` (`dist/wait-job.js`) as a background command for zero-polling kernel-event wakeup (`fs.watch`). Use `context_files` on `codex_turn` to pass file paths by reference. Oversized outputs are compacted by default with `outputTruncated: true` and `fullOutputPath`; use `codex_result(conversation_id=..., job_id=...)` to read the compact summary or pass `full: true` for untruncated output. For long (>4–5 min) runs from heavy coordinator sessions, delegate dispatch/wait to a lightweight subagent (`flash`/`flash_lite`) to protect main session prompt cache. Native review text is in `reviewText`. If Codex completes a review without native output, the result includes `reviewEvidenceGap`.
- `THREAD_BUSY` means a thread or role slot is reserved. `CONVERSATION_BUSY` means another role already has an active or reserved turn in the same conversation (at most one active turn per conversation across roles, preventing concurrent Dev and Review bursts). Different conversations may run concurrently even when they open the same workspace root (for example, when each session works in its own git worktree). Use the returned `job_id` to identify the blocker, then return to the owning Antigravity window to wait, read its result, or act on the job before starting another turn.
- Use `codex_steer(conversation_id=..., job_id=..., expected_turn_id=..., request_id=..., prompt=...)` to add instructions to a verified active turn. Keep the steer request ID for retries and resolve outstanding interactions first.
- Use `codex_reply` with the returned interaction ID and an offered decision or answer. A reply is valid only in the owning conversation and App Server generation.
- Interrupt only on explicit user instruction. `cancelling` or an interrupt timeout means termination is still unconfirmed. Wait for authoritative completion or interruption. Reset requires user confirmation and `confirm_reset: true`. It removes idle role bindings while preserving threads and job results. Attach checks the thread's ownership, activity, workspace, and role settings. Fork preserves the source role settings and workspace.

## Recover an uncertain dispatch

Keep the job ID and original request ID. Check the job with wait or result in its owning window and retain its reservation after `DISPATCH_UNKNOWN`. Establish the outcome from the owning Codex execution before starting replacement work. Quiet wait slices are normal and require no interrupt or reset. If terminal settlement failed during a storage outage, restore access and retry the wait or result in the owning window. Preserve any damaged JSON and restore it from a verified backup. A snapshot lock with a recorded dead owner can recover automatically. An ownerless lock or an uncertain binding change requires verifying the MCP and Codex processes before manual recovery.

The data directory is selected from `CODEX_ORCHESTRATOR_DATA_DIR`, `PLUGIN_DATA`, or `~/.codex-orchestrator-data`, in that order. It contains `config.json` and `state.json`. The state snapshot preserves conversation bindings, job results, and reservations. Multiple local MCP processes share it through short mutation locks. Back up the directory before upgrades or recovery.

## Upgrade, rollback, and legacy bindings

1. Drain active work and reconcile uncertain jobs in their owning windows. Stop **every** v0.1.0 and v0.1.1 MCP and App Server writer for the shared data directory before either upgrading or downgrading. v0.1.0 writers bypass the snapshot lock and may discard the v0.1.1 job records on write.
2. Back up the verified configuration and state after all writers stop. For rollback, preserve the upgraded snapshot and results separately, then give v0.1.0 a compatible `conversations` projection of the latest verified bindings. Verify role, thread ID, and workspace before starting any writer.
3. A legacy `default` binding needs the real owning Antigravity conversation ID. For a verified jobs-less legacy backup, move `conversations.default` to that ID in a working copy and update its nested `conversationId`. Keep the role slots and counters. Resolve any destination or duplicate-thread conflict before using the copy. If the owning window is unknown, retain the backup until ownership is established. With all writers stopped, verify the copy and replace the snapshot before restarting. A snapshot containing jobs requires preserving the original job ownership and records during recovery.

## Build and validate

```bash
pnpm install
pnpm build
npm test
agy plugin validate . --strict
```

The daily regression suite (`npm test`) runs 100% offline using a mock App Server and temporary workspaces with zero upstream requests. Live E2E verification (`scripts/test-e2e.mjs live` / `npm run test:live:release`) is low-frequency manual-only and requires explicit opt-in via `--allow-live` or `CODEX_ORCHESTRATOR_ALLOW_LIVE=1` (blocked automatically inside CI unless `CODEX_ORCHESTRATOR_ALLOW_LIVE=1` is explicitly set). For an individual manual release run, use `node scripts/test-e2e.mjs live --allow-live --codex-bin /absolute/path/to/codex --expected-version X.Y.Z`, or `CODEX_ORCHESTRATOR_ALLOW_LIVE=1 npm run test:live:release` for the two pinned binaries. The live harness uses an isolated fixture repository, data directory, and Codex home. It copies authentication opaquely from the current `CODEX_HOME`, with `~/.codex` as the fallback.

### Machine-local launch paths

- `hooks.json` uses `/Users/liushijie/.nvm/versions/node/v22.19.0/bin/node` and `./dist/hook-guard.js` relative to the installed plugin. Keep the `codex_.*` PreToolUse matcher.
- `mcp_config.json` uses the same Node binary and `/Users/liushijie/.gemini/config/plugins/codex-orchestrator/dist/mcp-server.js`. Its `CODEX_BIN` points to `/usr/local/bin/codex`.

Adjust those launch paths for the target machine before installing.
