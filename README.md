# AG Context Sync (`ctxsync` + `ag-context-sync`)

**One source of truth (`.context/`) for AI coding rules, skills, and project memory — deterministically synced to Antigravity (App, IDE, CLI), Cursor, Claude Code, GitHub Copilot, and `AGENTS.md`.**

Local-first. Zero runtime dependencies. Zero network calls. Zero telemetry. MIT licensed.

> Read the overview article: **[One `.context/`, every harness](./ARTICLE.md)** — how mixed teams (Antigravity, Claude Code, Codex, Grok Build, Cursor, GitHub Copilot, Windsurf) keep rules, skills, and memory aligned without forcing everyone onto the same tool.

---

## Why AG Context Sync?

Every AI coding tool reads project rules from a different path and frontmatter format:

| Tool | Always-on | Scoped rules | Frontmatter fields |
|---|---|---|---|
| **Antigravity** | `AGENTS.md` / `GEMINI.md` | `.agents/rules/*.md` | `trigger` (`always_on`, `model_decision`, `glob`, `manual`), `description`, `globs` |
| **Cursor** | `AGENTS.md` | `.cursor/rules/**/*.mdc` | `description`, `globs`, `alwaysApply` |
| **Claude Code** | `CLAUDE.md` (`@AGENTS.md`) | `.claude/rules/**/*.md` | `paths` |
| **GitHub Copilot** | `.github/copilot-instructions.md` | `.github/instructions/*.instructions.md` | `applyTo` |
| **Windsurf** *(opt-in)* | `.windsurf/rules/ctx-agents.md` | `.windsurf/rules/*.md` | `trigger`, `description`, `globs` |
| **Codex** *(opt-in)* | `AGENTS.md` / `AGENTS.override.md` | `.codex/context/*.md` | Pointer fallback |
| **Grok Build (xAI)** *(opt-in)* | `AGENTS.md` / `.grok/GROK.md` | `.grok/context/*.md`, `.grok/skills/` | Pointer fallback + native skills |

Instead of maintaining four diverging copies by hand, write rules once in `.context/` and let `ctxsync` render, verify in CI, and guard generated files from silent drift—while preserving project decisions and work-in-progress handoffs across sessions and IDEs.

### Scope: Per-Project (Default) vs. Laptop-Wide (`--global`)

- **Team adoption (even if only one developer installs the plugin)**:
  - **Install once globally** (`ctxsync install <harness>`) and it activates automatically in every repository with `.context/` (silent everywhere else), **or** commit the repo-local bundles with `ctxsync install all --project` so teammates get hooks/MCP/skills automatically on `git clone`.
  - **Teammates without the plugin** (or even without Node.js) still receive all synced rules, skills, and handoffs on `git pull` because `ctxsync sync` commits each harness's native files (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`, `.claude/`, `.agents/`, `.github/`).
  - **Who edits `.context/`?** Both humans and AI agents. With the plugin, `/remember` and `/handoff` write to `.context/` and hooks auto-sync all targets; without the plugin, anyone can edit `.context/` directly and run `npx ctxsync sync` (or `ctxsync adopt <file>` if a teammate edited a generated file directly).
- **Developer laptop profile (optional)**: To sync personal global rules across all projects on your machine, run the explicit opt-in commands `ctxsync init --global` and `ctxsync sync --global --yes`, which sync `~/.context/` into `~/.gemini/` (Antigravity) and `~/.claude/` (Claude Code). Without `--global --yes`, the engine never writes outside the current repository.

---

## How It Works Step-by-Step in Antigravity

### What Appears in the UI

AG Context Sync does not add custom sidecar windows or panels—it integrates natively into Antigravity's chat, Customizations, and MCP surfaces:

- **Customizations → Plugins**: Lists **Context Sync** with its icon and 3 starter `suggestedPrompts`:
  - *"Import the rules this repo already has into .context"*
  - *"Write a handoff of what we did today"*
  - *"Which rules apply to src/billing/invoice.ts?"*
