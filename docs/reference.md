# Code Agents Context Sync (`ctxsync`) — Complete Reference

Complete reference for the `ctxsync` CLI, harness plugins, slash commands, MCP server (`ctx`), hooks, `.ctxsync_context/` structure, and programmatic JavaScript/TypeScript API.

---

## `.ctxsync_context/` Directory Structure

```text
.ctxsync_context/
├── context.json          # targets, inlineAlwaysRules, memory & lint options
├── AGENTS.md             # repository-wide always-on guidelines
├── rules/
│   ├── database.md       # activation: always | auto | files | manual
│   └── typescript.md
├── skills/
│   └── deploy-staging/
│       ├── SKILL.md
│       └── scripts/...
├── overrides/            # tool-specific instructions (antigravity.md, claude.md, grok.md, ...)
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
targets: [antigravity, cursor, claude, copilot, codex, grok, windsurf]
---

- Store monetary amounts as integer minor units (`Int`), never `Float`.
- Every migration must include a reversible `down.sql`.
```

### How `AGENTS.md` and `CLAUDE.md` Stay Idiomatic

- **`AGENTS.md`** receives repository-wide guidelines from `.ctxsync_context/AGENTS.md` plus shared `always` rules (when `inlineAlwaysRules: true`).
- **`CLAUDE.md`** avoids duplicating `AGENTS.md`: it imports `@AGENTS.md`, imports `@.ctxsync_context/memory/handoff.md`, adds backtick pointers (`` `.claude/context/<id>.md` ``) for `decisions.md` and degraded `auto` rules, and appends `.ctxsync_context/overrides/claude.md`.
- **Tool-specific guidance** lives in `.ctxsync_context/overrides/<tool>.md` (`antigravity.md`, `claude.md`, `cursor.md`, `copilot.md`, `codex.md`, `grok.md`, `windsurf.md`) or via `targets: [...]` in rule frontmatter.
- **No silent overwrites**: pre-existing unmanaged files are flagged as `foreign` until you run `ctxsync import`, review `.ctxsync_context/`, and confirm with `ctxsync sync --yes`.

---

## 1. CLI Commands (`ctxsync`)

### Global Options

| Flag | Applies to | Description |
|---|---|---|
| `--cwd <path>` | All repo commands | Target a specific repository directory instead of the current working directory. |
| `--home <path>` | `init --global`, `sync --global`, `export --global`, `install`, `uninstall` | Override the home directory used for global operations (defaults to `os.homedir()`). |
| `-y`, `--yes` | `sync`, `watch` | Confirm replacing pre-existing unmanaged (`foreign`) files, or confirm `--global` writes. |
| `-h`, `--help` | Any command / `ctxsync help` | Print CLI usage and exit `0`. |
| `-v`, `--version` | Top-level | Print `ctxsync` version and exit `0`. |

### Subcommands

