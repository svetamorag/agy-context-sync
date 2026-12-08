import * as fs from "node:fs";
import * as path from "node:path";

export const CONTEXT_DIR_NAME = ".ctxsync_context";
export const RULE_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Deterministic locale-independent string comparator (ASCII/code-point order).
 */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Normalize any filesystem path to POSIX forward slashes.
 */
export function toPosixPath(input: string): string {
  return input.replace(/\\/g, "/");
}

/**
 * Normalize a glob pattern from Windows or POSIX to canonical POSIX form
 * without leading "./" or "/".
 */
export function normalizeGlob(glob: string): string {
  let out = glob.trim().replace(/\\/g, "/");
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  while (out.startsWith("/")) {
    out = out.slice(1);
  }
  return out;
}

/**
 * Strictly validate that targetPath resolves inside rootDir (preventing
 * path traversal, prefix bypasses like /repo-evil, and symlink escapes).
 */
export function assertInsideRoot(rootDir: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);

  const rootWithSep = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : resolvedRoot + path.sep;

  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(rootWithSep)) {
    throw new Error(
      `Security error: path "${targetPath}" resolves outside repository root "${resolvedRoot}"`,
    );
  }

  // Also check realpath for the nearest existing ancestor to block symlink escapes.
  let realRoot = resolvedRoot;
  if (fs.existsSync(resolvedRoot)) {
    realRoot = fs.realpathSync(resolvedRoot);
  }
  const realRootWithSep = realRoot.endsWith(path.sep)
    ? realRoot
    : realRoot + path.sep;

  let probe = resolvedTarget;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(realRootWithSep)) {
      throw new Error(
        `Security error: symlink at "${probe}" escapes repository root "${realRoot}"`,
      );
    }
  }

  return resolvedTarget;
}

/**
 * Convert an absolute or relative target path to a repository-relative POSIX path.
 * Returns null if the path is outside the repository root.
 */
export function toRepoPath(repoRoot: string, targetPath: string): string | null {
  if (!targetPath) return null;
  let resolvedRoot = path.resolve(repoRoot);
  let resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);

  if (process.platform === "win32") {
    try {
      if (fs.existsSync(resolvedRoot)) resolvedRoot = fs.realpathSync(resolvedRoot);
      if (fs.existsSync(resolvedTarget)) resolvedTarget = fs.realpathSync(resolvedTarget);
    } catch {
      // Fallback to resolved paths
    }
    const lowerRoot = resolvedRoot.toLowerCase();
    const lowerTarget = resolvedTarget.toLowerCase();
    const lowerRootWithSep = lowerRoot.endsWith(path.sep) ? lowerRoot : lowerRoot + path.sep;
    if (lowerTarget === lowerRoot) return "";
    if (!lowerTarget.startsWith(lowerRootWithSep)) return null;
    return toPosixPath(path.relative(resolvedRoot, resolvedTarget));
  }

  const rootWithSep = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : resolvedRoot + path.sep;

  if (resolvedTarget === resolvedRoot) {
    return "";
  }
  if (!resolvedTarget.startsWith(rootWithSep)) {
    return null;
  }
  return toPosixPath(path.relative(resolvedRoot, resolvedTarget));
}

/**
 * Walk upward from one or more starting paths to find the nearest directory
 * containing `.ctxsync_context/`.
 */
export function findContextRoot(
  startPaths: string | string[] | undefined,
): string | null {
  const list = Array.isArray(startPaths)
    ? startPaths
    : startPaths
      ? [startPaths]
      : [process.cwd()];

  for (const raw of list) {
    if (!raw || typeof raw !== "string") continue;
    let current = path.resolve(raw);
    try {
      if (fs.existsSync(current) && fs.statSync(current).isFile()) {
        current = path.dirname(current);
      }
    } catch {
      continue;
    }

    while (true) {
      const candidate = path.join(current, CONTEXT_DIR_NAME);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          return current;
        }
      } catch {
        // Ignore unreadable parent directories.
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return null;
}

/**
 * Validate kebab-case rule ID (prevents path separators, traversal, uppercase mismatch).
 */
export function isValidRuleId(id: string): boolean {
  return RULE_ID_REGEX.test(id);
}

/**
 * Convert an arbitrary filename or title into a safe kebab-case rule ID.
 */
export function slugifyRuleId(raw: string): string {
  const base = raw
    .toLowerCase()
    .replace(/\.instructions\.md$/i, "")
    .replace(/\.(mdc|md)$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");

  return base || "rule";
}

/**
 * Normalize line endings to LF and guarantee a single trailing newline
 * (empty input stays empty).
 */
export function normalizeLf(text: string): string {
  const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (lf.length === 0) return "";
  return lf.replace(/\n*$/, "\n");
}