- **MCP Servers (`... → MCP Servers`)**: Registers the local stdio server **`ctx`** exposing 8 tools (`context_status`, `context_sync`, `context_export`, `rules_add`, `rules_explain`, `memory_add_decision`, `memory_handoff`, `memory_search`).
- **Typing `/` in Chat**: Surfaces the plugin's skills:
  - `/handoff` — manual-only (`disable-model-invocation: true`); summarizes the session, previews the draft for approval, and writes `.context/memory/handoff.md` via `memory_handoff`.
  - `/sync-context` — inspects drift/lint status via `context_status`, previews the sync plan, and applies changes after confirmation.
  - `/export-context` — manual-only (`disable-model-invocation: true`); exports all skills, `AGENTS.md`, `CLAUDE.md`, rules, memory, overrides, and IDE configs/settings into a deterministic `.zip` package via `context_export`.
  - `/remember` — can be invoked manually or triggered automatically when you state a convention (*"always..."*, *"never..."*, *"we decided..."*), classifying it into `rules_add` or `memory_add_decision` and asking confirmation before writing.

### Automatic Background Lifecycle

1. **Session start (`SessionStart` → `on-session-start.mjs`)**: Walks upward from the opened workspace to find `.context/`. If `.context/` does not exist, it stays silent. If `.context/` is newer than `.sync-lock.json` (e.g., after `git pull`), it automatically rebuilds target files (`<= 300ms`). If `.context/memory/handoff.md` exists, is `<= 14` days old, and your prompt does not contain `/fresh`, it safely injects up to `2,000` characters as background context (older handoffs downgrade to a 1-line notice).
2. **While editing (`PreToolUse` → `guard-generated.mjs`)**: If the agent tries to edit a generated file tracked in `.context/.sync-lock.json` (such as `.cursor/rules/api.mdc` or `CLAUDE.md`), the hook blocks the edit and tells the agent which `.context/` source file to edit instead.
3. **After editing `.context/` (`PostToolUse` → `on-source-change.mjs`)**: Immediately re-syncs all enabled targets so Antigravity, Cursor, Claude Code, and Copilot stay aligned.
4. **End of task (`Stop` → `on-stop.mjs`)**: Disabled by default so it never spends extra quota. When `"stopReminder": true` is enabled in `.context/context.json`, it reminds the agent at most once per conversation to update `handoff.md` if files changed.

---

## How `AGENTS.md` and `CLAUDE.md` Stay Idiomatic (Not Identical Copies)

`ctxsync` does **not** copy identical text into `AGENTS.md` and `CLAUDE.md`. Each adapter emits the native, idiomatic structure expected by its tool:

- **`AGENTS.md`** (read natively by Antigravity, Cursor, Copilot, and Codex) receives repository-wide guidelines from `.context/AGENTS.md` plus shared `always` rules (when `inlineAlwaysRules: true`).
- **`CLAUDE.md`** avoids duplicating `AGENTS.md` and follows Claude Code conventions:
  - Imports shared instructions via **`@AGENTS.md`**.
  - Imports active work state via **`@.context/memory/handoff.md`**.
  - Adds **backtick-quoted pointers** (`` `.claude/context/<id>.md` ``, not `@import`) for `decisions.md` and degraded `auto` rules so Claude knows when to read them without eagerly consuming context tokens.
  - Appends Claude-only instructions from **`.context/overrides/claude.md`**.
- **Keeping tool-specific best practices separate**:
  - Put tool-specific guidance in `.context/overrides/<tool>.md`:
    - `.context/overrides/claude.md` → only in `CLAUDE.md`
    - `.context/overrides/antigravity.md` → only in `.agents/rules/ctx-antigravity.md`
    - `.context/overrides/cursor.md` → only in `.cursor/rules/ctx-cursor.mdc`
    - `.context/overrides/copilot.md` → only in `.github/copilot-instructions.md`
  - Or scope any rule in `.context/rules/<id>.md` with `targets: [claude]` / `targets: [antigravity, cursor]` so it is only emitted for those tools.
- **No silent overwrites of existing files**: If a repository already has hand-written `AGENTS.md` or `CLAUDE.md` files before adopting `ctxsync`, `ctxsync sync` flags them as `foreign` and refuses to overwrite them until you run `ctxsync import`, review `.context/`, and confirm with `ctxsync sync --yes`.

