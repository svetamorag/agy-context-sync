import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  findUnresolvedMergeConflicts,
  type UnresolvedMergeConflict,
} from "./conflicts.js";
import { calculateAlwaysOnTokens, lintModel } from "./lint.js";
import { loadContextModel } from "./model.js";
import { CONTEXT_DIR_NAME } from "./paths.js";
import { checkPlanHasDrift, computeSyncPlan } from "./plan.js";
import type { LintIssue, SyncPlan } from "./types.js";

export interface DoctorReport {
  contextFound: boolean;
  repoRoot: string;
  ruleCount: number;
  skillCount: number;
  memoryFiles: number;
  targets: string[];
  drift: "none" | "out-of-sync" | "conflict";
  driftDetails: string[];
  mergeConflicts: UnresolvedMergeConflict[];
  degraded: SyncPlan["degraded"];
  alwaysOnTokens: number;
  maxAlwaysTokens: number;
  lintIssues: LintIssue[];
  pluginStatus: string;
  harnessStatus: Record<string, string>;
  mcpSnippets: Record<string, string>;
}

function detectPluginStatus(repoRoot: string): string {
  const candidates = [
    path.join(repoRoot, ".agents", "plugins", "code-agents-context-sync", "plugin.json"),
    path.join(os.homedir(), ".gemini", "config", "plugins", "code-agents-context-sync", "plugin.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const hooksPath = path.join(path.dirname(c), "hooks.json");
      const hasHooks = fs.existsSync(hooksPath);
      return hasHooks ? `enabled (${path.dirname(c)}), hooks configured` : `installed (${path.dirname(c)})`;
    }
  }
  return "not installed (run: ctxsync install antigravity)";
}

function detectAllHarnessStatus(repoRoot: string): Record<string, string> {
  const home = os.homedir();
  const check = (paths: string[], installCmd: string): string => {
    for (const p of paths) {
      if (fs.existsSync(p)) return `installed (${path.dirname(p)})`;
    }
    return `not installed (run: ${installCmd})`;
  };

  return {
    antigravity: detectPluginStatus(repoRoot),
    claude: check(
      [
        path.join(home, ".claude", "plugins", "code-agents-context-sync", ".claude-plugin", "plugin.json"),
        path.join(repoRoot, ".claude", "hooks", "ctxsync", "ctxsync.mjs"),
      ],
      "ctxsync install claude",
    ),
    codex: check(
      [
        path.join(home, ".codex", "plugins", "code-agents-context-sync", "plugin.json"),
        path.join(repoRoot, ".codex", "plugins", "code-agents-context-sync", "plugin.json"),
      ],
      "ctxsync install codex",
    ),
    grok: check(
      [
        path.join(home, ".grok", "plugins", "code-agents-context-sync", "plugin.json"),
        path.join(repoRoot, ".grok", "plugins", "code-agents-context-sync", "plugin.json"),
      ],
      "ctxsync install grok",
    ),
    cursor: check(
      [
        path.join(home, ".cursor", "plugins", "code-agents-context-sync", ".cursor-plugin", "plugin.json"),
        path.join(repoRoot, ".cursor", "plugins", "code-agents-context-sync", ".cursor-plugin", "plugin.json"),
      ],
      "ctxsync install cursor",
    ),
    copilot: check(
      [path.join(repoRoot, ".github", "hooks", "ctxsync.json")],
      "ctxsync install copilot",
    ),
    windsurf: check(
      [
        path.join(home, ".codeium", "windsurf", "plugins", "code-agents-context-sync", "hooks.json"),
        path.join(repoRoot, ".windsurf", "hooks", "ctxsync", "ctxsync.mjs"),
      ],
      "ctxsync install windsurf",
    ),
  };
}

export function buildMcpSnippets(): Record<string, string> {
  return {
    "Cursor (.cursor/mcp.json)": JSON.stringify(
      {
        mcpServers: {
          ctxsync: {
            command: "npx",
            args: ["-y", "ctxsync@1", "mcp"],
          },
        },
      },
      null,
      2,
    ),
    "Claude Code (.mcp.json)": JSON.stringify(
      {
        mcpServers: {
          ctxsync: {
            command: "npx",
            args: ["-y", "ctxsync@1", "mcp"],
          },
        },
      },
      null,
      2,
    ),
    "VS Code / Copilot (.vscode/mcp.json)": JSON.stringify(
      {
        servers: {
          ctxsync: {
            type: "stdio",
            command: "npx",
            args: ["-y", "ctxsync@1", "mcp"],
          },
        },
      },
      null,
      2,
    ),
    "OpenAI Codex CLI (~/.codex/config.toml)": [
      "[mcp_servers.ctx]",
      'command = "npx"',
      'args = ["-y", "ctxsync@1", "mcp"]',
    ].join("\n"),
    "xAI Grok Build (~/.grok/config.toml)": [
      "[mcp_servers.ctx]",
      'command = "npx"',
      'args = ["-y", "ctxsync@1", "mcp"]',
    ].join("\n"),
    "Windsurf (~/.codeium/windsurf/mcp_config.json)": JSON.stringify(
      {
        mcpServers: {
          ctx: {
            command: "npx",
            args: ["-y", "ctxsync@1", "mcp"],
          },
        },
      },
      null,
      2,
    ),
  };
}

/**
 * Inspect workspace health for `ctxsync doctor` and `context_status`.
 */
