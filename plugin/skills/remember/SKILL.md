---
name: remember
description: >-
  Use when the user establishes a reusable coding convention or architectural
  decision ("always...", "never...", "we decided...", "всегда...", "никогда...",
  "мы решили..."). Classifies the statement as either a project rule (rules_add)
  or a decision log entry (memory_add_decision) and confirms with the user before saving.
---

# Remember Rule or Decision

Trigger this skill whenever the user states a lasting project convention, constraint, or architectural choice.

## Step 1: Classify the Statement

Choose the right storage target:

- **Use `rules_add`** when it is an **ongoing behavioral rule** for future code (e.g. "always write tests with vitest", "never use Float for money in Prisma schemas").
  - Pick the narrowest appropriate `activation`:
    - `files` (preferred whenever tied to file types/directories, with `files: [...]` globs)
    - `auto` (when situational, with a clear 1-line `description`)
    - `always` (only for universal repo-wide constraints — respect the `maxAlwaysTokens` budget)
    - `manual` (when invoked explicitly via `@<id>`)
- **Use `memory_add_decision`** when it is an **architectural or design decision with rationale** (e.g. "we chose PostgreSQL integers for money because of rounding errors in reports and rejected Decimal due to client support").
  - Prepare: `title`, `decision`, `why`, optional `rejected`, optional `affects`.

## Step 2: Confirm Before Writing

- Present the exact proposed rule (including `id`, `activation`, `files`/`description`, and body) OR decision entry to the user.
- Ask for explicit confirmation before writing.
- Never include secrets, tokens, or credentials.

## Step 3: Save via MCP

- Call `rules_add` or `memory_add_decision`.
- Both tools validate format/secrets and automatically sync changes to all configured targets (Antigravity, Cursor, Claude Code, GitHub Copilot, `AGENTS.md`).
- Never edit generated IDE files directly (`.agents/rules/`, `.cursor/rules/`, `.claude/rules/`, `.github/instructions/`); always update `.ctxsync_context/`.
