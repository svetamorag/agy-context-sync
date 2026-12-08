---
name: sync-context
description: >-
  Inspect .ctxsync_context/ synchronization status, check for drift or degraded rules,
  import existing IDE rules, and apply updates across Antigravity, Cursor,
  Claude Code, GitHub Copilot, and AGENTS.md after user confirmation.
---

# Sync Project Context (`/sync-context`)

Use this skill when the user wants to inspect, initialize, import, or synchronize shared project rules, skills, and memory across IDEs.

## Workflow

1. **Check current status**:
   - Call `context_status` via MCP.
   - If `.ctxsync_context/` does **not** exist yet:
     - Ask whether the user wants to import existing rules (`npx ctxsync import`) or initialize a fresh `.ctxsync_context/` (`npx ctxsync init`).
     - Explain that `import` preserves originals until the user confirms the first `npx ctxsync sync --yes`.

2. **Resolve any unresolved merge conflicts first**:
   - Check `mergeConflicts` returned by `context_status` or `context_sync` (`apply: false`).
   - If `mergeConflicts` is non-empty, **immediately show every conflicting file and its competing variants** to the user (note that `context_sync` refuses to apply while unresolved conflict markers remain).
   - Offer to reconcile them: consolidate shared instructions into `.ctxsync_context/AGENTS.md` / `.ctxsync_context/rules/<id>.md`, move tool-specific guidance into `.ctxsync_context/overrides/<tool>.md`, and remove the `<!-- ctxsync: merge conflict -->` block after user approval.

3. **Preview the sync plan**:
   - Call `context_sync` with `apply: false`.
   - Show the user:
     - Files to create, update, or delete
     - Any generated-file conflicts (manual edits in generated files — suggest `npx ctxsync adopt <file>` to keep the edit, or `--force` to overwrite)
     - Any degraded rules (e.g. `auto` or `manual` rules in Claude Code / Copilot)
     - Any lint errors or `maxAlwaysTokens` warnings from `context_status`.

4. **Apply after approval**:
   - Wait for the user's explicit confirmation.
   - Call `context_sync` with `apply: true` (pass `yes: true` if replacing pre-existing unmanaged target files after import).
   - Report the written/deleted files and remind the user to commit `.ctxsync_context/` and generated files together (or configure CI with `npx --yes ctxsync@1 sync --check`).
