import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
  degraded: SyncPlan["degraded"];
  alwaysOnTokens: number;
  maxAlwaysTokens: number;
  lintIssues: LintIssue[];
  pluginStatus: string;
  mcpSnippets: Record<string, string>;
}

function detectPluginStatus(repoRoot: string): string {
  const candidates = [
    path.join(repoRoot, ".agents", "plugins", "ag-context-sync", "plugin.json"),
    path.join(os.homedir(), ".gemini", "config", "plugins", "ag-context-sync", "plugin.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const hooksPath = path.join(path.dirname(c), "hooks.json");
      const hasHooks = fs.existsSync(hooksPath);
      return hasHooks ? `enabled (${path.dirname(c)}), hooks configured` : `installed (${path.dirname(c)})`;
    }
  }
  return "not installed (install via: agy plugin install <repo> or copy to ~/.gemini/config/plugins/ag-context-sync/)";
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
  };
}

/**
 * Inspect workspace health for `ctxsync doctor` and `context_status`.
 */
export function runDoctor(repoRoot: string): DoctorReport {
  const resolvedRoot = path.resolve(repoRoot);
  const contextDir = path.join(resolvedRoot, CONTEXT_DIR_NAME);
  const pluginStatus = detectPluginStatus(resolvedRoot);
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
      driftDetails: [".context/ not initialized (run `npx ctxsync init` or `npx ctxsync import`)"],
      degraded: [],
      alwaysOnTokens: 0,
      maxAlwaysTokens: 8000,
      lintIssues: [],
      pluginStatus,
      mcpSnippets,
    };
  }

  const model = loadContextModel(resolvedRoot);
  const plan = computeSyncPlan(model);
  const lintIssues = lintModel(model);
  const alwaysOnTokens = calculateAlwaysOnTokens(model);

  const memoryFiles =
    (model.memory.decisions ? 1 : 0) + (model.memory.handoff ? 1 : 0);

  let drift: DoctorReport["drift"] = "none";
  const driftDetails: string[] = [];
  if (plan.counts.conflict > 0 || plan.counts["stale-conflict"] > 0) {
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
    degraded: plan.degraded,
    alwaysOnTokens,
    maxAlwaysTokens: model.config.lint.maxAlwaysTokens,
    lintIssues,
    pluginStatus,
    mcpSnippets,
  };
}

export function formatDoctorReport(report: DoctorReport, showMcp = false): string {
  const pad = (label: string) => `${label} ${".".repeat(Math.max(2, 26 - label.length))}`;
  const lines: string[] = [];

  if (!report.contextFound) {
    lines.push(`${pad(".context/")} not found`);
    lines.push(`${pad("Antigravity plugin")} ${report.pluginStatus}`);
    lines.push("");
    lines.push("Run `npx ctxsync init` (new project) or `npx ctxsync import` (existing rules).");
    return lines.join("\n");
  }

  lines.push(
    `${pad(".context/")} found (${report.ruleCount} rules, ${report.skillCount} skills, memory: ${report.memoryFiles} files)`,
  );
  lines.push(`${pad("Targets")} ${report.targets.join(", ")}`);
  lines.push(`${pad("Drift")} ${report.drift}`);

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
