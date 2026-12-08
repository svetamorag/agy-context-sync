import * as fs from "node:fs";
import * as path from "node:path";
import { resolveAdapters } from "./adapters/index.js";
import { stripMarker } from "./adapters/shared.js";
import { LOCK_FILE_REL, atomicWriteFile, readLock, sha256, writeLock } from "./lock.js";
import { loadContextModel } from "./model.js";
import { assertInsideRoot, compareStrings } from "./paths.js";
import type {
  ContextModel,
  GeneratedFile,
  PlanActionKind,
  PlanItem,
  SyncLock,
  SyncPlan,
} from "./types.js";

/**
 * Render all enabled adapters deterministically and detect duplicate target paths.
 */
export function renderAllAdapters(model: ContextModel): GeneratedFile[] {
  const adapters = resolveAdapters(model.config.targets);
  const byPath = new Map<string, GeneratedFile>();

  for (const adapter of adapters) {
    const rendered = adapter.render(model);
    for (const file of rendered) {
      const existing = byPath.get(file.path);
      if (existing) {
        throw new Error(
          `Adapter collision on path "${file.path}" between "${existing.adapterId}" and "${file.adapterId ?? adapter.id}"`,
        );
      }
      byPath.set(file.path, { ...file, adapterId: file.adapterId ?? adapter.id });
    }
  }

  return Array.from(byPath.values()).sort((a, b) => compareStrings(a.path, b.path));
}

function toBuffer(content: string | Buffer): Buffer {
  return typeof content === "string" ? Buffer.from(content, "utf8") : content;
}

/**
 * Compute 3-way hash sync plan comparing rendered output, `.sync-lock.json`, and disk state.
 */
export function computeSyncPlan(model: ContextModel, existingLock?: SyncLock): SyncPlan {
  const lock = existingLock ?? readLock(model.repoRoot);
  const renderedFiles = renderAllAdapters(model);
  const renderedByPath = new Map<string, GeneratedFile>();
  for (const rf of renderedFiles) {
    renderedByPath.set(rf.path, rf);
  }

  const items: PlanItem[] = [];
  const degraded: SyncPlan["degraded"] = [];

  // 1. Evaluate all rendered target files (Rows 1–5 of Section 9 decision table)
  for (const rf of renderedFiles) {
    const absPath = assertInsideRoot(model.repoRoot, rf.path);
    const renderBuf = toBuffer(rf.content);
    const renderHash = sha256(renderBuf);
    const lockEntry = lock.files[rf.path];
    const lockHash = lockEntry?.sha256;

    if (rf.degraded) {
      degraded.push({
        path: rf.path,
        adapter: rf.adapterId ?? "unknown",
        reason: rf.degraded,
        sources: rf.sourceIds,
      });
    }

    if (!fs.existsSync(absPath)) {
      // Row 1: File does not exist on disk -> Create
      items.push({
        path: rf.path,
        action: "create",
        adapter: rf.adapterId ?? "unknown",
        sources: rf.sourceIds,
        degraded: rf.degraded,
        reason: "Missing generated file",
        rendered: rf,
        renderHash,
        lockHash,
      });
      continue;
    }

    const diskContent = fs.readFileSync(absPath);
    const diskHash = sha256(diskContent);

    if (diskHash === renderHash) {
      // Row 2: Disk matches render -> Unchanged
      items.push({
        path: rf.path,
        action: "unchanged",
        adapter: rf.adapterId ?? "unknown",
        sources: rf.sourceIds,
        degraded: rf.degraded,
        reason: "Up to date",
        rendered: rf,
        diskContent,
        renderHash,
        lockHash,
        diskHash,
      });
      continue;
    }

    if (lockHash && diskHash === lockHash) {
      // Row 3: Disk matches lock, render changed -> Overwrite (source changed)
      items.push({
        path: rf.path,
        action: "update",
        adapter: rf.adapterId ?? "unknown",
        sources: rf.sourceIds,
        degraded: rf.degraded,
        reason: "Source changed since last sync",
        rendered: rf,
        diskContent,
        renderHash,
        lockHash,
        diskHash,
      });
      continue;
    }

    if (lockHash) {
      // Row 4: File in lock, matches neither lock nor render -> Conflict (manual edit)
      items.push({
        path: rf.path,
        action: "conflict",
        adapter: rf.adapterId ?? "unknown",
        sources: rf.sourceIds,
        degraded: rf.degraded,
        reason: `Manual edit detected in ${rf.path} (run "ctxsync adopt ${rf.path}" or "ctxsync sync --force")`,
        rendered: rf,
        diskContent,
        renderHash,
        lockHash,
        diskHash,
      });
      continue;
    }

    // Row 5: File exists on disk, NOT in lock -> Foreign unmanaged file
    items.push({
      path: rf.path,
      action: "foreign",
      adapter: rf.adapterId ?? "unknown",
      sources: rf.sourceIds,
      degraded: rf.degraded,
      reason: `Existing unmanaged file ${rf.path} (run "ctxsync import" or confirm overwrite with "ctxsync sync --yes")`,
      rendered: rf,
      diskContent,
      renderHash,
      diskHash,
    });
  }

  // 2. Evaluate stale files (present in lock, no longer rendered)
  const lockPaths = Object.keys(lock.files).sort(compareStrings);
  for (const relPath of lockPaths) {
    if (renderedByPath.has(relPath)) continue;
    const entry = lock.files[relPath]!;
    const absPath = assertInsideRoot(model.repoRoot, relPath);

    if (!fs.existsSync(absPath)) {
      // Already removed on disk — will be pruned from lock on next apply
      continue;
    }

    const diskContent = fs.readFileSync(absPath);
    const diskHash = sha256(diskContent);
    if (diskHash === entry.sha256) {
      items.push({
        path: relPath,
        action: "delete",
        adapter: entry.adapter,
        sources: entry.sources,
        reason: "Stale generated file (source removed or target disabled)",
        diskContent,
        lockHash: entry.sha256,
        diskHash,
      });
    } else {
      items.push({
        path: relPath,
        action: "stale-conflict",
        adapter: entry.adapter,
        sources: entry.sources,
        reason: `Stale file ${relPath} was manually modified; not deleting without --force`,
        diskContent,
        lockHash: entry.sha256,
        diskHash,
      });
    }
  }

  items.sort((a, b) => compareStrings(a.path, b.path));

  const counts: Record<PlanActionKind, number> = {
    create: 0,
    unchanged: 0,
    update: 0,
    conflict: 0,
    foreign: 0,
    delete: 0,
    "stale-conflict": 0,
  };
  for (const item of items) {
    counts[item.action]++;
  }

  return {
    repoRoot: model.repoRoot,
    items,
    degraded,
    counts,
  };
}

