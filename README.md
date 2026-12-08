# Code Agents Context Sync (`ctxsync`)

[![CI & Release](https://github.com/svetamorag/code-agents-context-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/svetamorag/code-agents-context-sync/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

**One `.ctxsync_context/` folder as the single source of truth for AI coding rules, Agent Skills, and project memory—deterministically compiled into native files, hooks, and MCP plugins for Antigravity, Claude Code, Codex, Grok Build, Cursor, GitHub Copilot, and Windsurf.**

Local-first · Zero runtime dependencies · Zero network calls · Zero telemetry · MIT licensed.

---

## See It in 10 Seconds

Edit one rule in `.ctxsync_context/rules/database.md`:

```markdown
---
id: database
activation: files
files: ["prisma/**/*.prisma", "migrations/**/*.sql"]
---

Store monetary amounts as integer minor units (`Int`), never `Float`.
```

Run `ctxsync sync --yes` (or let the plugin's `PostToolUse` hook run it automatically on save):

```text
  create  AGENTS.md                              # Antigravity, Codex, Grok, Cursor, Copilot
  create  CLAUDE.md                              # Imports @AGENTS.md + @.ctxsync_context/memory/handoff.md
  create  .agents/rules/database.md              # Antigravity (trigger: glob)
  create  .claude/rules/database.md              # Claude Code (paths: [...])
  create  .cursor/rules/database.mdc             # Cursor (globs + alwaysApply)
  create  .github/instructions/database.instructions.md  # GitHub Copilot (applyTo)
  create  .grok/rules/ctx-grok.md + .grok/context/database.md  # xAI Grok Build (opt-in)
  create  .codex/context/database.md             # OpenAI Codex CLI (opt-in)
  create  .windsurf/rules/database.md            # Windsurf Cascade (opt-in)
```

---

## Quick Start (3 Steps)

Requires **Node.js `>= 20`**.

### 1. Clone, build, and link `ctxsync`

```bash
git clone https://github.com/svetamorag/code-agents-context-sync.git
cd code-agents-context-sync
npm ci && npm run build && npm link
```

*(Or download a prebuilt harness archive from GitHub Releases—each bundle is self-contained and requires no `npm install`.)*

### 2. Opt a repository in (`init` or `import`) and choose targets

Installing the plugin never creates `.ctxsync_context/` automatically—it stays silent in repos you don't opt in. To set up a repository:

```bash
cd /path/to/your-project

# New repo (no AI rules yet):
ctxsync init

# Existing repo (already has AGENTS.md, CLAUDE.md, .cursor/rules/, .agents/, .github/):
ctxsync import
```

Edit **`.ctxsync_context/context.json`** to choose which harnesses to generate for (5 are enabled by default; add `codex`, `grok`, or `windsurf` as needed):

```json
{
  "targets": ["antigravity", "cursor", "claude", "copilot", "agents-md", "codex", "grok", "windsurf"]
}
```

Then compile and commit `.ctxsync_context/` alongside the generated files:

```bash
ctxsync sync --yes
git add .ctxsync_context AGENTS.md CLAUDE.md .agents .cursor .claude .github
git commit -m "Add shared agent context"
```

Even teammates who **never install the plugin** (or don't have Node.js) receive up-to-date rules, skills, and handoffs on `git pull`.

### 3. Install the native plugin for your harness (optional, once per machine)

```bash
ctxsync install antigravity   # ~/.gemini/config/plugins/code-agents-context-sync/
ctxsync install claude        # ~/.claude/plugins/code-agents-context-sync/ (passes `claude plugin validate --profile directory`)
ctxsync install codex         # ~/.codex/plugins/ + skills/ + hooks.json + config.toml
ctxsync install grok          # ~/.grok/plugins/ + skills/ + hooks/hooks.json + config.toml
ctxsync install cursor        # ~/.cursor/plugins/ + mcp.json + hooks.json + skills/ + commands/
ctxsync install copilot       # .vscode/mcp.json + .github/hooks/ + skills/ + prompts/
ctxsync install windsurf      # ~/.codeium/windsurf/ MCP + Cascade hooks
```

Install once globally and it activates in every repo with `.ctxsync_context/` (silent everywhere else)—or run `ctxsync install all --project` to commit repo-local configs for zero teammate setup.

---

## Why Not Just Symlinks, `@AGENTS.md`, or a Simple Rule Copier?

| Approach | Shared prose (`AGENTS.md` / `CLAUDE.md`) | Translates native scoping (`globs`, `paths`, `applyTo`, `trigger`) | Detects hand-edits (`adopt` + 3-way lock) | Blocks agents editing generated files (`PreToolUse` hook) | Shared project memory (`decisions.md` + `handoff.md`) & MCP server |
|---|:---:|:---:|:---:|:---:|:---:|
| **Symlinks** | Yes *(breaks on Windows)* | No | No | No | No |
| **`AGENTS.md` + `@AGENTS.md`** | Yes | No | No | No | No |
| **Simple rule copiers** *(e.g. Ruler, rulesync)* | Yes | Partial | No | No | No |
| **Code Agents Context Sync (`ctxsync`)** | **Yes (idiomatic per tool)** | **Yes (7 harnesses)** | **Yes (SHA-256 lock + `adopt`)** | **Yes (fail-open hooks)** | **Yes (`ctx` MCP + `/remember` + `/handoff`)** |

- **No silent overwrites:** A SHA-256 `.sync-lock.json` distinguishes untouched generated files from manual teammate edits (`conflict`) and pre-existing unmanaged files (`foreign`). If a teammate edits `.cursor/rules/api.mdc` directly in a PR, run `ctxsync adopt .cursor/rules/api.mdc` to pull it back into `.ctxsync_context/` and re-sync every other harness.
- **No LLM in the compiler:** Pure deterministic Node.js (`<= 300ms` for 50 rules, byte-identical LF output across macOS/Linux/Windows) so `ctxsync sync --check` is reliable in CI and `.git/hooks/pre-commit`.
- **Built-in guardrails:** Secret scanning blocks leaked keys before writing or exporting; path traversal and symlink escapes outside the repo root are rejected; MCP exposes 8 tools and intentionally has no rule-deletion tool.

---

## Supported Harnesses

| Harness | Synced Files | Plugin Bundle (`dist/`) |
|---|---|---|
| **Antigravity** | `AGENTS.md`, `.agents/rules/*.md`, `.agents/skills/` | `dist/code-agents-context-sync/` (`agy plugin validate --strict` ✔) |
| **Claude Code** | `CLAUDE.md` (`@AGENTS.md`), `.claude/rules/`, `.claude/skills/` | `dist/claude-code-plugin/` (`claude plugin validate --profile directory` ✔) |
| **OpenAI Codex CLI** | `AGENTS.md`, `AGENTS.override.md`, `.codex/context/` *(opt-in)* | `dist/codex-plugin/` (`codex mcp list` ✔) |
| **xAI Grok Build** | `AGENTS.md`, `.grok/rules/*.md`, `.grok/context/`, `.grok/skills/` *(opt-in)* | `dist/grok-plugin/` |
| **Cursor** | `AGENTS.md`, `.cursor/rules/**/*.mdc` | `dist/cursor-plugin/` |
| **GitHub Copilot / VS Code** | `AGENTS.md`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md` | `dist/copilot-bundle/` |
| **Windsurf** | `.windsurf/rules/*.md` *(opt-in)* | `dist/windsurf-bundle/` |

---

## Documentation

- **[Complete Reference (`docs/reference.md`)](./docs/reference.md)** — all CLI commands & flags, slash commands (`/handoff`, `/remember`, `/sync-context`, `/export-context`), 8 MCP tools, hooks, programmatic TypeScript API, and npm scripts.
- **[Design Document (RU)](./docs/design-doc-ru.pdf)** — original architecture specification.
