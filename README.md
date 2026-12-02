# AG Context Sync (`ctxsync` + `ag-context-sync`)

**One source of truth (`.context/`) for AI coding rules, skills, and project memory — deterministically synced to Antigravity (App, IDE, CLI), Cursor, Claude Code, GitHub Copilot, and `AGENTS.md`.**

Local-first. Zero runtime dependencies. Zero network calls. Zero telemetry. MIT licensed.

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

Instead of maintaining four diverging copies by hand, write rules once in `.context/` and let `ctxsync` render, verify in CI, and guard generated files from silent drift.

---

## Quick Start

### 1. Install the Antigravity Plugin (once per machine or per repo)

Requires **Node.js `>= 20`** on `PATH`. The built plugin (`dist/ag-context-sync/`) bundles the engine in a single file (`scripts/ctxsync.mjs`) and requires **no `npm install`**.

- **From local build / release archive (global)**:
  Copy `dist/ag-context-sync/` to `~/.gemini/config/plugins/ag-context-sync/`.
- **For the entire team via repository**:
  Commit `dist/ag-context-sync/` into `.agents/plugins/ag-context-sync/`.
- **From GitHub via Antigravity CLI**:
  ```bash
  agy plugin install https://github.com/svetamorag/agy-context-sync
  ```
- **Validate plugin locally**:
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

## CLI Commands

| Command | Description |
|---|---|
| `ctxsync init [--global]` | Create `.context/` (or `~/.context/` with `--global`) with starter config |
| `ctxsync import [--from cursor,claude] [--dry-run]` | Import existing IDE rules & skills, deduplicating `>= 90%` matches and marking partial conflicts |
| `ctxsync sync [--check] [--dry-run] [--yes] [--force] [--global]` | Sync rules, skills, and memory across all enabled targets (`--check` exits 1 on drift) |
| `ctxsync diff` | Show unified diff of pending changes |
| `ctxsync adopt <file>` | Pull a manual edit from a generated file back into `.context/` and re-sync |
| `ctxsync explain <file>` | Show which rules apply to `<file>` in every tool (marking degradations) |
| `ctxsync lint` | Check byte limits (24KB Antigravity), always-on token budget, descriptions, conflicts, secrets, risky commands |
| `ctxsync watch [--yes]` | Watch `.context/` and re-sync automatically (for editors without lifecycle hooks) |
| `ctxsync hook install` | Install `ctxsync sync --check` in `.git/hooks/pre-commit` |
| `ctxsync mcp` | Run the stdio JSON-RPC 2.0 MCP server |
| `ctxsync doctor [--mcp]` | Show `.context/` status, drift, degradations, always-on tokens, plugin status, and MCP snippets |
| `ctxsync eject` | Strip ctxsync markers from generated files and remove `.sync-lock.json` cleanly |

---

## Antigravity Plugin Components

- **Hooks (`hooks.json`)**:
  - `SessionStart`: auto-syncs if `.context/` is newer than `.sync-lock.json`; safely injects `.context/memory/handoff.md` (<= 2000 chars, skipped on `/fresh`, downgraded to 1-line note if > 14 days old).
  - `PreToolUse`: blocks edits to generated files tracked in `.sync-lock.json` and points to the `.context/` source file.
  - `PostToolUse`: automatically re-syncs all targets right after `.context/` edits.
  - `Stop`: optional one-shot handoff reminder when `memory.stopReminder: true`.
- **MCP Tools (`ctx`)**: `context_status`, `context_sync`, `rules_add`, `rules_explain`, `memory_add_decision`, `memory_handoff`, `memory_search`.
- **Skills**: `/handoff`, `remember`, `/sync-context`.
- **Rule**: `rules/project-memory.md` (`trigger: model_decision` — zero `always_on` overhead).

---

## Security & Governance

- **Protect `.context/` with `CODEOWNERS`**: Add `.context/ @your-org/maintainers` in `.github/CODEOWNERS` so rule changes always require peer review.
- **Secret blocking**: `ctxsync lint`, `rules_add`, `memory_add_decision`, and `memory_handoff` scan for API keys, tokens, and private keys and reject writes containing secrets.
- **Dangerous command audit**: `ctxsync lint` warns on `curl`, `wget`, `rm -rf`, `Invoke-WebRequest`, and `| sh` patterns inside rules.
- **Strict workspace boundary**: The sync engine refuses writes outside the repository root (global profile sync requires explicit `ctxsync sync --global --yes`).
- **No rule deletion via MCP**: Agents can add rules or append decisions, never silently delete rules.

---

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
npm run validate:plugin
npm run build:release   # builds dist/ag-context-sync-v1.0.0.tar.gz + .sha256
```
