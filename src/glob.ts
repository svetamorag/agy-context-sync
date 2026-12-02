import { normalizeGlob, toPosixPath } from "./paths.js";

/**
 * Expand simple brace groups `{a,b,c}` (non-recursive or nested up to depth 4).
 */
function expandBraces(pattern: string, depth = 0): string[] {
  if (depth > 4) return [pattern];
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];

  let level = 0;
  let close = -1;
  const parts: string[] = [];
  let partStart = open + 1;

  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "{") {
      level++;
    } else if (ch === "}") {
      level--;
      if (level === 0) {
        parts.push(pattern.slice(partStart, i));
        close = i;
        break;
      }
    } else if (ch === "," && level === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }

  if (close === -1) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const results: string[] = [];
  for (const part of parts) {
    for (const expanded of expandBraces(prefix + part + suffix, depth + 1)) {
      results.push(expanded);
    }
  }
  return results;
}

function globSegmentToRegex(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // Consume optional trailing slash after ** so `a/**/b` matches `a/b` too
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i++;
      continue;
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close !== -1) {
        let cls = pattern.slice(i + 1, close);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        regex += `[${cls}]`;
        i = close + 1;
        continue;
      }
    }
    // Escape regex metacharacters
    regex += ch.replace(/[.+^$()|\\[\]{}]/g, "\\$&");
    i++;
  }
  regex += "$";
  return new RegExp(regex);
}

/**
 * Test whether a repository-relative file path matches a single glob pattern.
 * Normalizes Windows backslashes on both sides.
 */
export function matchGlob(filePath: string, pattern: string): boolean {
  const normFile = normalizeGlob(toPosixPath(filePath));
  const rawPat = pattern.trim();
  if (!rawPat) return false;

  const negated = rawPat.startsWith("!");
  const normPat = normalizeGlob(negated ? rawPat.slice(1) : rawPat);
  if (!normPat) return false;

  const expanded = expandBraces(normPat);
  let matched = false;
  for (const variant of expanded) {
    // Pattern without any slash (e.g. "*.ts") matches both root and nested basenames
    // matching Cursor / Antigravity / Copilot behavior
    const re = globSegmentToRegex(variant);
    if (re.test(normFile)) {
      matched = true;
      break;
    }
    if (!variant.includes("/")) {
      const nestedRe = globSegmentToRegex(`**/${variant}`);
      if (nestedRe.test(normFile)) {
        matched = true;
        break;
      }
    }
  }

  return negated ? !matched : matched;
}

/**
 * Match a file path against a list of glob patterns (supports `!negation`).
 */
export function matchGlobs(filePath: string, patterns: string[]): boolean {
  let matched = false;
  for (const pat of patterns) {
    const trimmed = pat.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("!")) {
      if (matchGlob(filePath, trimmed.slice(1))) {
        matched = false;
      }
    } else if (matchGlob(filePath, trimmed)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Heuristic check for whether two glob patterns obviously overlap
 * (used by lint to detect potentially conflicting file-scoped rules).
 */
export function globsOverlap(a: string, b: string): boolean {
  const na = normalizeGlob(a);
  const nb = normalizeGlob(b);
  if (na === nb) return true;
  if (na === "**" || na === "**/*" || nb === "**" || nb === "**/*") return true;

  // Synthesize a representative concrete sample path from each pattern and test cross-match
  const sampleA = synthesizeSamplePath(na);
  const sampleB = synthesizeSamplePath(nb);
  return matchGlob(sampleA, nb) || matchGlob(sampleB, na);
}

function synthesizeSamplePath(glob: string): string {
  const firstVariant = expandBraces(glob)[0] ?? glob;
  return firstVariant
    .replace(/\*\*\//g, "dir/")
    .replace(/\*\*/g, "dir/file")
    .replace(/\*/g, "sample")
    .replace(/\?/g, "a")
    .replace(/\[([^\]]+)\]/g, (_m, cls: string) => cls.replace(/^\^|^!/, "")[0] ?? "a");
}
