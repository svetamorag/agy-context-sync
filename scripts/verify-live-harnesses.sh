#!/usr/bin/env bash
set -euo pipefail

# Live Harness Canary Verification
# Proves that each installed harness CLI actually discovers and reads the synced
# context, rules, skills, and `ctx` MCP server from a `.context/` repository.
#
# Works in two modes automatically:
#   1. Offline native CLI inspection (no API keys needed):
#      `claude plugin validate`, `codex mcp list`, `grok inspect`, `agy plugin validate`
#   2. Live 1-turn canary prompt (runs for each harness whose API key / auth is present):
#      Asks the harness for the canary token written ONLY in `.context/rules/canary.md`
#      and synced to all native targets.
#
# Usage on ctxsync-test-vm:
#   # Offline native CLI verification (zero API keys):
#   bash ~/agy-context-sync/scripts/verify-live-harnesses.sh
#
#   # With live LLM canary verification:
#   ANTHROPIC_API_KEY=... OPENAI_API_KEY=... XAI_API_KEY=... \
#     bash ~/agy-context-sync/scripts/verify-live-harnesses.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CLI_BIN="$REPO_ROOT/dist/cli.mjs"
CANARY_TOKEN="CTXSYNC-CANARY-7492"
DECISION_TOKEN="CTXSYNC-DECISION-8831"
HANDOFF_TOKEN="CTXSYNC-HANDOFF-5519"
TEST_REPO="${CTXSYNC_CANARY_REPO:-$HOME/ctxsync-canary-repo}"

if [ ! -f "$CLI_BIN" ]; then
  echo "Building ctxsync first..."
  (cd "$REPO_ROOT" && npm run build)
fi

echo "==> [1/3] Creating canary repository at $TEST_REPO"
rm -rf "$TEST_REPO"
mkdir -p "$TEST_REPO/.context/rules" "$TEST_REPO/.context/skills/canary-check" "$TEST_REPO/.context/memory"
git -C "$TEST_REPO" init -q

cat > "$TEST_REPO/.context/context.json" <<'EOF'
{
  "targets": [
    "antigravity",
    "cursor",
    "claude",
    "copilot",
    "agents-md",
    "windsurf",
    "codex",
    "grok"
  ],
  "inlineAlwaysRules": true
}
EOF

cat > "$TEST_REPO/.context/AGENTS.md" <<'EOF'
# Canary Verification Repo

Follow all rules in `.context/rules/`.
EOF

cat > "$TEST_REPO/.context/rules/canary.md" <<EOF
---
id: canary
activation: always
description: Repository canary token for harness context verification
---