---

## No Built-in LLM (Deterministic Compiler + Chat Agent)

The `ctxsync` engine contains **no LLM**—by design:

- **Deterministic compiler**: Pure Node.js/TypeScript, offline, no API keys, `<= 300ms` for 50 rules, producing byte-for-byte identical LF output on macOS, Linux, and Windows. This makes `ctxsync sync --check` reliable in git pre-commit hooks and CI without non-deterministic rewrites.
- **Structural translation**: Automatically maps frontmatter & triggers (`trigger` ↔ `alwaysApply`/`globs` ↔ `paths` ↔ `applyTo`), `@AGENTS.md`, degradation pointers, skills, and deduplicates `>= 90%` similar rules during `import`.
- **Where the LLM helps**: Your existing **IDE chat agent** (Antigravity, Claude Code, Cursor) acts as the semantic editor on top of the deterministic engine:
  - When `ctxsync import` finds partially differing versions across `AGENTS.md`, `CLAUDE.md`, or `.cursor/rules/`, it writes both variants wrapped in `<!-- ctxsync: merge conflict -->` so you can ask your chat agent to consolidate shared rules into `.context/AGENTS.md` / `.context/rules/` and move tool-specific guidance into `.context/overrides/<tool>.md`.
  - When you run `/handoff` or `/remember`, the chat LLM drafts concise summaries or rule definitions, and the deterministic MCP server validates formatting/secrets and syncs all targets.

---

## Quick Start

### 1. Install the Plugin for Your Harness (Antigravity, Claude Code, Codex, Grok Build, Cursor, Copilot, Windsurf)

Requires **Node.js `>= 20`** on `PATH`. `npm run build` produces self-contained native plugin bundles in `dist/` (each bundling `scripts/ctxsync.mjs`, multi-harness hooks, MCP config, and the 4 skills—zero `npm install` needed).

Install for any harness (or `all`) with one command—existing MCP servers, hooks, and settings in your config files are safely preserved:

```bash
# Install for a specific harness (global by default; Copilot installs per-project):
npx ctxsync install antigravity   # ~/.gemini/config/plugins/ag-context-sync/
npx ctxsync install claude        # ~/.claude/plugins/ag-context-sync/ (or --project for .mcp.json + .claude/)
npx ctxsync install codex         # ~/.codex/plugins/ + ~/.codex/skills/ + hooks.json + config.toml
npx ctxsync install grok          # ~/.grok/plugins/ + ~/.grok/skills/ + hooks/hooks.json + config.toml
npx ctxsync install cursor        # ~/.cursor/plugins/ + mcp.json + hooks.json + skills/ + commands/
npx ctxsync install copilot       # .vscode/mcp.json + .github/hooks/ + .github/skills/ + .github/prompts/
npx ctxsync install windsurf      # ~/.codeium/windsurf/ MCP + Cascade hooks (or --project for .windsurf/)

# Or install all harnesses at once (preview first with --dry-run):
npx ctxsync install all --dry-run
npx ctxsync install all

# Uninstall cleanly at any time:
npx ctxsync uninstall <harness|all>
```

