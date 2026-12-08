#!/usr/bin/env bash
set -euo pipefail

# Setup & verify Code Agents Context Sync across all harnesses on a fresh Ubuntu VM
# Usage on ctxsync-test-vm:
#   curl -fsSL https://raw.githubusercontent.com/svetamorag/code-agents-context-sync/main/scripts/vm-setup-and-verify.sh | bash

REPO_URL="https://github.com/svetamorag/code-agents-context-sync.git"
WORK_DIR="$HOME/code-agents-context-sync"

echo "==> [1/6] Ensuring Node.js 22 and git are installed..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]; then
  sudo apt-get update -y
  sudo apt-get install -y ca-certificates curl gnupg git
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
echo "    node: $(node -v), npm: $(npm -v)"

echo "==> [2/6] Cloning / updating $REPO_URL..."
if [ -d "$WORK_DIR/.git" ]; then
  git -C "$WORK_DIR" pull --ff-only
else
  git clone "$REPO_URL" "$WORK_DIR"
fi
cd "$WORK_DIR"

echo "==> [3/6] Installing dev dependencies, building all 7 bundles, and running unit tests..."
npm ci --registry=https://registry.npmjs.org
npm run typecheck
npm test

echo "==> [4/6] Running config-driven E2E verification across all 7 harnesses..."
npm run verify:e2e

echo "==> [5/6] Installing real CLI harnesses (Claude Code, OpenAI Codex) on this VM..."
sudo npm install -g @anthropic-ai/claude-code @openai/codex || true
command -v claude >/dev/null 2>&1 && echo "    claude: $(claude --version)" || echo "    claude: not installed"
command -v codex >/dev/null 2>&1 && echo "    codex:  $(codex --version)" || echo "    codex:  not installed"

echo "==> [6/6] Installing Code Agents Context Sync for all harnesses into $HOME and a demo repo..."
DEMO_REPO="$HOME/ctxsync-demo-repo"
rm -rf "$DEMO_REPO"
mkdir -p "$DEMO_REPO"
git -C "$DEMO_REPO" init -q
node "$WORK_DIR/dist/cli.mjs" init --cwd "$DEMO_REPO"
node "$WORK_DIR/dist/cli.mjs" sync --yes --cwd "$DEMO_REPO"
node "$WORK_DIR/dist/cli.mjs" install all --cwd "$DEMO_REPO"
node "$WORK_DIR/dist/cli.mjs" doctor --cwd "$DEMO_REPO"

echo ""
echo "==> VM verification complete!"
echo "    Demo repo ready at: $DEMO_REPO"
echo "    Test Claude Code interactively: cd $DEMO_REPO && claude --plugin-dir ~/.claude/plugins/code-agents-context-sync"
echo "    Test Codex interactively:       cd $DEMO_REPO && codex"
