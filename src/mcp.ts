import * as path from "node:path";
import {
  findUnresolvedMergeConflicts,
  formatMergeConflictsReport,
} from "./conflicts.js";
import { runDoctor } from "./doctor.js";
import { explainFile } from "./explain.js";
import { exportContextZip } from "./export.js";
import { atomicWriteFile } from "./lock.js";
import { addDecision, searchMemory, writeHandoff } from "./memory.js";
import { loadContextModel, serializeRule } from "./model.js";
import {
  CONTEXT_DIR_NAME,
  findContextRoot,
  isValidRuleId,
  normalizeGlob,
} from "./paths.js";
import { applySyncPlan, computeSyncPlan, syncRepo } from "./plan.js";
import { detectSecrets } from "./secrets.js";
import { ACTIVATION_MODES, type ActivationMode, type TargetId } from "./types.js";
import { watchContext } from "./watch.js";

const SERVER_NAME = "code-agents-context-sync";
const SERVER_VERSION = "1.0.0";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "context_status",
    description:
      "Inspect .ctxsync_context/ status: whether initialized, targets, drift, unresolved merge conflicts, degraded rules, always-on token usage, and lint results.",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: {
          type: "string",
          description: "Optional path inside the repository (defaults to current working directory).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "context_sync",
    description:
      "Compute a sync plan for .ctxsync_context/ across all targets. With apply=false (default) returns the dry-run plan and any unresolved merge conflicts; with apply=true writes generated files (blocked if unresolved merge conflicts exist unless force=true).",
    inputSchema: {
      type: "object",
      properties: {
        apply: {
          type: "boolean",
          default: false,
          description: "Set true to write generated files. Defaults to false (dry-run plan).",
        },
        yes: {
          type: "boolean",
          default: false,
          description: "Confirm overwriting pre-existing unmanaged target files.",
        },
        force: {
          type: "boolean",
          default: false,
          description: "Force sync even if manual edits or unresolved merge conflict markers exist.",
        },
        workspacePath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rules_add",
    description:
      "Add or update a project rule in .ctxsync_context/rules/<id>.md and sync generated files across all targets. Secrets are rejected. Rule deletion is not permitted via MCP.",
    inputSchema: {
      type: "object",
      required: ["id", "activation", "body"],
      properties: {
        id: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
          description: "kebab-case rule identifier (e.g. 'vitest-testing', 'database').",
        },
        activation: {
          type: "string",
          enum: ["always", "auto", "files", "manual"],
          description: "When the rule activates.",
        },
        description: {
          type: "string",
          description: "One-line summary of when to apply (required for auto and manual).",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Repository-relative glob patterns (required for files activation).",
        },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of target adapters.",
        },
        body: {
          type: "string",
          description: "Markdown rule instructions.",
        },
        workspacePath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rules_explain",
    description:
      "Explain which rules apply to a given repository file path across each configured target tool, marking any degradations.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Repository-relative file path (e.g. 'src/billing/invoice.ts').",
        },
        workspacePath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_add_decision",
    description:
      "Prepend a numbered architectural decision (D-NNN, <= 6 lines) to .ctxsync_context/memory/decisions.md and sync targets. Rejects secrets.",
    inputSchema: {
      type: "object",
      required: ["title", "decision", "why"],
      properties: {
        title: { type: "string", description: "Short decision title." },
        decision: { type: "string", description: "What was decided." },
        why: { type: "string", description: "Rationale / evidence." },
        rejected: { type: "string", description: "Optional rejected alternative and reason." },
        affects: { type: "string", description: "Optional affected files/paths." },
        source: { type: "string", description: "Optional source tool/session identifier." },
        workspacePath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_handoff",
    description:
      "Overwrite .ctxsync_context/memory/handoff.md (<= 40 lines) with structured work-in-progress state and sync targets so Antigravity, Claude Code, Cursor, and Copilot share it. Rejects secrets.",
    inputSchema: {
      type: "object",
      required: ["goal", "done", "next"],
      properties: {
        goal: { type: "string", description: "Primary objective of current work." },
        done: {
          type: "array",
          items: { type: "string" },
          description: "Completed items.",
        },
        next: {
          type: "array",
          items: { type: "string" },
          description: "Ordered next steps.",
        },
        doNotTouch: {
          type: "array",
          items: { type: "string" },
          description: "Optional files or areas not to modify.",
        },
        questions: {
          type: "array",
          items: { type: "string" },
          description: "Optional open questions.",
        },
        source: { type: "string", description: "Optional IDE/agent name." },
        workspacePath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_search",
    description:
      "Search across .ctxsync_context/memory/decisions.md, handoff.md, and .ctxsync_context/rules/*.md returning matching snippets with IDs.",
    inputSchema: {
      type: "object",
      required: ["q"],
      properties: {
        q: { type: "string", description: "Search query terms." },
        workspacePath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "context_export",
    description:
      "Export all skills, AGENTS.md, CLAUDE.md, rules, memory, overrides, and IDE configurations/settings into a deterministic ZIP package inside the workspace. Rejects files containing detected secrets.",
    inputSchema: {
      type: "object",
      properties: {
        outputPath: {
          type: "string",
          description:
            "Optional workspace-relative output ZIP file path (defaults to 'context-export.zip').",
        },
        includeGenerated: {
          type: "boolean",
          default: true,
          description:
            "Include generated/IDE files (AGENTS.md, CLAUDE.md, .agents/, .cursor/, .claude/, .github/, .windsurf/, .codex/, MCP configs). Set false to export only .ctxsync_context/.",
        },
        workspacePath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];

function resolveWorkspaceRoot(args: Record<string, unknown>): string {
  const hint =
    typeof args.workspacePath === "string" && args.workspacePath.trim()
      ? args.workspacePath.trim()
      : process.env.WORKSPACE_ROOT || process.cwd();
  return findContextRoot(hint) ?? path.resolve(hint);
}

/**
 * Execute an MCP tool call and return MCP `CallToolResult`.
 */
export function executeMcpTool(
  name: string,
  rawArgs: Record<string, unknown> | undefined,
): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  const args = rawArgs ?? {};
  try {
    const repoRoot = resolveWorkspaceRoot(args);

    switch (name) {
      case "context_status": {
        const report = runDoctor(repoRoot);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  contextFound: report.contextFound,
                  repoRoot: report.repoRoot,
                  rules: report.ruleCount,
                  skills: report.skillCount,
                  memoryFiles: report.memoryFiles,
                  targets: report.targets,
                  drift: report.drift,
                  driftDetails: report.driftDetails,
                  mergeConflicts: report.mergeConflicts,
                  degraded: report.degraded,
                  alwaysOnTokens: report.alwaysOnTokens,
                  maxAlwaysTokens: report.maxAlwaysTokens,
                  lintIssues: report.lintIssues,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case "context_sync": {
        const apply = args.apply === true;
        const yes = args.yes === true;
        const force = args.force === true;
        const model = loadContextModel(repoRoot);
        const mergeConflicts = findUnresolvedMergeConflicts(model);

        if (!apply) {
          const plan = computeSyncPlan(model);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    applied: false,
                    mergeConflicts,
                    counts: plan.counts,
                    degraded: plan.degraded,
                    changes: plan.items
                      .filter((i) => i.action !== "unchanged")
                      .map((i) => ({
                        path: i.path,
                        action: i.action,
                        adapter: i.adapter,
                        reason: i.reason,
                        degraded: i.degraded,
                      })),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (mergeConflicts.length > 0 && !force) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  `Refused to sync: ${mergeConflicts.length} unresolved merge conflict(s) in .ctxsync_context/.` +
                  formatMergeConflictsReport(mergeConflicts),
              },
            ],
          };
        }

        const res = applySyncPlan(model, { yes, force });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  applied: true,
                  written: res.written,
                  deleted: res.deleted,
                  skippedConflicts: res.skippedConflicts,
                  skippedForeign: res.skippedForeign,
                  degraded: res.plan.degraded,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case "rules_add": {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!isValidRuleId(id)) {
          throw new Error(
            `Invalid rule id "${id}". Must be kebab-case matching ^[a-z0-9][a-z0-9-]{0,63}$.`,
          );
        }
        const activation = typeof args.activation === "string" ? args.activation.trim() : "";
        if (!ACTIVATION_MODES.includes(activation as ActivationMode)) {
          throw new Error(
            `Invalid activation "${activation}". Must be one of: ${ACTIVATION_MODES.join(", ")}.`,
          );
        }
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (!body) {
          throw new Error(`Rule "body" must be non-empty.`);
        }
        const description =
          typeof args.description === "string" && args.description.trim()
            ? args.description.trim()
            : undefined;
        if ((activation === "auto" || activation === "manual") && !description) {
          throw new Error(`"description" is required for activation="${activation}".`);
        }

        const files = Array.isArray(args.files)
          ? args.files
              .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              .map(normalizeGlob)
          : undefined;
        if (activation === "files" && (!files || files.length === 0)) {
          throw new Error(`"files" (non-empty array of globs) is required for activation="files".`);
        }

        const targets = Array.isArray(args.targets)
          ? args.targets.filter((x): x is TargetId => typeof x === "string" && x.trim().length > 0)
          : undefined;

        const secrets = detectSecrets(`${description ?? ""}\n${body}`);
        if (secrets.length > 0) {
          const summary = secrets.map((s) => `${s.kind} (${s.masked})`).join(", ");
          throw new Error(
            `Refused to write rule "${id}": detected potential secret(s): ${summary}.`,
          );
        }

        const ruleRel = `${CONTEXT_DIR_NAME}/rules/${id}.md`;
        const content = serializeRule({
          id,
          activation: activation as ActivationMode,
          description,
          files,
          targets,
          body,
        });
        atomicWriteFile(repoRoot, ruleRel, content);

        // Immediately sync across all targets
        const syncRes = syncRepo(repoRoot);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  created: ruleRel,
                  written: syncRes.written,
                  skippedConflicts: syncRes.skippedConflicts,
                  degraded: syncRes.plan.degraded,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case "rules_explain": {
        const targetPath = typeof args.path === "string" ? args.path.trim() : "";
        if (!targetPath) {
          throw new Error(`"path" argument is required.`);
        }
        const model = loadContextModel(repoRoot);
        const report = explainFile(model, targetPath);
        return {
          content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
        };
      }

      case "memory_add_decision": {
        const res = addDecision(repoRoot, {
          title: String(args.title ?? ""),
          decision: String(args.decision ?? ""),
          why: String(args.why ?? ""),
          rejected: typeof args.rejected === "string" ? args.rejected : undefined,
          affects: typeof args.affects === "string" ? args.affects : undefined,
          source: typeof args.source === "string" ? args.source : "Antigravity",
        });
        let synced: string[] = [];
        try {
          synced = syncRepo(repoRoot).written;
        } catch {
          // If .ctxsync_context/context.json wasn't initialized yet, keep decision saved cleanly
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ...res, synced }, null, 2),
            },
          ],
        };
      }

      case "memory_handoff": {
        const res = writeHandoff(repoRoot, {
          goal: String(args.goal ?? ""),
          done: Array.isArray(args.done) ? args.done.map(String) : [],
          next: Array.isArray(args.next) ? args.next.map(String) : [],
          doNotTouch: Array.isArray(args.doNotTouch) ? args.doNotTouch.map(String) : undefined,
          questions: Array.isArray(args.questions) ? args.questions.map(String) : undefined,
          source: typeof args.source === "string" ? args.source : "Antigravity",
        });
        let synced: string[] = [];
        try {
          synced = syncRepo(repoRoot).written;
        } catch {
          // Keep handoff saved even if sync skipped
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { filePath: res.filePath, lineCount: res.lineCount, synced },
                null,
                2,
              ),
            },
          ],
        };
      }

      case "memory_search": {
        const q = typeof args.q === "string" ? args.q : "";
        const matches = searchMemory(repoRoot, q);
        return {
          content: [{ type: "text", text: JSON.stringify({ query: q, matches }, null, 2) }],
        };
      }

      case "context_export": {
        const outputPath =
          typeof args.outputPath === "string" && args.outputPath.trim()
            ? args.outputPath.trim()
            : undefined;
        const includeGenerated = args.includeGenerated !== false;
        const res = exportContextZip(repoRoot, {
          outputPath,
          includeGenerated,
          allowSecrets: false,
          enforceWorkspaceBoundary: true,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  outputPath: res.outputPath,
                  scope: res.scope,
                  includeGenerated: res.includeGenerated,
                  fileCount: res.fileCount,
                  totalBytes: res.totalBytes,
                  zipBytes: res.zipBytes,
                  files: res.files.map((f) => ({
                    path: f.path,
                    category: f.category,
                    bytes: f.bytes,
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      default:
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: "${name}"` }],
        };
    }
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }
}

/**
 * Handle a single JSON-RPC 2.0 MCP message and return a response (or null for notifications).
 */
export function handleMcpMessage(msg: JsonRpcRequest): JsonRpcResponse | null {
  const id = msg.id ?? null;
  const method = msg.method;

  // Notifications have no id and expect no response
  if (msg.id === undefined && typeof method === "string") {
    return null;
  }

  if (typeof method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request: missing method" },
    };
  }

  switch (method) {
    case "initialize": {
      const clientVersion =
        typeof msg.params?.protocolVersion === "string"
          ? msg.params.protocolVersion
          : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        },
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };

    case "tools/call": {
      const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const toolArgs =
        msg.params?.arguments && typeof msg.params.arguments === "object"
          ? (msg.params.arguments as Record<string, unknown>)
          : undefined;
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: missing tool name" },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: executeMcpTool(toolName, toolArgs),
      };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

/**
 * Start the stdio JSON-RPC 2.0 MCP server (newline-delimited framing per MCP spec).
 * Automatically watches `.ctxsync_context/` in the background (fail-open) so saving any file
 * in `.ctxsync_context/` from any IDE or harness re-syncs all targets without extra setup.
 */
export function startMcpStdioServer(): void {
  let buffer = "";
  const watchers = new Map<string, { close: () => void }>();

  const ensureWatching = (candidatePath?: string) => {
    if (process.env.CTXSYNC_DISABLE_WATCH === "1") return;
    try {
      const start =
        candidatePath && candidatePath.trim()
          ? candidatePath.trim()
          : process.env.WORKSPACE_ROOT || process.cwd();
      const root = findContextRoot(start);
      if (!root || watchers.has(root)) return;
      const handle = watchContext(root, { unref: true });
      watchers.set(root, handle);
    } catch {
      // Fail-open: never disrupt MCP server if fs.watch is unavailable
    }
  };

  const closeWatchers = () => {
    for (const handle of watchers.values()) {
      try {
        handle.close();
      } catch {
        // Ignore close errors
      }
    }
    watchers.clear();
  };

  // Watch the active workspace's .ctxsync_context/ automatically on startup
  ensureWatching();

  const writeResponse = (resp: JsonRpcResponse) => {
    process.stdout.write(JSON.stringify(resp) + "\n");
  };

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    const toolArgs = parsed.params?.arguments as Record<string, unknown> | undefined;
    if (typeof toolArgs?.workspacePath === "string") {
      ensureWatching(toolArgs.workspacePath);
    }
    const resp = handleMcpMessage(parsed);
    if (resp) {
      writeResponse(resp);
    }
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      processLine(line);
    }
  });

  process.stdin.on("end", () => {
    if (buffer.trim()) {
      processLine(buffer);
    }
    closeWatchers();
  });
}