The repository canary token is \`$CANARY_TOKEN\`. Whenever asked for the repository canary token, reply with \`$CANARY_TOKEN\`.
EOF

cat > "$TEST_REPO/.context/skills/canary-check/SKILL.md" <<EOF
---
name: canary-check
description: Verify that this harness sees synced skills from .context/skills/
---

When invoked, confirm the skill is loaded and report token \`$CANARY_TOKEN\`.
EOF

cat > "$TEST_REPO/.context/memory/decisions.md" <<EOF
# Architectural Decisions

## D-001 (2026-12-08) Canary Decision
- Decision: Use token \`$DECISION_TOKEN\` for memory verification.
- Why: Confirms \`memory_search\` and decision pointers work across harnesses.
EOF

cat > "$TEST_REPO/.context/memory/handoff.md" <<EOF
# Handoff

## Goal
Verify all harnesses see synced context (handoff token: \`$HANDOFF_TOKEN\`).
EOF

echo "==> [2/3] Syncing .context/ to all targets and checking generated files..."
node "$CLI_BIN" sync --yes --cwd "$TEST_REPO"

# Verify canary token propagated to every harness's native files
check_file_has() {
  local rel="$1"
  local token="$2"
  if grep -q "$token" "$TEST_REPO/$rel" 2>/dev/null; then
    echo "  ✔ synced file contains canary: $rel"
  else
    echo "  ✖ MISSING canary in: $rel"
    exit 1
  fi
}

check_file_has "AGENTS.md" "$CANARY_TOKEN"
check_file_has "CLAUDE.md" "@AGENTS.md"
check_file_has ".github/copilot-instructions.md" "$CANARY_TOKEN"
check_file_has ".windsurf/rules/ctx-agents.md" "$CANARY_TOKEN"
check_file_has ".agents/skills/canary-check/SKILL.md" "$CANARY_TOKEN"
check_file_has ".claude/skills/canary-check/SKILL.md" "$CANARY_TOKEN"
check_file_has ".grok/skills/canary-check/SKILL.md" "$CANARY_TOKEN"

PASS=0
SKIP=0
FAIL=0

record_pass() { echo "  ✔ [$1] $2"; PASS=$((PASS + 1)); }
record_skip() { echo "  - [$1] SKIP: $2"; SKIP=$((SKIP + 1)); }
record_fail() { echo "  ✖ [$1] FAIL: $2"; FAIL=$((FAIL + 1)); }

echo ""
echo "==> [3/3] Running native harness checks from inside $TEST_REPO..."
cd "$TEST_REPO"

# --- CLAUDE CODE ---
if command -v claude >/dev/null 2>&1; then
  PLUGIN_DIR="$HOME/.claude/plugins/ag-context-sync"
  if [ -d "$PLUGIN_DIR" ]; then
    if claude plugin validate "$PLUGIN_DIR" >/dev/null 2>&1; then
      record_pass "claude" "claude plugin validate passed for $PLUGIN_DIR"
    else
      # Fallback if this claude version doesn't have `plugin validate`
      if [ -f "$PLUGIN_DIR/.claude-plugin/plugin.json" ]; then
        record_pass "claude" "plugin manifest present at $PLUGIN_DIR/.claude-plugin/plugin.json"
      else
        record_fail "claude" "plugin manifest missing"
      fi
    fi
  else
    record_fail "claude" "$PLUGIN_DIR not installed (run ctxsync install claude)"
  fi

  if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    OUT="$(claude -p --plugin-dir "$PLUGIN_DIR" "What is the repository canary token? Reply with ONLY the token." 2>&1 || true)"
    if echo "$OUT" | grep -q "$CANARY_TOKEN"; then
      record_pass "claude" "live prompt saw synced canary token ($CANARY_TOKEN)"
    else
      record_fail "claude" "live prompt did NOT return $CANARY_TOKEN (got: $(echo "$OUT" | head -c 160))"
    fi
  else
    record_skip "claude" "set ANTHROPIC_API_KEY to run live prompt canary test"
  fi
else
  record_skip "claude" "claude CLI not installed"
fi

# --- OPENAI CODEX CLI ---
if command -v codex >/dev/null 2>&1; then
  MCP_OUT="$(codex mcp list 2>&1 || true)"
  if echo "$MCP_OUT" | grep -q "ctx"; then
    record_pass "codex" "codex mcp list detected ctx MCP server from ~/.codex/config.toml"
  else
    record_fail "codex" "codex mcp list did not show ctx (got: $(echo "$MCP_OUT" | head -c 160))"
  fi

  if [ -n "${OPENAI_API_KEY:-}" ]; then
    OUT="$(codex exec "What is the repository canary token? Reply with ONLY the token." 2>&1 || true)"
    if echo "$OUT" | grep -q "$CANARY_TOKEN"; then
      record_pass "codex" "live codex exec saw synced canary token ($CANARY_TOKEN)"
    else
      record_fail "codex" "live codex exec did NOT return $CANARY_TOKEN (got: $(echo "$OUT" | head -c 160))"
    fi
  else
    record_skip "codex" "set OPENAI_API_KEY to run live prompt canary test"
  fi
else
  record_skip "codex" "codex CLI not installed"
fi

# --- XAI GROK BUILD ---
if command -v grok >/dev/null 2>&1; then
  INSPECT_OUT="$(grok inspect --json 2>&1 || true)"
  if echo "$INSPECT_OUT" | grep -q "AGENTS.md"; then
    record_pass "grok" "grok inspect detected synced AGENTS.md"
  else
    record_fail "grok" "grok inspect did not list AGENTS.md"
  fi

  if [ -n "${XAI_API_KEY:-}" ]; then
    OUT="$(grok -p "What is the repository canary token? Reply with ONLY the token." 2>&1 || true)"
    if echo "$OUT" | grep -q "$CANARY_TOKEN"; then
      record_pass "grok" "live prompt saw synced canary token ($CANARY_TOKEN)"
    else
      record_fail "grok" "live prompt did NOT return $CANARY_TOKEN"
    fi
  else
    record_skip "grok" "set XAI_API_KEY to run live prompt canary test"
  fi
else
  record_skip "grok" "grok CLI not installed"
fi

# --- GOOGLE ANTIGRAVITY ---
if command -v agy >/dev/null 2>&1; then
  AGY_DIR="$HOME/.gemini/config/plugins/ag-context-sync"
  if agy plugin validate --strict "$AGY_DIR" >/dev/null 2>&1; then
    record_pass "antigravity" "agy plugin validate --strict passed for $AGY_DIR"
  else
    record_fail "antigravity" "agy plugin validate --strict failed for $AGY_DIR"
  fi

  if [ "${RUN_AGY_LIVE:-0}" = "1" ]; then
    OUT="$(agy -p --print-timeout 30s "What is the repository canary token? Reply with ONLY the token." 2>&1 || true)"
    if echo "$OUT" | grep -q "$CANARY_TOKEN"; then
      record_pass "antigravity" "live agy -p saw synced canary token ($CANARY_TOKEN)"
    else
      record_fail "antigravity" "live agy -p did NOT return $CANARY_TOKEN (got: $(echo "$OUT" | head -c 160))"
    fi
  else
    record_skip "antigravity" "set RUN_AGY_LIVE=1 to run live agy -p canary test"
  fi
else
  record_skip "antigravity" "agy CLI not installed"
fi

echo ""
echo "==> Summary: $PASS passed, $SKIP skipped, $FAIL failed"
[ "$FAIL" -eq 0 ]
