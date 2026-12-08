import * as fs from "node:fs";
import * as path from "node:path";
import { findUnresolvedMergeConflicts } from "./conflicts.js";
import { loadContextModel } from "./model.js";
import { CONTEXT_DIR_NAME } from "./paths.js";
import { syncRepo } from "./plan.js";

export interface WatchOptions {
  debounceMs?: number;
  yes?: boolean;
  unref?: boolean;
  onSync?: (summary: string) => void;
  onError?: (err: Error) => void;
}

/**
 * Watch `.ctxsync_context/` for edits and automatically re-run `syncRepo`
 * whenever any source file in `.ctxsync_context/` is saved (works for human editor saves
 * across every IDE/harness as well as agent edits).
 */
export function watchContext(
  repoRoot: string,
  options: WatchOptions = {},
): { close: () => void } {
  const resolvedRoot = path.resolve(repoRoot);
  const contextDir = path.join(resolvedRoot, CONTEXT_DIR_NAME);
  if (!fs.existsSync(contextDir)) {
    throw new Error(`.ctxsync_context/ directory not found in ${resolvedRoot}`);
  }

  const debounceMs = options.debounceMs ?? 150;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let syncing = false;

  const triggerSync = () => {
    if (syncing) return;
    syncing = true;
    try {
      const conflicts = findUnresolvedMergeConflicts(loadContextModel(resolvedRoot));
      if (conflicts.length > 0) {
        return;
      }
      const res = syncRepo(resolvedRoot, { yes: options.yes });
      const msg = `Synced: ${res.written.length} written, ${res.deleted.length} deleted, ${res.skippedConflicts.length} conflicts`;
      options.onSync?.(msg);
    } catch (err) {
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      syncing = false;
    }
  };

  const watcher = fs.watch(contextDir, { recursive: true }, (_eventType, filename) => {
    if (!filename) return;
    const norm = String(filename).replace(/\\/g, "/");
    // Ignore our own lock and temporary files to prevent feedback loops
    if (norm === ".sync-lock.json" || norm.includes(".ctxsync.tmp.")) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(triggerSync, debounceMs);
    if (options.unref && typeof timer.unref === "function") {
      timer.unref();
    }
  });

  watcher.on("error", (err) => {
    options.onError?.(err instanceof Error ? err : new Error(String(err)));
  });

  if (options.unref && typeof watcher.unref === "function") {
    watcher.unref();
  }

  return {
    close: () => {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}
