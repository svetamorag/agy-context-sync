import * as fs from "node:fs";
import * as path from "node:path";
import { assertInsideRoot } from "./paths.js";

const HOOK_MARKER_START = "# >>> ctxsync pre-commit >>>";
const HOOK_MARKER_END = "# <<< ctxsync pre-commit <<<";

const HOOK_SNIPPET = `${HOOK_MARKER_START}
if command -v ctxsync >/dev/null 2>&1; then
  ctxsync sync --check
elif command -v npx >/dev/null 2>&1; then
  npx --no-install ctxsync sync --check || npx --yes ctxsync@1 sync --check
else
  echo "ctxsync: Node.js/npx not found; skipping sync check" >&2
fi
${HOOK_MARKER_END}
`;

export interface InstallGitHookResult {
  hookPath: string;
  status: "installed" | "already-installed" | "updated";
}

/**
 * Install `ctxsync sync --check` into `.git/hooks/pre-commit` safely and idempotently,
 * preserving any pre-existing hook commands.
 */
export function installGitPreCommitHook(repoRoot: string): InstallGitHookResult {
  const resolvedRoot = path.resolve(repoRoot);
  const gitDir = path.join(resolvedRoot, ".git");
  if (!fs.existsSync(gitDir)) {
    throw new Error(`No .git directory found at ${resolvedRoot}. Run inside a Git repository.`);
  }

  const hooksDir = path.join(gitDir, "hooks");
  assertInsideRoot(resolvedRoot, ".git/hooks/pre-commit");
  fs.mkdirSync(hooksDir, { recursive: true });

  const hookPath = path.join(hooksDir, "pre-commit");
  if (!fs.existsSync(hookPath)) {
    const content = `#!/usr/bin/env sh\nset -e\n\n${HOOK_SNIPPET}`;
    fs.writeFileSync(hookPath, content, { mode: 0o755 });
    fs.chmodSync(hookPath, 0o755);
    return { hookPath, status: "installed" };
  }

  const existing = fs.readFileSync(hookPath, "utf8");
  if (existing.includes(HOOK_MARKER_START)) {
    return { hookPath, status: "already-installed" };
  }

  const sep = existing.endsWith("\n") ? "\n" : "\n\n";
  const updated = `${existing}${sep}${HOOK_SNIPPET}`;
  fs.writeFileSync(hookPath, updated, { mode: 0o755 });
  fs.chmodSync(hookPath, 0o755);
  return { hookPath, status: "updated" };
}