export function runDoctor(repoRoot: string): DoctorReport {
  const resolvedRoot = path.resolve(repoRoot);
  const contextDir = path.join(resolvedRoot, CONTEXT_DIR_NAME);
  const pluginStatus = detectPluginStatus(resolvedRoot);
  const harnessStatus = detectAllHarnessStatus(resolvedRoot);
  const mcpSnippets = buildMcpSnippets();

  if (!fs.existsSync(contextDir) || !fs.statSync(contextDir).isDirectory()) {
    return {
      contextFound: false,
      repoRoot: resolvedRoot,
      ruleCount: 0,
      skillCount: 0,
      memoryFiles: 0,
      targets: [],
      drift: "out-of-sync",
      driftDetails: [".ctxsync_context/ not initialized (run `npx ctxsync init` or `npx ctxsync import`)"],
      mergeConflicts: [],
      degraded: [],
      alwaysOnTokens: 0,
      maxAlwaysTokens: 8000,
      lintIssues: [],
      pluginStatus,
      harnessStatus,
      mcpSnippets,
    };
  }

  const model = loadContextModel(resolvedRoot);
  const plan = computeSyncPlan(model);
  const lintIssues = lintModel(model);
  const mergeConflicts = findUnresolvedMergeConflicts(model);
  const alwaysOnTokens = calculateAlwaysOnTokens(model);

  const memoryFiles =
    (model.memory.decisions ? 1 : 0) + (model.memory.handoff ? 1 : 0);

  let drift: DoctorReport["drift"] = "none";
  const driftDetails: string[] = [];
  if (
    plan.counts.conflict > 0 ||
    plan.counts["stale-conflict"] > 0 ||
    mergeConflicts.length > 0
  ) {
    drift = "conflict";
  } else if (checkPlanHasDrift(plan)) {
    drift = "out-of-sync";
  }
  for (const item of plan.items) {
    if (item.action !== "unchanged") {
      driftDetails.push(`${item.action}: ${item.path} (${item.reason})`);
    }
  }

  return {
    contextFound: true,
    repoRoot: resolvedRoot,
    ruleCount: model.rules.length,
    skillCount: model.skills.length,
    memoryFiles,
    targets: model.config.targets,
    drift,
    driftDetails,
    mergeConflicts,
    degraded: plan.degraded,
    alwaysOnTokens,
    maxAlwaysTokens: model.config.lint.maxAlwaysTokens,
    lintIssues,
    pluginStatus,
    harnessStatus,
    mcpSnippets,
  };
}

export function formatDoctorReport(report: DoctorReport, showMcp = false): string {
  const pad = (label: string) => `${label} ${".".repeat(Math.max(2, 26 - label.length))}`;
  const lines: string[] = [];

  if (!report.contextFound) {
    lines.push(`${pad(".ctxsync_context/")} not found`);
    lines.push(`${pad("Antigravity plugin")} ${report.pluginStatus}`);
  for (const [name, status] of Object.entries(report.harnessStatus)) {
    if (name === "antigravity") continue;
    lines.push(`${pad(`${name[0]!.toUpperCase()}${name.slice(1)} plugin`)} ${status}`);
  }
    lines.push("");
    lines.push("Run `npx ctxsync init` (new project) or `npx ctxsync import` (existing rules).");
    return lines.join("\n");
  }

  lines.push(
    `${pad(".ctxsync_context/")} found (${report.ruleCount} rules, ${report.skillCount} skills, memory: ${report.memoryFiles} files)`,
  );
  lines.push(`${pad("Targets")} ${report.targets.join(", ")}`);
  lines.push(`${pad("Drift")} ${report.drift}`);

  if (report.mergeConflicts.length > 0) {
    const files = report.mergeConflicts.map((c) => `${c.file}:${c.line}`).join(", ");
    lines.push(
      `${pad("Merge conflicts")} ${report.mergeConflicts.length} UNRESOLVED (${files})`,
    );
  } else {
    lines.push(`${pad("Merge conflicts")} none`);
  }

  if (report.degraded.length === 0) {
    lines.push(`${pad("Degraded")} 0`);
  } else {
    const adapters = Array.from(new Set(report.degraded.map((d) => d.adapter))).join(", ");
    lines.push(`${pad("Degraded")} ${report.degraded.length} (${adapters})`);
  }

  lines.push(
    `${pad("Always-on size")} ${report.alwaysOnTokens} tokens (limit ${report.maxAlwaysTokens})`,
  );
  lines.push(`${pad("Antigravity plugin")} ${report.pluginStatus}`);
  for (const [name, status] of Object.entries(report.harnessStatus)) {
    if (name === "antigravity") continue;
    lines.push(`${pad(`${name[0]!.toUpperCase()}${name.slice(1)} plugin`)} ${status}`);
  }

  const errors = report.lintIssues.filter((i) => i.severity === "error").length;
  const warnings = report.lintIssues.filter((i) => i.severity === "warning").length;
  lines.push(`${pad("Lint")} ${errors} errors, ${warnings} warnings`);

  if (report.driftDetails.length > 0) {
    lines.push("");
    lines.push("Drift details:");
    for (const d of report.driftDetails) {
      lines.push(`  - ${d}`);
    }
  }

  if (showMcp) {
    lines.push("");
    lines.push("Optional MCP snippets (add manually; ctxsync never edits external tool configs):");
    for (const [tool, snippet] of Object.entries(report.mcpSnippets)) {
      lines.push(`\n# ${tool}`);
      lines.push(snippet);
    }
  }

  return lines.join("\n");
}