| Command & Flags | Exit Code | What It Does |
|---|---|---|
| `ctxsync init [--global] [--home <dir>]` | `0` ok, `1` error | Scaffolds `.ctxsync_context/` (`context.json`, starter `AGENTS.md`, example `rules/code-style.md`, `memory/`) without overwriting existing files. With `--global`, initializes `~/.ctxsync_context/`. |
| `ctxsync import [--from <a,b,...>] [--dry-run]` | `0` ok, `1` error | Scans existing IDE locations (`.agents/rules/`, `.agents/skills/`, `.agent/skills/`, `.cursor/rules/**/*.mdc`, `CLAUDE.md`, `.claude/rules/`, `.claude/skills/`, `.github/copilot-instructions.md`, `.github/instructions/`, `AGENTS.md`, `GEMINI.md`, `.windsurf/rules/`, `AGENTS.override.md`, `.grok/rules/*.md`) and imports them into `.ctxsync_context/`. Deduplicates `>= 90%` similar rules, prints inline diffs for partially diverging rules (`<!-- ctxsync: merge conflict -->`), and never deletes originals. |
| `ctxsync sync [--check] [--dry-run] [--yes\|-y] [--force] [--global] [--home <dir>]` | `0` clean, `1` drift/conflict/error | Renders `.ctxsync_context/` through all enabled adapters using 3-way SHA-256 comparison (render vs. `.sync-lock.json` vs. disk) and writes files atomically:<br>• **Merge conflict guard**: Aborts (`exit 1`) on unresolved merge conflicts unless `--force` is passed.<br>• `--dry-run`: Preview planned actions without touching disk.<br>• `--check`: Read-only CI/pre-commit drift check.<br>• `--yes` (`-y`): Confirm overwriting pre-existing `foreign` files or `--global` writes.<br>• `--force`: Overwrite manually edited `conflict` files, delete modified stale files, and bypass the merge-conflict guard.<br>• `--global`: Sync `~/.ctxsync_context/` into `~/.gemini/` and `~/.claude/`. |
| `ctxsync diff` | `0` ok, `1` error | Prints a line-by-line unified diff of every file `ctxsync sync` would create, update, conflict on, or delete. |
| `ctxsync adopt <file>` | `0` ok, `1` error | Parses a manually edited generated file via its owning adapter, copies changes back to `.ctxsync_context/`, saves unrecognized tool-specific frontmatter to `.ctxsync_context/overrides/<tool>.md`, and immediately re-syncs all targets. |
| `ctxsync explain <file>` | `0` ok, `1` error | Evaluates which rules apply to a repository-relative file path across every enabled target adapter, including explicit `[DEGRADED: ...]` notes and memory status. |
| `ctxsync lint` | `0` no errors, `1` lint errors | Runs static and security checks: unresolved merge conflicts, per-adapter file byte limits (`24,000` B Antigravity, `12,000` B Windsurf), combined always-on token estimate vs. `lint.maxAlwaysTokens` (default `8,000`), empty bodies / weak descriptions, overlapping or contradictory rules, leaked secrets (`error`), risky shell commands (`curl`, `wget`, `rm -rf`, `Invoke-WebRequest`, `\| sh`), and memory line limits. |
| `ctxsync watch [--yes\|-y]` | `0` on SIGINT/SIGTERM | Watches `.ctxsync_context/` recursively (debounced) and re-syncs automatically on edits. |
| `ctxsync hook install` | `0` ok, `1` error | Idempotently installs a `ctxsync sync --check` block into `.git/hooks/pre-commit`. |
| `ctxsync install <harness\|all> [--global\|--project] [--home <dir>] [--dry-run]` | `0` ok, `1` error | Installs the native plugin, MCP server (`ctx`), lifecycle hooks, and slash commands/skills for `antigravity`, `claude`, `codex`, `grok`, `cursor`, `copilot`, `windsurf`, or `all`. Safely merges into existing JSON/TOML configs without overwriting unrelated entries. |
| `ctxsync uninstall <harness\|all> [--global\|--project] [--home <dir>] [--dry-run]` | `0` ok, `1` error | Cleanly removes Code Agents Context Sync plugin files, hooks, and MCP entries for the target harness(es) while preserving unrelated user configuration. |
| `ctxsync mcp` | `0` on EOF | Starts the local stdio JSON-RPC 2.0 MCP server exposing all 8 Code Agents Context Sync tools. |
| `ctxsync doctor [--mcp]` | `0` ok | Prints workspace health: `.ctxsync_context/` counts, targets, drift, unresolved merge conflicts, degradations, always-on token footprint, lint counts, and plugin status across all 7 harnesses. Pass `--mcp` to print manual MCP config snippets. |
| `ctxsync export [--out\|-o <file.zip>] [--source-only] [--global] [--home <dir>] [--allow-secrets]` | `0` ok, `1` error | Exports skills, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, rules, memory, overrides, and IDE configs plus `export-manifest.json` into a deterministic ZIP archive (blocks export if secrets are detected unless `--allow-secrets` is passed). |
| `ctxsync eject` | `0` ok, `1` error | Strips `<!-- ctxsync: generated from ... -->` markers from lock-tracked files and deletes `.ctxsync_context/.sync-lock.json`, leaving all generated files intact as normal editable files. |
| `ctxsync help` | `0` | Displays CLI usage. |

