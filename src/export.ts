import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readLock, sha256 } from "./lock.js";
import {
  CONTEXT_DIR_NAME,
  assertInsideRoot,
  compareStrings,
  toPosixPath,
} from "./paths.js";
import { detectSecrets } from "./secrets.js";
import { createZipBuffer, type ZipEntryInput } from "./zip.js";

export type ExportFileCategory = "source" | "instructions" | "rules" | "skills" | "config" | "memory" | "other";

export interface ExportedFileSummary {
  path: string;
  bytes: number;
  sha256: string;
  category: ExportFileCategory;
}

export interface ExportOptions {
  /** Output ZIP path (relative to repoRoot/cwd or absolute; MCP enforces inside repoRoot) */
  outputPath?: string;
  /** Include generated/IDE files (AGENTS.md, CLAUDE.md, .agents/, .cursor/, .claude/, .github/, etc.). Default: true */
  includeGenerated?: boolean;
  /** Export global laptop profile (~/.ctxsync_context, ~/.gemini, ~/.claude) instead of a repository */
  global?: boolean;
  /** Override home directory when global=true (defaults to os.homedir()) */
  homeDir?: string;
  /** Allow exporting even if potential secrets are detected (default: false) */
  allowSecrets?: boolean;
  /** Enforce that outputPath stays inside repoRoot (used by MCP server) */
  enforceWorkspaceBoundary?: boolean;
}

export interface ExportResult {
  outputPath: string;
  scope: "repo" | "global";
  includeGenerated: boolean;
  fileCount: number;
  totalBytes: number;
  zipBytes: number;
  files: ExportedFileSummary[];
}

const REPO_SINGLE_FILES = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".claude/CLAUDE.md",
  ".claude/settings.json",
  ".cursor/mcp.json",
  ".github/copilot-instructions.md",
  ".mcp.json",
  ".vscode/mcp.json",
  ".grok/config.toml",
];

const REPO_DIRS = [
  ".agents/rules",
  ".agents/skills",
  ".agent/skills",
  ".cursor/rules",
  ".claude/rules",
  ".claude/context",
  ".claude/skills",
  ".github/instructions",
  ".github/context",
  ".windsurf/rules",
  ".codex/context",
  ".grok/rules",
  ".grok/context",
  ".grok/skills",
];

const GLOBAL_SINGLE_FILES = [
  ".gemini/AGENTS.md",
  ".claude/CLAUDE.md",
];

const GLOBAL_DIRS = [
  ".gemini/config/rules",
  ".gemini/config/skills",
  ".claude/rules",
  ".claude/context",
  ".claude/skills",
];

function isIgnoredName(name: string): boolean {
  return name === ".DS_Store" || name.includes(".ctxsync.tmp.");
}

