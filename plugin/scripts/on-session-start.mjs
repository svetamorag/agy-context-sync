import { existsSync, readFileSync } from "node:fs";
import {
  buildSessionStartHandoffMessage,
  findUnresolvedMergeConflicts,
  isSourceNewerThanLock,
  loadContextModel,
  syncRepo,
} from "./ctxsync.mjs";
import {
  detectHarness,
  extractTranscriptPath,
  replyJson,
  replySessionStart,
  resolveContextRoot,
} from "./hook-common.mjs";

function extractFirstUserMessage(ev) {
  if (typeof ev.userMessage === "string" && ev.userMessage.trim()) {
    return ev.userMessage;
  }
  if (typeof ev.initialPrompt === "string" && ev.initialPrompt.trim()) {
    return ev.initialPrompt;
  }
  if (typeof ev.prompt === "string" && ev.prompt.trim()) {
    return ev.prompt;
  }
  const transcriptPath = extractTranscriptPath(ev);
  if (transcriptPath && existsSync(transcriptPath)) {
    try {
      const content = readFileSync(transcriptPath, "utf8");
      const lines = content.split("\n").slice(0, 30);
      for (const line of lines) {
        if (!line.trim()) continue;
        const step = JSON.parse(line);
        if (step?.type === "USER_INPUT" && typeof step?.content === "string") {
          return step.content;
        }
        if (step?.role === "user" && typeof step?.content === "string") {
          return step.content;
        }
      }
    } catch {
      // Ignore unreadable transcript
    }
  }
  return undefined;
}

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) replyJson({});

  const ev = JSON.parse(raw);
  const harness = detectHarness(process.argv.slice(2), ev);
  const root = resolveContextRoot(ev, "");
  if (!root) replyJson({});

  // Check for unresolved import merge conflicts before auto-syncing
  let mergeConflicts = [];
  try {
    mergeConflicts = findUnresolvedMergeConflicts(loadContextModel(root));
  } catch {
    // Ignore model load errors in fail-open hook
  }

  // Rebuild generated files if source in .ctxsync_context/ is newer than .sync-lock.json
  // (Skip auto-sync if unresolved merge conflicts exist so conflict markers are not copied to IDEs)
  if (mergeConflicts.length === 0 && isSourceNewerThanLock(root)) {
    try {
      syncRepo(root);
    } catch {
      // Never fail SessionStart on sync errors (e.g. validation error or conflict)
    }
  }

  const firstUserMessage = extractFirstUserMessage(ev);
  const handoffMsg = buildSessionStartHandoffMessage(root, { firstUserMessage });
  const parts = [];

  if (mergeConflicts.length > 0) {
    const files = mergeConflicts.map((c) => `${c.file}:${c.line}`).join(", ");
    parts.push(
      `[Code Agents Context Sync] ${mergeConflicts.length} unresolved merge conflict(s) in .ctxsync_context/ (${files}). Run /sync-context or inspect those files to resolve before syncing.`,
    );
  }
  if (handoffMsg) {
    parts.push(handoffMsg);
  }

  if (parts.length > 0) {
    const combined = parts.join("\n\n").slice(0, 2000);
    replySessionStart(harness, combined);
  }

  replyJson({});
} catch {
  replyJson({});
}