---

## 2. Harness Slash Commands & Modifiers

| Command | How It Triggers | What It Does |
|---|---|---|
| `/handoff` | Manual only (`disable-model-invocation: true`) | Summarizes the current session (`goal`, `done`, `next`, optional `doNotTouch` & `questions`), previews the draft for confirmation, and writes `.ctxsync_context/memory/handoff.md` (`<= 40` lines) via `memory_handoff`. |
| `/sync-context` | Manual or model-assisted | Runs `context_status`, surfaces unresolved `mergeConflicts`, previews the `context_sync` dry-run plan, and applies changes after confirmation. |
| `/export-context` | Manual only (`disable-model-invocation: true`) | Calls `context_export` to package rules, skills, memory, and IDE configs into a `.zip` archive (rejects secrets). |
| `/remember` | Manual or automatic on conventions (*"always..."*, *"never..."*, *"we decided..."*) | Classifies a statement as either an ongoing coding rule (`rules_add`) or an architectural decision (`memory_add_decision`), previews it for confirmation, and saves + syncs across all targets. |
| `/fresh` *(prompt modifier)* | Include `/fresh` in your first prompt | Tells the `SessionStart` hook to skip injecting `.ctxsync_context/memory/handoff.md` when starting an unrelated task. |

---

## 3. MCP Server Tools (Server `ctx`)

Exposed over stdio JSON-RPC 2.0 via `node <plugin>/scripts/ctxsync.mjs mcp` (or `ctxsync mcp`). Every tool accepts an optional `workspacePath` parameter. There is intentionally **no rule-deletion tool**.

| MCP Tool | Arguments | What It Does |
|---|---|---|
| `context_status` | `workspacePath?` | Returns JSON status of `.ctxsync_context/`, targets, drift details, `mergeConflicts`, degraded rules, always-on token count vs. limit, and lint issues. |
| `context_sync` | `apply?` (default `false`), `yes?` (default `false`), `force?` (default `false`), `workspacePath?` | Dry-run sync plan (`apply: false`) or atomic write (`apply: true`); refuses to write while unresolved merge conflicts exist unless `force: true`. |
| `rules_add` | `id`, `activation` (`always\|auto\|files\|manual`), `body`, `description?`, `files?`, `targets?`, `workspacePath?` | Validates kebab-case `id`, rejects secrets, writes `.ctxsync_context/rules/<id>.md`, and immediately syncs all targets. |
| `rules_explain` | `path`, `workspacePath?` | Returns per-target breakdown of active/conditional rules and degradations for `path`. |
| `memory_add_decision` | `title`, `decision`, `why`, `rejected?`, `affects?`, `source?`, `workspacePath?` | Rejects secrets, assigns the next sequential `D-NNN` ID, prepends a `<= 6`-line entry to `.ctxsync_context/memory/decisions.md`, and syncs targets. |
| `memory_handoff` | `goal`, `done[]`, `next[]`, `doNotTouch[]?`, `questions[]?`, `source?`, `workspacePath?` | Rejects secrets, enforces the `<= 40`-line cap, overwrites `.ctxsync_context/memory/handoff.md`, and syncs targets. |
| `memory_search` | `q`, `workspacePath?` | Searches `.ctxsync_context/memory/decisions.md`, `handoff.md`, `.ctxsync_context/rules/*.md`, and `.ctxsync_context/AGENTS.md`, returning ranked snippets with IDs. |
| `context_export` | `outputPath?`, `includeGenerated?` (default `true`), `workspacePath?` | Exports context, skills, memory, and IDE configs into a deterministic ZIP inside the workspace (rejects secrets and path traversal). |

---

## 4. Harness Bundles & Lifecycle Hooks