export interface ApplySyncOptions {
  dryRun?: boolean;
  /** Confirm replacing foreign (pre-existing unmanaged) files on first sync */
  yes?: boolean;
  /** Force overwrite conflicted files and delete modified stale files */
  force?: boolean;
}

export interface ApplySyncResult {
  plan: SyncPlan;
  written: string[];
  deleted: string[];
  skippedConflicts: string[];
  skippedForeign: string[];
}

function pruneEmptyParentDirs(repoRoot: string, deletedAbsPath: string): void {
  const resolvedRoot = path.resolve(repoRoot);
  let dir = path.dirname(deletedAbsPath);
  while (dir !== resolvedRoot && dir.startsWith(resolvedRoot + path.sep)) {
    try {
      const entries = fs.readdirSync(dir);
      if (entries.length === 0) {
        fs.rmdirSync(dir);
        dir = path.dirname(dir);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

/**
 * Apply a computed SyncPlan atomically and update `.ctxsync_context/.sync-lock.json`.
 */
export function applySyncPlan(
  model: ContextModel,
  options: ApplySyncOptions = {},
): ApplySyncResult {
  const existingLock = readLock(model.repoRoot);
  const plan = computeSyncPlan(model, existingLock);

  const written: string[] = [];
  const deleted: string[] = [];
  const skippedConflicts: string[] = [];
  const skippedForeign: string[] = [];

  if (options.dryRun) {
    for (const item of plan.items) {
      if (item.action === "conflict" || item.action === "stale-conflict") {
        if (!options.force) skippedConflicts.push(item.path);
      } else if (item.action === "foreign") {
        if (!options.yes && !options.force) skippedForeign.push(item.path);
      }
    }
    return { plan, written, deleted, skippedConflicts, skippedForeign };
  }

  const nextLock: SyncLock = { version: 1, files: {} };

  for (const item of plan.items) {
    switch (item.action) {
      case "create":
      case "update": {
        const rf = item.rendered!;
        atomicWriteFile(model.repoRoot, rf.path, rf.content, {
          executable: rf.executable,
        });
        written.push(rf.path);
        nextLock.files[rf.path] = {
          sha256: item.renderHash!,
          sources: rf.sourceIds,
          adapter: item.adapter,
          degraded: rf.degraded,
        };
        break;
      }

      case "unchanged": {
        const rf = item.rendered!;
        nextLock.files[rf.path] = {
          sha256: item.renderHash!,
          sources: rf.sourceIds,
          adapter: item.adapter,
          degraded: rf.degraded,
        };
        break;
      }

      case "conflict": {
        if (options.force) {
          const rf = item.rendered!;
          atomicWriteFile(model.repoRoot, rf.path, rf.content, {
            executable: rf.executable,
          });
          written.push(rf.path);
          nextLock.files[rf.path] = {
            sha256: item.renderHash!,
            sources: rf.sourceIds,
            adapter: item.adapter,
            degraded: rf.degraded,
          };
        } else {
          skippedConflicts.push(item.path);
          // Preserve existing lock entry so conflict remains visible until resolved
          if (existingLock.files[item.path]) {
            nextLock.files[item.path] = existingLock.files[item.path]!;
          }
        }
        break;
      }

      case "foreign": {
        if (options.yes || options.force) {
          const rf = item.rendered!;
          atomicWriteFile(model.repoRoot, rf.path, rf.content, {
            executable: rf.executable,
          });
          written.push(rf.path);
          nextLock.files[rf.path] = {
            sha256: item.renderHash!,
            sources: rf.sourceIds,
            adapter: item.adapter,
            degraded: rf.degraded,
          };
        } else {
          skippedForeign.push(item.path);
        }
        break;
      }

      case "delete": {
        const abs = assertInsideRoot(model.repoRoot, item.path);
        if (fs.existsSync(abs)) {
          fs.unlinkSync(abs);
          pruneEmptyParentDirs(model.repoRoot, abs);
          deleted.push(item.path);
        }
        break;
      }

      case "stale-conflict": {
        if (options.force) {
          const abs = assertInsideRoot(model.repoRoot, item.path);
          if (fs.existsSync(abs)) {
            fs.unlinkSync(abs);
            pruneEmptyParentDirs(model.repoRoot, abs);
            deleted.push(item.path);
          }
        } else {
          skippedConflicts.push(item.path);
          if (existingLock.files[item.path]) {
            nextLock.files[item.path] = existingLock.files[item.path]!;
          }
        }
        break;
      }
    }
  }

  writeLock(model.repoRoot, nextLock);

  return {
    plan,
    written,
    deleted,
    skippedConflicts,
    skippedForeign,
  };
}

/**
 * Convenience helper: load model and run sync.
 */
export function syncRepo(repoRoot: string, options: ApplySyncOptions = {}): ApplySyncResult {
  const model = loadContextModel(repoRoot);
  return applySyncPlan(model, options);
}

/**
 * Determine whether a SyncPlan fails `ctxsync sync --check`.
 * Per Section 9 decision table:
 * - missing (create), outdated (update), conflict, stale delete, stale-conflict -> ERROR (exit 1)
 * - foreign (untracked file not in lock) -> WARNING (does not fail by itself unless strict)
 */
export function checkPlanHasDrift(plan: SyncPlan): boolean {
  return (
    plan.counts.create > 0 ||
    plan.counts.update > 0 ||
    plan.counts.conflict > 0 ||
    plan.counts.delete > 0 ||
    plan.counts["stale-conflict"] > 0
  );
}

/**
 * Generate a clean, readable line-by-line unified diff between old and new strings.
 */
export function formatUnifiedDiff(
  filePath: string,
  oldText: string,
  newText: string,
): string {
  const oldLines = oldText === "" ? [] : oldText.replace(/\r\n/g, "\n").split("\n");
  const newLines = newText === "" ? [] : newText.replace(/\r\n/g, "\n").split("\n");
  // Trim trailing empty element caused by trailing LF
  if (oldLines.length > 0 && oldLines[oldLines.length - 1] === "") oldLines.pop();
  if (newLines.length > 0 && newLines[newLines.length - 1] === "") newLines.pop();

  const header = [`--- a/${filePath}`, `+++ b/${filePath}`];

  // Myers / DP LCS for reasonable file sizes; fallback to whole-file replacement for huge files
  const n = oldLines.length;
  const m = newLines.length;
  if (n * m > 250_000) {
    return [
      ...header,
      `@@ -1,${n} +1,${m} @@`,
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`),
    ].join("\n");
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const ops: Array<{ type: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: " ", line: oldLines[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: "-", line: oldLines[i]! });
      i++;
    } else {
      ops.push({ type: "+", line: newLines[j]! });
      j++;
    }
  }
  while (i < n) ops.push({ type: "-", line: oldLines[i++]! });
  while (j < m) ops.push({ type: "+", line: newLines[j++]! });

  const bodyLines = ops.map((op) => `${op.type}${op.line}`);
  return [...header, `@@ -1,${n} +1,${m} @@`, ...bodyLines].join("\n");
}

/**
 * `ctxsync eject`: strip ctxsync generated markers from all lock-tracked files
 * and delete `.ctxsync_context/.sync-lock.json` so files remain normal editable files.
 */
export function ejectRepo(repoRoot: string): { strippedFiles: string[]; lockRemoved: boolean } {
  const lock = readLock(repoRoot);
  const strippedFiles: string[] = [];

  for (const relPath of Object.keys(lock.files).sort(compareStrings)) {
    const absPath = assertInsideRoot(repoRoot, relPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
    const rawBuf = fs.readFileSync(absPath);
    // Skip binary files
    if (rawBuf.subarray(0, 1024).includes(0)) continue;
    const text = rawBuf.toString("utf8");
    const stripped = stripMarker(text);
    if (stripped.found) {
      atomicWriteFile(repoRoot, relPath, stripped.content);
      strippedFiles.push(relPath);
    }
  }

  const lockAbs = assertInsideRoot(repoRoot, LOCK_FILE_REL);
  let lockRemoved = false;
  if (fs.existsSync(lockAbs)) {
    fs.unlinkSync(lockAbs);
    lockRemoved = true;
  }

  return { strippedFiles, lockRemoved };
}
