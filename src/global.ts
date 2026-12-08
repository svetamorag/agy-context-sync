import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { antigravityAdapter } from "./adapters/antigravity.js";
import { claudeAdapter } from "./adapters/claude.js";
import { finalizeGeneratedFile, renderMarkdownWithMarker } from "./adapters/shared.js";
import { atomicWriteFile, readLock, sha256, writeLock } from "./lock.js";
import { loadContextModel } from "./model.js";
import { assertInsideRoot, compareStrings } from "./paths.js";
import type { ContextModel, GeneratedFile, SyncLock } from "./types.js";

export interface GlobalSyncOptions {
  homeDir?: string;
  dryRun?: boolean;
  /** Must be explicitly true to write outside a repository (Security rule F12) */
  confirmed?: boolean;
}

export interface GlobalSyncResult {
  homeDir: string;
  planned: string[];
  written: string[];
  notes: string[];
}

function renderGlobalTargets(model: ContextModel): GeneratedFile[] {
  const out: GeneratedFile[] = [];

  // Antigravity global targets: ~/.gemini/AGENTS.md, ~/.gemini/config/rules/*.md, ~/.gemini/config/skills/**
  if (model.config.targets.includes("antigravity")) {
    if (model.agentsMd && model.agentsMd.content.trim()) {
      out.push(
        finalizeGeneratedFile(
          {
            path: ".gemini/AGENTS.md",
            content: renderMarkdownWithMarker({
              sources: ["~/.ctxsync_context/AGENTS.md"],
              body: model.agentsMd.content,
            }),
            sourceIds: ["~/.ctxsync_context/AGENTS.md"],
          },
          "antigravity",
        ),
      );
    }

    // Reuse antigravity adapter with inlineAlwaysRules=false so all global rules land in ~/.gemini/config/rules/*.md
    const globalModel: ContextModel = {
      ...model,
      config: { ...model.config, inlineAlwaysRules: false },
    };
    for (const file of antigravityAdapter.render(globalModel)) {
      if (file.path.startsWith(".agents/rules/")) {
        out.push({
          ...file,
          path: `.gemini/config/rules/${file.path.slice(".agents/rules/".length)}`,
        });
      } else if (file.path.startsWith(".agents/skills/")) {
        out.push({
          ...file,
          path: `.gemini/config/skills/${file.path.slice(".agents/skills/".length)}`,
        });
      }
    }
  }

  // Claude Code global targets: ~/.claude/CLAUDE.md, ~/.claude/rules/*.md, ~/.claude/skills/**
  if (model.config.targets.includes("claude")) {
    const globalModel: ContextModel = {
      ...model,
      config: { ...model.config, inlineAlwaysRules: false, targets: ["claude"] },
    };
    for (const file of claudeAdapter.render(globalModel)) {
      if (file.path === "CLAUDE.md") {
        out.push({ ...file, path: ".claude/CLAUDE.md" });
      } else if (
        file.path.startsWith(".claude/rules/") ||
        file.path.startsWith(".claude/context/") ||
        file.path.startsWith(".claude/skills/")
      ) {
        out.push(file);
      }
    }
  }

  return out.sort((a, b) => compareStrings(a.path, b.path));
}

/**
 * F12: Sync user-global `~/.ctxsync_context/` into `~/.gemini/` and `~/.claude/`.
 * Strictly writes ONLY inside `homeDir` allow-listed `.gemini/` and `.claude/` subpaths
 * and requires explicit `confirmed: true` (CLI `--global --yes`) when not in dry-run mode.
 */
export function syncGlobalProfile(options: GlobalSyncOptions = {}): GlobalSyncResult {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const globalContextDir = path.join(homeDir, ".ctxsync_context");
  if (!fs.existsSync(globalContextDir) || !fs.statSync(globalContextDir).isDirectory()) {
    throw new Error(
      `Global profile not found at ${globalContextDir}. Create ~/.ctxsync_context/ (or run "ctxsync init --global") first.`,
    );
  }

  const model = loadContextModel(homeDir);
  const rendered = renderGlobalTargets(model);
  const planned = rendered.map((f) => f.path);
  const notes = [
    "Cursor user rules are stored inside application settings rather than files; skipped for global profile.",
  ];

  if (options.dryRun) {
    return { homeDir, planned, written: [], notes };
  }

  if (!options.confirmed) {
    throw new Error(
      "Global profile sync writes outside the current repository (into ~/.gemini/ and ~/.claude/). Re-run with --yes to confirm.",
    );
  }

  const prevLock = readLock(homeDir);
  const nextLock: SyncLock = { version: 1, files: { ...prevLock.files } };
  const written: string[] = [];

  for (const file of rendered) {
    // Allow-list guard: global sync may ONLY touch .gemini/ or .claude/
    if (!file.path.startsWith(".gemini/") && !file.path.startsWith(".claude/")) {
      throw new Error(`Security error: refused global write outside .gemini/ or .claude/: ${file.path}`);
    }
    assertInsideRoot(homeDir, file.path);
    const hash = sha256(file.content);
    const abs = path.join(homeDir, file.path);
    const same = fs.existsSync(abs) && sha256(fs.readFileSync(abs)) === hash;
    if (!same) {
      atomicWriteFile(homeDir, file.path, file.content, { executable: file.executable });
      written.push(file.path);
    }
    nextLock.files[file.path] = {
      sha256: hash,
      sources: file.sourceIds,
      adapter: file.adapterId ?? "global",
      degraded: file.degraded,
    };
  }

  writeLock(homeDir, nextLock);
  return { homeDir, planned, written, notes };
}