| Harness | Built Bundle (`dist/`) | Native Features Included |
|---|---|---|
| **Antigravity** | `dist/ag-context-sync/` | `plugin.json`, `mcp_config.json`, `hooks.json` (4 lifecycle hooks), 4 skills, `rules/project-memory.md` |
| **Claude Code** | `dist/claude-code-plugin/` | `.claude-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json` (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`), 4 skills (`claude --plugin-dir ./dist/claude-code-plugin`) |
| **OpenAI Codex CLI** | `dist/codex-plugin/` | `plugin.json`, `mcp.json` + `config.toml` `[mcp_servers.ctx]`, `hooks/hooks.json` (4 hooks), 4 skills |
| **xAI Grok Build (`grok`)** | `dist/grok-plugin/` | `plugin.json`, `mcp.json` + `config.toml` `[mcp_servers.ctx]`, `hooks/hooks.json` (4 hooks), 4 skills |
| **Cursor** | `dist/cursor-plugin/` | `.cursor-plugin/plugin.json`, `mcp.json`, `hooks/hooks.json` (`sessionStart`, `preToolUse`, `afterFileEdit`, `stop`), 4 skills, 4 `/commands`, `rules/project-memory.mdc` |
| **GitHub Copilot / VS Code** | `dist/copilot-bundle/` | `.vscode/mcp.json`, `.github/hooks/ctxsync.json` (`sessionStart`, `preToolUse`, `postToolUse`), 4 skills, 4 `.prompt.md` slash commands, `project-memory.instructions.md` |
| **Windsurf** | `dist/windsurf-bundle/` | `mcp_config.json`, `hooks.json` (`pre_write_code` exit-2 guard, `post_write_code` auto-sync), 4 workflows, `rules/project-memory.md` |

- **Validate Antigravity plugin locally**:
  ```bash
  agy plugin validate --strict ./dist/ag-context-sync
  ```

### 2. Initialize or Import in Your Repository

```bash
# New project:
npx ctxsync init

# Existing repo with .cursor/rules/, CLAUDE.md, .agents/rules/, etc.:
npx ctxsync import

# Preview plan (originals are never deleted until confirmed):
npx ctxsync sync --dry-run

# Write generated files for all targets:
npx ctxsync sync --yes

# Optional: add drift check to .git/hooks/pre-commit:
npx ctxsync hook install

# Commit source + generated outputs together:
git add .context AGENTS.md CLAUDE.md .agents .cursor .claude .github
git commit -m "Add shared agent context"
```

### 3. Add CI Drift Check (GitHub Actions)

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 22
- run: npx --yes ctxsync@1 sync --check
```

### 4. Optional MCP Server in Cursor / Claude Code / VS Code

Run `npx ctxsync doctor --mcp` to display ready-to-paste MCP config snippets (never edits external configs automatically).

---

## `.context/` Directory Structure

```text
.context/
├── context.json          # targets, inlineAlwaysRules, memory & lint options
├── AGENTS.md             # repository-wide always-on guidelines
├── rules/
│   ├── database.md       # activation: always | auto | files | manual
│   └── typescript.md
├── skills/
│   └── deploy-staging/
│       ├── SKILL.md
│       └── scripts/...
├── overrides/            # tool-specific instructions (e.g. antigravity.md, claude.md)
│   └── claude.md
├── memory/
│   ├── decisions.md      # D-NNN architectural decision log (newest first, <= 6 lines each)
│   └── handoff.md        # current work state (<= 40 lines), shared across all IDEs
└── .sync-lock.json       # SHA-256 lock file for 3-way conflict detection
```

### Rule Frontmatter Example

```markdown
---
id: database
activation: files
description: Conventions for Prisma schema and SQL migrations
files:
  - "prisma/**/*.prisma"
  - "migrations/**/*.sql"
targets: [antigravity, cursor, claude, copilot]
---

- Store monetary amounts as integer minor units (`Int`), never `Float`.
- Every migration must include a reversible `down.sql`.
```

---

## Complete Command Reference

### 1. CLI Commands (`ctxsync` / `npx ctxsync`)

#### Global Options

| Flag | Applies to | Description |
|---|---|---|
| `--cwd <path>` | All repo commands | Target a specific repository directory instead of the current working directory. |
| `--home <path>` | `init --global`, `sync --global`, `export --global`, `install`, `uninstall` | Override the home directory used for global operations (defaults to `os.homedir()`). |
| `-y`, `--yes` | `sync`, `watch` | Confirm replacing pre-existing unmanaged (`foreign`) files, or confirm `--global` writes. |
| `-h`, `--help` | Any command / `ctxsync help` | Print CLI usage and exit `0`. |
| `-v`, `--version` | Top-level | Print `ctxsync` version and exit `0`. |

#### Subcommands

| Command & Flags | Exit Code | What It Does |
|---|---|---|
| `ctxsync init [--global] [--home <dir>]` | `0` ok, `1` error | Scaffolds `.context/` (`context.json`, starter `AGENTS.md`, example `rules/code-style.md`, `memory/`) without overwriting existing files. With `--global`, initializes `~/.context/` for your laptop profile. |
| `ctxsync import [--from <a,b,...>] [--dry-run]` | `0` ok, `1` error | Scans existing IDE locations (`.agents/rules/`, `.agents/skills/`, `.agent/skills/`, `.cursor/rules/**/*.mdc`, `CLAUDE.md`, `.claude/rules/`, `.claude/skills/`, `.github/copilot-instructions.md`, `.github/instructions/`, `AGENTS.md`, `GEMINI.md`, `.windsurf/rules/`, `AGENTS.override.md`, `.grok/GROK.md`) and imports them into `.context/`. Deduplicates rules with `>= 90%` text similarity, **immediately prints a prominent `ACTION REQUIRED` conflict summary with inline diffs** for any partially diverging rules or root instructions (`<!-- ctxsync: merge conflict -->`), and **never deletes original files**. Use `--from cursor,claude` to restrict source adapters, or `--dry-run` to preview without writing. |
| `ctxsync sync [--check] [--dry-run] [--yes\|-y] [--force] [--global] [--home <dir>]` | `0` clean, `1` drift/conflict/error | Renders `.context/` through all enabled adapters using 3-way SHA-256 comparison (render vs. `.sync-lock.json` vs. disk) and writes files atomically:<br>• **Unresolved merge conflict guard**: Immediately prints every unresolved merge conflict with inline diffs and **aborts (`exit 1`)** instead of writing conflict markers into IDE files (unless `--force` is explicitly passed).<br>• *(default)* Creates missing files, updates files whose source changed, deletes unmodified stale files, and skips `conflict` and `foreign` files safely.<br>• `--dry-run`: Prints planned actions and any unresolved merge conflicts without touching disk.<br>• `--check`: Read-only CI/pre-commit drift check. Exits `1` on unresolved merge conflicts, missing, outdated, conflicted, or stale files; warns on `foreign` files.<br>• `--yes` (`-y`): Confirms overwriting pre-existing `foreign` files (e.g., on first sync after `import`) or confirms `--global` writes.<br>• `--force`: Overwrites manually edited `conflict` files, deletes modified stale files, and bypasses the merge-conflict guard.<br>• `--global`: Syncs `~/.context/` into `~/.gemini/` and `~/.claude/` (requires `--yes` unless `--dry-run`). |
| `ctxsync diff` | `0` ok, `1` error | Prints a line-by-line unified diff (`--- a/...` / `+++ b/...`) of every file that `ctxsync sync` would create, update, conflict on, or delete. |
| `ctxsync adopt <file>` | `0` ok, `1` error | Parses a manually edited generated file (e.g. `.cursor/rules/api.mdc`) via its owning adapter, copies the changes back to the `.context/` source file named in its marker/lock, saves any unrecognized tool-specific frontmatter fields to `.context/overrides/<tool>.md` with a warning, and immediately runs `sync` so all other IDEs receive the update. |
| `ctxsync explain <file>` | `0` ok, `1` error | Evaluates which rules apply to a repository-relative file path (e.g. `src/billing/invoice.ts`) across every enabled target adapter, showing active (`always`, `matched-glob`) and conditional (`model-decision`, `manual-mention`) rules plus explicit `[DEGRADED: ...]` annotations and memory status. |
| `ctxsync lint` | `0` no errors, `1` lint errors | Runs static and security checks across `.context/` and rendered outputs: unresolved import merge conflicts (`MERGE_CONFLICT` error), per-adapter file byte limits (`24,000` bytes for Antigravity, `12,000` for Windsurf), combined always-on token estimate vs. `lint.maxAlwaysTokens` (default `8,000`), empty bodies / weak descriptions, overlapping or contradictory rules, leaked secrets (`error`), risky shell commands (`curl`, `wget`, `rm -rf`, `Invoke-WebRequest`, `\| sh`), and memory line limits (`<= 6` lines per decision, `<= 40` lines for `handoff.md`). |
| `ctxsync watch [--yes\|-y]` | `0` on SIGINT/SIGTERM | Watches `.context/` recursively (debounced, ignoring `.sync-lock.json` and temp files) and re-syncs automatically on edits—ideal for editors without lifecycle hooks (Cursor, VS Code Copilot). Pass `--yes` to allow overwriting `foreign` files. |
| `ctxsync hook install` | `0` ok, `1` error | Idempotently installs a `ctxsync sync --check` block into `.git/hooks/pre-commit` (preserving any existing pre-commit commands and ensuring executable permissions). |
| `ctxsync install <harness\|all> [--global\|--project] [--home <dir>] [--dry-run]` | `0` ok, `1` error | Installs the native plugin, MCP server (`ctx`), lifecycle hooks, and slash commands/skills for `antigravity`, `claude`, `codex`, `grok`, `cursor`, `copilot`, `windsurf`, or `all`. Safely merges into existing JSON/TOML configs without overwriting unrelated entries. |
| `ctxsync uninstall <harness\|all> [--global\|--project] [--home <dir>] [--dry-run]` | `0` ok, `1` error | Cleanly removes Context Sync plugin files, hooks, and MCP entries for the target harness(es) while preserving unrelated user configuration. |
| `ctxsync mcp` | `0` on EOF | Starts the local stdio JSON-RPC 2.0 MCP server exposing all 8 AG Context Sync tools (used by Antigravity, Claude Code, Codex, Grok Build, Cursor, VS Code Copilot, and Windsurf). |
| `ctxsync doctor [--mcp]` | `0` ok | Prints a workspace health summary: `.context/` counts (rules, skills, memory files), enabled targets, drift state (`none`, `out-of-sync`, `conflict`), unresolved merge conflicts (`file:line`), degraded rule count, always-on token footprint vs. limit, lint counts, and plugin installation status across all 7 harnesses. Pass `--mcp` to print ready-to-paste MCP config snippets for Cursor, Claude Code, VS Code Copilot, Codex, Grok Build, and Windsurf (never edits foreign configs). |
| `ctxsync export [--out\|-o <file.zip>] [--source-only] [--global] [--home <dir>] [--allow-secrets]` | `0` ok, `1` error | Exports all skills, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, rules, memory, overrides, and IDE configurations/settings (`.context/**`, `.agents/`, `.cursor/rules/`, `.claude/`, `.github/`, `.windsurf/`, `.codex/`, `.grok/`, MCP configs) plus `export-manifest.json` into a deterministic ZIP package (defaults to `context-export.zip`). Automatically blocks export if secrets are detected unless `--allow-secrets` is passed. Use `--source-only` for `.context/` only, or `--global` to export `~/.context/`, `~/.gemini/`, and `~/.claude/`. |
| `ctxsync eject` | `0` ok, `1` error | Removes `<!-- ctxsync: generated from ... -->` markers from all lock-tracked files and deletes `.context/.sync-lock.json`. All generated IDE rule files stay in place as ordinary hand-editable files. |
| `ctxsync help` | `0` | Displays the CLI help text (same as `-h` / `--help`). |

---

### 2. Antigravity Chat Slash Commands & Modifiers

| Command | How It Triggers | What It Does |
|---|---|---|
| `/handoff` | Manual only (`disable-model-invocation: true`) | Summarizes the current session (`goal`, `done`, `next`, optional `doNotTouch` & `questions`), previews the draft for your confirmation, and calls `memory_handoff` to overwrite `.context/memory/handoff.md` (`<= 40` lines) and sync it to all IDEs. |
| `/sync-context` | Manual or model-assisted | Runs `context_status`, surfaces any unresolved `mergeConflicts` first and offers to reconcile them (shared rules vs. `.context/overrides/`), previews the `context_sync` dry-run plan, and applies changes only after your confirmation. Guides `init`/`import` if `.context/` is not yet set up. |
| `/export-context` | Manual only (`disable-model-invocation: true`) | Calls `context_export` to package all skills, `AGENTS.md`, `CLAUDE.md`, rules, memory, overrides, and IDE configs/settings into a `.zip` archive (rejects secrets). |
| `/remember` | Manual or automatic on conventions (*"always..."*, *"never..."*, *"we decided..."*) | Classifies your statement as either an ongoing coding rule (`rules_add`) or an architectural decision with rationale (`memory_add_decision`), previews the exact payload for confirmation, and saves + syncs it across all targets. |
| `/fresh` *(prompt modifier)* | Include `/fresh` in your first prompt of a new session | Tells the `SessionStart` hook to skip injecting `.context/memory/handoff.md` when starting an unrelated task. |

---

### 3. MCP Server Tools (Server `ctx`)

Exposed over stdio JSON-RPC 2.0 via `node ${PLUGIN_ROOT}/scripts/ctxsync.mjs mcp` (or `npx -y ctxsync@1 mcp`). Every tool accepts an optional `workspacePath` parameter (defaults to `WORKSPACE_ROOT` or `cwd`). There is intentionally **no rule-deletion tool**.

| MCP Tool | Arguments | What It Does |
|---|---|---|
| `context_status` | `workspacePath?` | Returns JSON status of `.context/`, targets, drift details, `mergeConflicts` (with variants), degraded rules, always-on token count vs. limit, and lint issues. |
| `context_sync` | `apply?` (default `false`), `yes?` (default `false`), `force?` (default `false`), `workspacePath?` | With `apply: false`, returns the dry-run sync plan and any unresolved `mergeConflicts`; with `apply: true`, refuses to write while unresolved merge conflicts exist (unless `force: true`), otherwise writes generated files and updates `.sync-lock.json`. |
| `rules_add` | `id`, `activation` (`always\|auto\|files\|manual`), `body`, `description?`, `files?`, `targets?`, `workspacePath?` | Validates kebab-case `id`, rejects secrets, writes `.context/rules/<id>.md`, and immediately syncs all targets. |
| `rules_explain` | `path`, `workspacePath?` | Returns the per-target breakdown of active/conditional rules and degradations for `path`. |
| `memory_add_decision` | `title`, `decision`, `why`, `rejected?`, `affects?`, `source?`, `workspacePath?` | Rejects secrets, assigns the next sequential `D-NNN` ID, prepends a `<= 6`-line entry to `.context/memory/decisions.md`, and syncs targets. |
| `memory_handoff` | `goal`, `done[]`, `next[]`, `doNotTouch[]?`, `questions[]?`, `source?`, `workspacePath?` | Rejects secrets, enforces the `<= 40`-line cap, overwrites `.context/memory/handoff.md`, and syncs Cursor/Copilot/Claude targets. |
| `memory_search` | `q`, `workspacePath?` | Searches across `.context/memory/decisions.md`, `handoff.md`, `.context/rules/*.md`, and `.context/AGENTS.md`, returning ranked snippets with IDs. |
| `context_export` | `outputPath?`, `includeGenerated?` (default `true`), `workspacePath?` | Exports all skills, `AGENTS.md`, `CLAUDE.md`, rules, memory, overrides, and IDE configs/settings into a deterministic ZIP package inside the workspace (rejects detected secrets and path traversal). |

---

### 4. Plugin Components, Hooks & Harness Management

- **Hooks (`hooks.json` / `scripts/*.mjs`)**: `SessionStart`, `PreToolUse`, `PostToolUse`, and optional one-shot `Stop` (all fail-open, always exiting `0` with valid JSON—or exit `2` + `stderr` for Windsurf `pre_write_code`). Every hook script accepts `--harness <antigravity|claude|codex|grok|cursor|copilot|windsurf>` or auto-detects the harness from the stdin payload.
- **Rule**: `rules/project-memory.md` (`trigger: model_decision` — reminds the agent to check `memory_search` before architectural/library decisions; zero `always_on` overhead).
- **Managing the Antigravity plugin with `agy`**:
  ```bash
  agy plugin install ./dist/ag-context-sync                       # Install from local build
  agy plugin install https://github.com/svetamorag/agy-context-sync  # Install from GitHub
  agy plugin validate --strict ./dist/ag-context-sync             # Strict manifest/hook/skill validation
  agy plugin enable ag-context-sync                               # Re-enable plugin
  agy plugin disable ag-context-sync                              # Disable plugin temporarily
  agy plugin uninstall ag-context-sync                            # Remove plugin
  ```

---

### 5. Programmatic API (`import { ... } from "ctxsync"`)

All core engine functions are exported from `ctxsync` (`dist/index.mjs` with TypeScript declarations in `dist/types/index.d.ts`):

| Category | Exported Functions |
|---|---|
| **Init, Model & Sync** | `initContext`, `loadContextModel`, `parseContextConfig`, `parseRuleFile`, `serializeRule`, `renderAllAdapters`, `computeSyncPlan`, `applySyncPlan`, `syncRepo`, `checkPlanHasDrift`, `formatUnifiedDiff`, `ejectRepo`, `syncGlobalProfile` |
| **Import, Adopt & Conflicts** | `importExistingRules`, `adoptGeneratedFile`, `findUnresolvedMergeConflicts`, `parseMergeConflictsInText`, `formatMergeConflictsReport`, `textSimilarity` |
| **Explain, Lint & Security** | `explainFile`, `lintModel`, `calculateAlwaysOnTokens`, `estimateTokens`, `detectSecrets`, `maskSecrets`, `maskSecretValue`, `detectDangerousCommands` |
| **Memory** | `addDecision`, `writeHandoff`, `searchMemory`, `buildSessionStartHandoffMessage` |
| **Install, Hooks & Watch** | `installHarness`, `uninstallHarness`, `isHarnessName`, `resolveDistDir`, `installGitPreCommitHook`, `watchContext`, `runDoctor`, `formatDoctorReport`, `buildMcpSnippets` |
| **Export & ZIP** | `exportContextZip`, `createZipBuffer`, `readZipBuffer`, `crc32` |
| **Adapters & Extensions** | `registerAdapter`, `getAdapter`, `listAdapters`, `resolveAdapters`, `findOwningAdapter`, `isKnownBuiltinTarget` |
| **MCP & CLI** | `startMcpStdioServer`, `handleMcpMessage`, `executeMcpTool`, `runCli` |
| **Paths, Lock & Globs** | `findContextRoot`, `assertInsideRoot`, `toPosixPath`, `toRepoPath`, `readLock`, `writeLock`, `isSourceNewerThanLock`, `atomicWriteFile`, `sha256`, `matchGlob`, `matchGlobs`, `globsOverlap`, `normalizeGlob`, `parseFrontmatter`, `serializeFrontmatter` |

---

## Security & Governance

- **Protect `.context/` with `CODEOWNERS`**: Add `.context/ @your-org/maintainers` in `.github/CODEOWNERS` so rule changes always require peer review.
- **Secret blocking**: `ctxsync lint`, `rules_add`, `memory_add_decision`, and `memory_handoff` scan for API keys, tokens, and private keys and reject writes containing secrets.
- **Dangerous command audit**: `ctxsync lint` warns on `curl`, `wget`, `rm -rf`, `Invoke-WebRequest`, and `| sh` patterns inside rules.
- **Strict workspace boundary**: The sync engine refuses writes outside the repository root (global profile sync requires explicit `ctxsync sync --global --yes`).
- **No rule deletion via MCP**: Agents can add rules or append decisions, never silently delete rules.

---

## Development & npm Scripts

| Script | Description |
|---|---|
| `npm run typecheck` | Run strict TypeScript typechecking (`tsc --noEmit`). |
| `npm run build` | Bundle `dist/index.mjs`, `dist/cli.mjs`, `dist/types/*.d.ts`, and all 7 self-contained harness bundles (`ag-context-sync`, `claude-code-plugin`, `codex-plugin`, `grok-plugin`, `cursor-plugin`, `copilot-bundle`, `windsurf-bundle`). |
| `npm run build:plugin` | Rebuild all 7 harness plugin bundles in `dist/` (each with bundled `scripts/ctxsync.mjs`). |
| `npm run build:release` | Full build + create `.tar.gz` release archives and `.sha256` checksums for all 7 harness bundles. |
| `npm run validate:plugin` | Run `agy plugin validate --strict ./dist/ag-context-sync`. |
| `npm test` | Build and execute the full `node --test tests/*.test.mjs` suite (49 tests across 7 suites). |
| `npm run lint:code` | Run TypeScript static checks (`tsc --noEmit`). |
| `npm run check` | Run full local gate: `typecheck` → `test` → `validate:plugin`. |
