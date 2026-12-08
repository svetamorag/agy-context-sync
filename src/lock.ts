import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CONTEXT_DIR_NAME, assertInsideRoot, compareStrings } from "./paths.js";
import type { LockFileEntry, SyncLock } from "./types.js";

export const LOCK_FILE_REL = `${CONTEXT_DIR_NAME}/.sync-lock.json`;

/**
 * Compute SHA-256 hex digest of a string (UTF-8) or Buffer.
 */
export function sha256(content: string | Buffer): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Atomic file write inside a strict root directory (temp file + rename).
 */
export function atomicWriteFile(
  rootDir: string,
  repoRelPath: string,
  content: string | Buffer,
  options?: { executable?: boolean },
): void {
  const absPath = assertInsideRoot(rootDir, repoRelPath);
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  // Re-verify after directory creation
  assertInsideRoot(rootDir, repoRelPath);

  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.ctxsync.tmp.${process.pid}.${rand}`);
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;

  try {
    fs.writeFileSync(tmpPath, data);
    if (options?.executable) {
      fs.chmodSync(tmpPath, 0o755);
    }
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Read `.ctxsync_context/.sync-lock.json`. Returns an empty lock if missing or unreadable.
 */
export function readLock(repoRoot: string): SyncLock {
  const lockPath = path.join(path.resolve(repoRoot), LOCK_FILE_REL);
  if (!fs.existsSync(lockPath)) {
    return { version: 1, files: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<SyncLock>;
    if (raw && raw.version === 1 && raw.files && typeof raw.files === "object") {
      return {
        version: 1,
        files: raw.files,
      };
    }
  } catch {
    // Corrupted lock falls back cleanly; caller can re-sync
  }
  return { version: 1, files: {} };
}

/**
 * Deterministically serialize and atomically write `.ctxsync_context/.sync-lock.json`.
 */
export function writeLock(repoRoot: string, lock: SyncLock): void {
  const sortedFiles: Record<string, LockFileEntry> = {};
  const keys = Object.keys(lock.files).sort(compareStrings);
  for (const key of keys) {
    const entry = lock.files[key]!;
    const clean: LockFileEntry = {
      sha256: entry.sha256,
      sources: [...entry.sources].sort(compareStrings),
      adapter: entry.adapter,
    };
    if (entry.degraded) {
      clean.degraded = entry.degraded;
    }
    sortedFiles[key] = clean;
  }
  const serialized = JSON.stringify({ version: 1, files: sortedFiles }, null, 2) + "\n";
  atomicWriteFile(repoRoot, LOCK_FILE_REL, serialized);
}
