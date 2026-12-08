# One `.context/`, every harness

Five engineers work on the same repository. One lives in Antigravity. One prefers Claude Code. One runs OpenAI Codex from the terminal, another works in xAI's Grok Build (`grok` CLI), and the fifth stays inside VS Code with GitHub Copilot—with Cursor open on a second monitor for quick refactors.

None of them is going to switch tools because someone asked nicely in Slack. And for the first few weeks, nobody has to. Each engineer writes down the repo's conventions where their own tool looks for them: `AGENTS.md`, `CLAUDE.md`, `.grok/GROK.md`, `.cursor/rules/*.mdc`, `.github/copilot-instructions.md`, `.agents/rules/*.md`.

Then a rule changes. The team switches its test command, or stops using floats for money, or changes how database migrations get reviewed. One engineer updates the file their harness reads and merges the PR. The other three files do not move.

Because prose instructions have no compiler, nothing breaks in CI. A stale copy only surfaces a week later, when another engineer's agent follows last month's convention with complete confidence and opens a pull request that looks plausible right up until review.

## Why the files drift apart

Every harness reads project instructions from its own path, with its own frontmatter and scoping rules:

| Harness | Primary instruction files | Cross-tool behavior |
| :--- | :--- | :--- |
| **Codex (OpenAI)** | `AGENTS.md` (root + subdirectories), `AGENTS.override.md` | Merges hierarchy from home/root down to working directory within a byte budget; `AGENTS.override.md` holds local overrides. |
| **Grok Build (xAI)** | `AGENTS.md`, `.grok/GROK.md`, `.grok/skills/` | Reads `AGENTS.md` recursively and also picks up `CLAUDE.md` / `.claude/rules/` for compatibility; `.grok/config.toml` and `.grok/hooks/` hold MCP and lifecycle hooks. |
| **Claude Code** | `CLAUDE.md`, `.claude/rules/`, `CLAUDE.local.md` | Supports `@path` imports. Falls back to `AGENTS.md` only when no `CLAUDE.md` (or `CLAUDE.local.md`) exists. |
| **GitHub Copilot** | `AGENTS.md`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md` | Supports repo-wide instructions plus glob-scoped `applyTo` files. |
| **Google Antigravity** | `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md` | Walks from the workspace up to the repo root; supports `trigger` modes (`always_on`, `model_decision`, `glob`, `manual`). |
| **Cursor** | `AGENTS.md`, `.cursor/rules/**/*.mdc` | Uses `alwaysApply`, `globs`, and `description` frontmatter. |

Teams usually try two fixes before reaching for a tool.

The first is keeping `AGENTS.md` canonical and putting `@AGENTS.md` at the top of `CLAUDE.md`. That is a good starting point—it avoids the Claude Code fallback trap (where adding any `CLAUDE.md` silently stops Claude from reading `AGENTS.md`), and it works cleanly on Windows. It stops helping the moment you also need path-scoped rules across `.agents/rules/`, `.claude/rules/`, `.cursor/rules/`, and `.github/instructions/`, or shared skills and session handoffs.

The second is symlinks: commit `AGENTS.md` as the real file and symlink the rest to it. That works in a small macOS/Linux repo where every agent should see identical text. It breaks on Windows without symlink privileges, trips up file watchers, and leaves no clean place for harness-specific instructions.

## One source of truth: `.context/` and `ctxsync`

**AG Context Sync (`ctxsync` / `ag-context-sync`)** takes the third path: keep one plain-Markdown source directory—`.context/`—inside the repository, and compile it deterministically into the native format each harness expects.

```text
.context/
├── context.json          # enabled targets, token budgets, memory settings
├── AGENTS.md             # shared repo-wide instructions
├── rules/*.md            # scoped rules (always | auto | files | manual)
├── skills/<name>/        # portable Agent Skills
├── overrides/<tool>.md   # harness-specific notes (claude.md, antigravity.md, ...)
└── memory/
    ├── decisions.md      # short architectural decision log (D-NNN)
    └── handoff.md        # current work-in-progress handoff
```

The compiler is pure Node.js, offline, and has no LLM inside it. Running `ctxsync sync` produces idiomatic files rather than blind copies: `AGENTS.md` gets the shared baseline, `CLAUDE.md` imports `@AGENTS.md` and appends `.context/overrides/claude.md`, Cursor receives `.mdc` frontmatter, Copilot receives `applyTo` files, and Antigravity receives `.agents/rules/*.md`. A SHA-256 lock file (`.context/.sync-lock.json`) tracks every generated file so `ctxsync` refuses to silently overwrite hand-edited files.

Personal preferences stay out of the repo entirely—in `~/.claude/CLAUDE.md`, `AGENTS.override.md`, `CLAUDE.local.md`, or an explicit personal profile (`ctxsync sync --global --yes`).

## Getting a team started

Putting `.context/` into a repository is a one-time setup done by one engineer:

```bash
git pull
npx ctxsync import      # pulls in existing CLAUDE.md, .cursor/rules/, .agents/, etc.
                        # (or `npx ctxsync init` on a new repo)
npx ctxsync sync --yes  # generates native files for every configured harness
git add .context AGENTS.md CLAUDE.md .agents .cursor .claude .github
git commit -m "Add shared agent context"
git push
```

The moment that commit lands, every teammate gets `.context/` and every generated file on `git pull`.

## Why install the plugin—and do you need it for every project?

It helps to separate **the data** from **the automation**.

- **The data** (`.context/` and the generated files) always lives **inside each project repository**.
- **The plugin** is the automation layer that runs inside your harness: lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`), the `ctx` MCP server, and four slash commands (`/remember`, `/handoff`, `/sync-context`, `/export-context`).

You do **not** have to install the plugin for every project. You have two choices:

1. **Install once globally on your machine (recommended):**
   ```bash
   ctxsync install antigravity   # or claude, codex, grok, cursor, windsurf, or all
   ```
   Installed once, it activates automatically in every repository that has a `.context/` folder and stays silent everywhere else.

2. **Commit the plugin into the repository for zero teammate setup:**
   ```bash
   ctxsync install all --project
   ```
   This writes the repo-local plugin, hooks, MCP config, and skills for Antigravity (`.agents/plugins/`), Claude Code (`.mcp.json`, `.claude/`), Codex (`.codex/`), Grok Build (`.grok/`), Cursor (`.cursor/`), Copilot (`.vscode/mcp.json`, `.github/`), and Windsurf (`.windsurf/`) straight into the repo. Anyone who clones the repository gets the full workflow immediately.

## What if your teammates never install the plugin?

Nothing breaks. This works even if **you are the only person on the team** who installs it.

Because `ctxsync sync` commits each harness's native files to git, teammates without the plugin—and even without Node.js—still receive every rule, skill, and handoff on `git pull`. Claude Code reads `CLAUDE.md` and `.claude/rules/`; Codex reads `AGENTS.md` and `.agents/skills/`; Grok Build reads `AGENTS.md`, `.grok/GROK.md`, and `.grok/skills/`; Cursor reads `.cursor/rules/`; Copilot reads `.github/`.

The only things teammates without the plugin miss are the live conveniences: slash commands, automatic re-syncing on save, and the `PreToolUse` hook that stops an agent from editing a generated file directly.

If a teammate without the plugin edits a generated file in a pull request—say `.cursor/rules/api.mdc`—you pull their change back into `.context/` and re-sync every other harness with one command:

```bash
ctxsync adopt .cursor/rules/api.mdc
```

And one line in CI prevents silent drift regardless of who has the plugin installed:

```yaml
- run: npx --yes ctxsync@1 sync --check
```

## Who edits `.context/`?

Both humans and AI agents. `.context/` is just Markdown and JSON in git.

- **With the plugin installed:** Your agent edits `.context/` on your behalf when you run `/remember` or `/handoff` (previewing changes before writing), or you edit the files directly in your editor. Either way, the `PostToolUse` hook re-syncs all targets immediately, and the `PreToolUse` hook blocks direct edits to generated files.
- **Without the plugin installed:** Anyone—human or agent—can still edit `.context/` directly, then run `npx ctxsync sync` before committing (or let CI catch the diff). Teammates who only consume the team's rules never need to touch `.context/` at all.

The point is not to force every developer onto the same harness. It is to let everyone keep the tool they work fastest in, while making sure the repository's rules only have to be written—and updated—in one place.
