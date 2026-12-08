import { readFileSync } from "node:fs";
import {
  findUnresolvedMergeConflicts,
  isSourceNewerThanLock,
  loadContextModel,
  syncRepo,
  toRepoPath,
} from "./ctxsync.mjs";
import {
  extractTargetFile,
  replyJson,
  resolveContextRoot,
} from "./hook-common.mjs";

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) replyJson({});

  const ev = JSON.parse(raw);
  if (ev?.error || ev?.tool_response?.isError) replyJson({});

  const target = extractTargetFile(ev);
  const root = resolveContextRoot(ev, target);
  if (!root) replyJson({});

  let shouldSync = false;
  if (target) {
    const repoPath = toRepoPath(root, target);
    if (
      repoPath &&
      repoPath.startsWith(".ctxsync_context/") &&
      repoPath !== ".ctxsync_context/.sync-lock.json"
    ) {
      shouldSync = true;
    }
  } else if (isSourceNewerThanLock(root)) {
    // Fallback when PostToolUse payload omits target file path
    shouldSync = true;
  }

  if (shouldSync) {
    try {
      const conflicts = findUnresolvedMergeConflicts(loadContextModel(root));
      if (conflicts.length === 0) {
        syncRepo(root);
      }
    } catch {
      // Never fail PostToolUse hook (N3)
    }
  }

  replyJson({});
} catch {
  replyJson({});
}