All 4 hook scripts (`on-session-start.mjs`, `guard-generated.mjs`, `on-source-change.mjs`, `on-stop.mjs`) accept `--harness <antigravity|claude|codex|grok|cursor|copilot|windsurf>` or auto-detect the harness from stdin. All hooks fail open so a hook error never blocks your work.

| Harness | Built Bundle (`dist/`) | Native Components |
|---|---|---|
| **Antigravity** | `dist/code-agents-context-sync/` | `plugin.json`, `mcp_config.json`, `hooks.json` (4 hooks), 4 skills, `rules/project-memory.md` |
| **Claude Code** | `dist/claude-code-plugin/` | `.claude-plugin/plugin.json` + `icon.png`, `.mcp.json`, `hooks/hooks.json` (4 hooks), 4 skills |
| **OpenAI Codex CLI** | `dist/codex-plugin/` | `plugin.json`, `mcp.json` + `config.toml.snippet`, `hooks/hooks.json` (4 hooks), 4 skills |
| **xAI Grok Build (`grok`)** | `dist/grok-plugin/` | `plugin.json`, `mcp.json` + `config.toml.snippet`, `hooks/hooks.json` (4 hooks), 4 skills |
| **Cursor** | `dist/cursor-plugin/` | `.cursor-plugin/plugin.json`, `mcp.json`, `hooks/hooks.json` (4 hooks), 4 skills, 4 `/commands`, `rules/project-memory.mdc` |
| **GitHub Copilot / VS Code** | `dist/copilot-bundle/` | `.vscode/mcp.json`, `.github/hooks/ctxsync.json` (3 hooks), 4 skills, 4 `.prompt.md` files, `project-memory.instructions.md` |
| **Windsurf** | `dist/windsurf-bundle/` | `mcp_config.json`, `hooks.json` (`pre_write_code` exit-2 guard, `post_write_code` auto-sync), 4 workflows, `rules/project-memory.md` |

---

## 5. Programmatic API (`import { ... } from "ctxsync"`)

Exported from `dist/index.mjs` (TypeScript declarations in `dist/types/index.d.ts`):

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

## 6. Security & Governance

- **Protect `.ctxsync_context/` with `CODEOWNERS`**: This repo ships `.github/CODEOWNERS` as an example—add `.ctxsync_context/ @your-org/maintainers` so rule changes require review.
- **Secret blocking**: `ctxsync lint`, `ctxsync export`, `rules_add`, `memory_add_decision`, and `memory_handoff` scan for API keys, tokens, and private keys and reject writes containing secrets.
- **Dangerous command audit**: `ctxsync lint` warns on `curl`, `wget`, `rm -rf`, `Invoke-WebRequest`, and `| sh` patterns inside rules.
- **Strict workspace boundary**: The sync engine refuses writes outside the repository root (including through symlinks). Global sync requires explicit `ctxsync sync --global --yes`.
- **No rule deletion via MCP**: Agents can add rules or append decisions, never silently delete rules.

---

## 7. Development & npm Scripts

| Script | Description |
|---|---|
| `npm run typecheck` | Run strict TypeScript typechecking (`tsc --noEmit`). |
| `npm run build` | Bundle `dist/index.mjs`, `dist/cli.mjs`, `dist/types/*.d.ts`, and all 7 self-contained harness bundles. |
| `npm run build:plugin` | Rebuild all 7 harness plugin bundles in `dist/`. |
| `npm run build:release` | Full build + create `.tar.gz` release archives and `.sha256` checksums for all 7 harness bundles. |
| `npm run validate:plugin` | Run `agy plugin validate --strict ./dist/code-agents-context-sync`. |
| `npm test` | Build and execute `node --test tests/*.test.mjs` (49 tests across 7 suites). |
| `npm run verify:e2e` | Run config-driven E2E MCP + hook verification across all 7 harnesses (15 checks). |
| `npm run check` | Run full local gate: `typecheck` → `test` → `verify:e2e` → `validate:plugin`. |
