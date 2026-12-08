---
name: export-context
description: >-
  Export all project skills, AGENTS.md, CLAUDE.md, rules, memory, overrides,
  and IDE configurations/settings into a portable ZIP package via the
  context_export MCP tool.
disable-model-invocation: true
---

# Export Context Package (`/export-context`)

Use this skill when the user invokes `/export-context` or asks to package/export all skills, `AGENTS.md`, `CLAUDE.md`, rules, memory, and IDE configurations as a `.zip` archive.

## Workflow

1. **Determine export options**:
   - **Output path**: Use the user's requested path (workspace-relative, e.g. `context-export.zip` or `exports/team-context.zip`). Default to `context-export.zip` if not specified.
   - **Scope**:
     - Default (`includeGenerated: true`): exports `.ctxsync_context/**` plus `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `AGENTS.override.md`, `.agents/`, `.cursor/rules/`, `.claude/`, `.github/copilot-instructions.md`, `.github/instructions/`, `.windsurf/rules/`, `.codex/context/`, and project MCP/settings files, along with `export-manifest.json`.
     - Source-only (`includeGenerated: false`): if the user asks for `.ctxsync_context/` only.

2. **Run export via MCP**:
   - Call `context_export` with `outputPath` and `includeGenerated`.
   - Note that `context_export` automatically scans exported text files for secrets and refuses to write the ZIP if any secret is detected.

3. **Report results**:
   - Show the created `.zip` file path, total file count, archive size in bytes, and a concise breakdown of exported categories (skills, root instructions, rules, memory, configs).
   - If the user wants to export their laptop-wide global profile (`~/.ctxsync_context/`, `~/.gemini/`, `~/.claude/`), guide them to run `npx ctxsync export --global --out global-context-export.zip`.
