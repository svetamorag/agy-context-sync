---
name: handoff
description: >-
  Summarize the current work session and update .ctxsync_context/memory/handoff.md via
  the memory_handoff MCP tool so the next session in Antigravity, Claude Code,
  Cursor, or GitHub Copilot can pick up immediately without re-explaining context.
disable-model-invocation: true
---

# Project Handoff (`/handoff`)

Use this workflow when the user invokes `/handoff` or asks to write a handoff note before ending a session or switching IDEs/agents.

## Steps

1. **Gather session state**:
   - **Goal**: 1 concise sentence stating what we are accomplishing.
   - **Done**: Concrete completed changes, verified tests, and modified paths.
   - **Next**: Ordered list of immediate next steps with specific file paths.
   - **Do not touch** *(optional)*: Legacy paths, constraints, or invariants that must not be altered.
   - **Open questions** *(optional)*: Unresolved decisions for the next session.

2. **Keep it concise and secret-free**:
   - Total output MUST stay within **40 lines** (ideally 8–20 lines).
   - Never include API keys, tokens, passwords, or private credentials.

3. **Preview before writing**:
   - Show the exact proposed handoff summary to the user first and ask for confirmation or edits.

4. **Write & sync via MCP**:
   - After user approval, call the `memory_handoff` MCP tool with `goal`, `done`, `next`, optional `doNotTouch`, optional `questions`, and `source: "Antigravity"`.
   - `memory_handoff` overwrites `.ctxsync_context/memory/handoff.md` and syncs updates to all enabled targets (Cursor `ctx-handoff.mdc`, Copilot `copilot-instructions.md`, Claude Code `@.ctxsync_context/memory/handoff.md`).