function isLikelyText(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function categorizePath(relPath: string): ExportFileCategory {
  if (relPath.startsWith(".ctxsync_context/memory/")) return "memory";
  if (relPath.startsWith(".ctxsync_context/skills/") || relPath.includes("/skills/")) return "skills";
  if (relPath === ".ctxsync_context/context.json" || relPath.endsWith("mcp.json") || relPath.endsWith("settings.json")) {
    return "config";
  }
  if (relPath.startsWith(".ctxsync_context/")) return "source";
  if (
    relPath === "AGENTS.md" ||
    relPath === "AGENTS.override.md" ||
    relPath === "CLAUDE.md" ||
    relPath === "GEMINI.md" ||
    relPath === ".claude/CLAUDE.md" ||
    relPath === ".gemini/AGENTS.md" ||
    relPath === ".github/copilot-instructions.md"
  ) {
    return "instructions";
  }
  if (
    relPath.includes("/rules/") ||
    relPath.includes("/instructions/") ||
    relPath.includes("/context/")
  ) {
    return "rules";
  }
  return "other";
}

function collectRecursive(
  rootDir: string,
  relDir: string,
  outMap: Map<string, { content: Buffer; executable: boolean }>,
  excludeAbsPath?: string,
): void {
  const absDir = assertInsideRoot(rootDir, relDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return;

  const stack = [absDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    entries.sort((a, b) => compareStrings(a.name, b.name));

    for (const entry of entries) {
      if (isIgnoredName(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (excludeAbsPath && path.resolve(full) === excludeAbsPath) continue;
      assertInsideRoot(rootDir, full);

      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const rel = toPosixPath(path.relative(rootDir, full));
        if (outMap.has(rel)) continue;
        const stat = fs.statSync(full);
        outMap.set(rel, {
          content: fs.readFileSync(full),
          executable: (stat.mode & 0o111) !== 0,
        });
      }
    }
  }
}

function collectSingleFile(
  rootDir: string,
  relPath: string,
  outMap: Map<string, { content: Buffer; executable: boolean }>,
  excludeAbsPath?: string,
): void {
  const abs = assertInsideRoot(rootDir, relPath);
  if (excludeAbsPath && path.resolve(abs) === excludeAbsPath) return;
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;

  const norm = toPosixPath(relPath);
  if (outMap.has(norm)) return;
  const stat = fs.statSync(abs);
  outMap.set(norm, {
    content: fs.readFileSync(abs),
    executable: (stat.mode & 0o111) !== 0,
  });
}

/**
 * Export all skills, AGENTS.md/CLAUDE.md, rules, memory, overrides, and IDE
 * configurations/settings into a deterministic ZIP package.
 */
export function exportContextZip(
  repoRoot: string,
  options: ExportOptions = {},
): ExportResult {
  const isGlobal = options.global === true;
  const includeGenerated = options.includeGenerated !== false;
  const scanRoot = isGlobal
    ? path.resolve(options.homeDir ?? os.homedir())
    : path.resolve(repoRoot);

  const defaultOutName = isGlobal ? "global-context-export.zip" : "context-export.zip";
  const rawOut = options.outputPath?.trim() || defaultOutName;

  let resolvedOutPath: string;
  if (options.enforceWorkspaceBoundary) {
    resolvedOutPath = assertInsideRoot(scanRoot, rawOut);
  } else {
    resolvedOutPath = path.isAbsolute(rawOut)
      ? path.resolve(rawOut)
      : path.resolve(path.resolve(repoRoot), rawOut);
  }

  const collected = new Map<string, { content: Buffer; executable: boolean }>();

  // 1. Canonical .ctxsync_context/ directory (rules, skills, overrides, memory, context.json, lock)
  collectRecursive(scanRoot, CONTEXT_DIR_NAME, collected, resolvedOutPath);

  // 2. Generated / IDE configurations, root instructions, skills, and settings
  if (includeGenerated) {
    const singleFiles = isGlobal ? GLOBAL_SINGLE_FILES : REPO_SINGLE_FILES;
    const dirs = isGlobal ? GLOBAL_DIRS : REPO_DIRS;

    for (const rel of singleFiles) {
      collectSingleFile(scanRoot, rel, collected, resolvedOutPath);
    }
    for (const dir of dirs) {
      collectRecursive(scanRoot, dir, collected, resolvedOutPath);
    }

    // Also include any custom-adapter files tracked in .ctxsync_context/.sync-lock.json
    const lock = readLock(scanRoot);
    for (const trackedPath of Object.keys(lock.files).sort(compareStrings)) {
      try {
        collectSingleFile(scanRoot, trackedPath, collected, resolvedOutPath);
      } catch {
        // Ignore invalid or out-of-root lock paths
      }
    }
  }

  if (collected.size === 0) {
    throw new Error(
      isGlobal
        ? `Nothing to export in global profile (${scanRoot}). Run "ctxsync init --global" first.`
        : `Nothing to export in "${scanRoot}" (no .ctxsync_context/, AGENTS.md, CLAUDE.md, skills, or IDE rules found).`,
    );
  }

  const sortedPaths = Array.from(collected.keys()).sort(compareStrings);

  // Security check: scan exported text files for leaked secrets before creating shareable ZIP
  if (!options.allowSecrets) {
    const secretFindings: string[] = [];
    for (const relPath of sortedPaths) {
      const entry = collected.get(relPath)!;
      if (!isLikelyText(entry.content)) continue;
      const found = detectSecrets(entry.content.toString("utf8"));
      for (const s of found) {
        secretFindings.push(`${relPath}:${s.line} (${s.kind} ${s.masked})`);
      }
    }
    if (secretFindings.length > 0) {
      throw new Error(
        `Refused to export ZIP: detected potential secret(s) in ${secretFindings.join(", ")}. Remove secrets or pass --allow-secrets to override.`,
      );
    }
  }

  const fileSummaries: ExportedFileSummary[] = [];
  const zipEntries: ZipEntryInput[] = [];
  let totalBytes = 0;

  for (const relPath of sortedPaths) {
    const entry = collected.get(relPath)!;
    totalBytes += entry.content.byteLength;
    fileSummaries.push({
      path: relPath,
      bytes: entry.content.byteLength,
      sha256: sha256(entry.content),
      category: categorizePath(relPath),
    });
    zipEntries.push({
      path: relPath,
      content: entry.content,
      executable: entry.executable,
    });
  }

  const manifest = {
    format: "code-agents-context-sync-export",
    version: 1,
    scope: isGlobal ? "global" : "repo",
    includeGenerated,
    fileCount: fileSummaries.length,
    files: fileSummaries,
  };

  zipEntries.push({
    path: "export-manifest.json",
    content: JSON.stringify(manifest, null, 2) + "\n",
  });

  const zipBuf = createZipBuffer(zipEntries);

  // Atomic write of the ZIP archive
  const outDir = path.dirname(resolvedOutPath);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpPath = path.join(
    outDir,
    `.${path.basename(resolvedOutPath)}.ctxsync.tmp.${process.pid}.${Date.now()}`,
  );
  try {
    fs.writeFileSync(tmpPath, zipBuf);
    fs.renameSync(tmpPath, resolvedOutPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  return {
    outputPath: resolvedOutPath,
    scope: isGlobal ? "global" : "repo",
    includeGenerated,
    fileCount: fileSummaries.length,
    totalBytes,
    zipBytes: zipBuf.byteLength,
    files: fileSummaries,
  };
}
