# Code Agents Context Sync (`code-agents-context-sync`)

Native Antigravity plugin for **Code Agents Context Sync** — keep rules, skills, and project memory in a single `.ctxsync_context/` folder and sync deterministically to **Antigravity**, **Cursor**, **Claude Code**, **GitHub Copilot**, and **`AGENTS.md`**. Local, zero network, zero telemetry.

## Included Components

- **Lifecycle Hooks** (`hooks.json`):
  - `SessionStart` — auto-syncs if `.ctxsync_context/` is newer than `.sync-lock.json` and injects `.ctxsync_context/memory/handoff.md` (capped at `handoffInjectChars`, skipped if `/fresh`, downgraded to a 1-line notice if older than 14 days).
  - `PreToolUse` — prevents editing generated files tracked in `.ctxsync_context/.sync-lock.json` and points to the `.ctxsync_context/` source file.
  - `PostToolUse` — automatically re-syncs all target IDEs immediately after editing files inside `.ctxsync_context/`.
  - `Stop` — optional one-shot reminder (`memory.stopReminder: true`) to update `handoff.md` after making edits.
- **MCP Server** (`mcp_config.json`, server `ctx`):
  - `context_status`, `context_sync`, `rules_add`, `rules_explain`, `memory_add_decision`, `memory_handoff`, `memory_search`.
- **Skills**:
  - `handoff` (`/handoff`) — write concise work-in-progress handoff via `memory_handoff`.
  - `remember` — classify conventions into `rules_add` or `memory_add_decision` with confirmation.
  - `sync-context` (`/sync-context`) — inspect drift/lint, preview sync plan, apply after confirmation.
- **Rule**:
  - `rules/project-memory.md` (`trigger: model_decision`) — zero `always_on` token overhead.

## Requirements

- Node.js `>= 20` on `PATH`. No `npm install` needed inside the plugin directory.
