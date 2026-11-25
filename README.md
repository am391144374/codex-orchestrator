# codex-orchestrator

An Antigravity plugin that keeps Antigravity as the single user-facing planner and conversation gateway while delegating code analysis, implementation, command execution, and code review to persistent role-isolated `codex app-server` threads.

## Architecture

- **Unified Gateway (`rules/AGENTS.md` + `skills/codex-orchestrator/SKILL.md`)**: Guides Antigravity to clarify goals, delegate read-only analysis to Codex, align plans with the user, and execute incrementally.
- **MCP Bridge (`src/mcp-server.ts` + `src/app-server-client.ts`)**: Maintains a long-lived `codex app-server --listen stdio://` JSON-RPC 2.0 session with:
  - **Role-isolated persistent threads** per `conversationId` (`dev` default `gpt-6.2-sol`, `review` default `gpt-6.2-astra`) so prompt/KV caches stay hot across turns without cross-model pollution.
  - **Tiered approval & interactive plan choices**: auto-approves safe commands in full-access dev mode while pausing on high-risk commands (`highRiskCommandPatterns`) and `item/tool/requestUserInput` (Plan A / Plan B choices) for user confirmation via `codex_reply`.
  - **Dynamic model catalog & hot-reload config** via `codex_models` (`model/list`) and `codex_config`.
- **Deterministic Hooks (`src/hook-guard.ts` + `hooks.json`)**:
  - `SessionStart`: injects bound thread/model state when Codex mode is enabled.
  - `PreInvocation`: reminds the gateway of any pending Codex interactions awaiting `codex_reply`.
  - `PreToolUse`: enforces exact `conversation_id` on Codex MCP calls and denies direct workspace file writes while Codex mode is active (read tools remain allowed).

## Build, Validate & Install

```bash
pnpm install
pnpm build
agy plugin validate . --strict
agy plugin install .
```

> **Cross-machine note**: `mcp_config.json` and `hooks.json` currently reference the local Node binary and installed plugin path (`/Users/liushijie/.nvm/versions/node/v22.19.0/bin/node` and `/Users/liushijie/.gemini/config/plugins/codex-orchestrator/dist/mcp-server.js`). Update those paths if installing on another machine.

## Configurable Role Models

Runtime configuration is stored at `$PLUGIN_DATA/config.json` (fallback: `~/.codex-orchestrator-data/config.json`) and can be inspected or updated in-chat via `codex_models` and `codex_config`.
