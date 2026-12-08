import * as os from "node:os";
import * as path from "node:path";
import { adoptGeneratedFile } from "./adopt.js";
import {
  findUnresolvedMergeConflicts,
  formatMergeConflictsReport,
} from "./conflicts.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { explainFile } from "./explain.js";
import { exportContextZip } from "./export.js";
import { installGitPreCommitHook } from "./git-hook.js";
import { syncGlobalProfile } from "./global.js";
import { importExistingRules } from "./import.js";
import { initContext } from "./init.js";
import {
  ALL_HARNESSES,
  installHarness,
  isHarnessName,
  uninstallHarness,
  type HarnessName,
  type InstallScope,
} from "./install.js";
import { lintModel } from "./lint.js";
import { startMcpStdioServer } from "./mcp.js";
import { loadContextModel } from "./model.js";
import { findContextRoot } from "./paths.js";
import {
  applySyncPlan,
  checkPlanHasDrift,
  computeSyncPlan,
  ejectRepo,
  formatUnifiedDiff,
} from "./plan.js";
import { watchContext } from "./watch.js";

export const CLI_VERSION = "1.0.0";

const HELP_TEXT = `ctxsync v${CLI_VERSION} — Code Agents Context Sync (Antigravity, Cursor, Claude Code, Copilot, AGENTS.md)

Usage:
  ctxsync <command> [options]

Commands:
  init [--global]                    Initialize .ctxsync_context/ (or ~/.ctxsync_context/ with --global)
  import [--from a,b] [--dry-run]    Import existing IDE rules & skills into .ctxsync_context/
  sync [--check] [--dry-run] [--yes] [--force] [--global]
                                     Sync .ctxsync_context/ to all configured IDE targets
  diff                               Show unified diff of what sync would change
  adopt <file>                       Pull manual edits from a generated file back into .ctxsync_context/
  explain <file>                     Show which rules apply to <file> in each target tool
  lint                               Check size limits, always-on budget, descriptions, conflicts, secrets
  watch [--yes]                      Watch .ctxsync_context/ and re-sync automatically on edits
  hook install                       Install \`ctxsync sync --check\` into .git/hooks/pre-commit
  install <harness|all> [--global|--project] [--dry-run]
                                     Install native plugin/hooks/MCP/skills for a harness
                                     (antigravity, claude, codex, grok, cursor, copilot, windsurf, all)
  uninstall <harness|all> [--global|--project] [--dry-run]
                                     Remove ctxsync plugin/hooks/MCP/skills for a harness
  mcp                                Run the MCP server over stdio
  doctor [--mcp]                     Diagnose .ctxsync_context/, drift, degradations, plugin status (& MCP snippets)
  export [--out <file.zip>] [--source-only] [--global] [--allow-secrets]
                                     Export skills, AGENTS.md/CLAUDE.md, rules, memory & configs as a ZIP package
  eject                              Remove ctxsync markers and .sync-lock.json cleanly

Global options:
  --cwd <path>                       Run against a specific repository directory
  -h, --help                         Show this help message
  -v, --version                      Show version
`;

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (
          (key === "from" || key === "cwd" || key === "home" || key === "out") &&
          next !== undefined &&
          !next.startsWith("-")
        ) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === "-o") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags.out = next;
        i++;
      } else {
        flags.out = true;
      }
    } else if (token === "-h") {
      flags.help = true;
    } else if (token === "-v") {
      flags.version = true;
    } else if (token === "-y") {
      flags.yes = true;
    } else {
      positional.push(token);
    }
  }

  return { positional, flags };
}

function resolveRepo(flags: Record<string, string | boolean>, requireContext = true): string {
  const start =
    typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  if (!requireContext) return start;
  return findContextRoot(start) ?? start;
}

/**
 * Execute the ctxsync CLI and return an exit code (0 = ok, 1 = error/drift).
 */
export async function runCli(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgv(argv);
  const cmd = positional[0];

  if (flags.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  if (!cmd || flags.help || cmd === "help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  try {
    switch (cmd) {
      case "init": {
        const isGlobal = flags.global === true;
        const root = isGlobal
          ? path.resolve(typeof flags.home === "string" ? flags.home : os.homedir())
          : resolveRepo(flags, false);
        const res = initContext(root);
        process.stdout.write(`Initialized ${res.contextDir}\n`);
        for (const f of res.createdFiles) {
          process.stdout.write(`  created  ${f}\n`);
        }
        for (const f of res.skippedFiles) {
          process.stdout.write(`  skipped  ${f} (already exists)\n`);
        }
        process.stdout.write(
          `\nNext steps:\n  npx ctxsync sync --dry-run\n  npx ctxsync sync --yes\n`,
        );
        return 0;
      }

      case "import": {
        const root = resolveRepo(flags, false);
        const from =
          typeof flags.from === "string"
            ? flags.from
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined;
        const dryRun = flags["dry-run"] === true;
        const res = importExistingRules(root, { from, dryRun });
        process.stdout.write(
          `${dryRun ? "[dry-run] " : ""}Discovered ${res.totalDiscovered} rule entries.\n`,
        );
        if (res.createdConfig) {
          process.stdout.write(`  + .ctxsync_context/context.json\n`);
        }
        if (res.agentsMdWritten) {
          const agentsConflict = res.agentsMdHasConflict
            ? " [MERGE CONFLICT — action required]"
            : "";
          process.stdout.write(`  + .ctxsync_context/AGENTS.md${agentsConflict}\n`);
        }
        for (const group of res.rules) {
          const dupNote =
            group.mergedDuplicates > 0
              ? ` (merged ${group.mergedDuplicates} duplicate(s))`
              : "";
          const conflictNote = group.hasConflict
            ? " [MERGE CONFLICT — action required]"
            : "";
          process.stdout.write(
            `  + ${group.targetPath} <- ${group.sources.join(", ")}${dupNote}${conflictNote}\n`,
          );
        }
        for (const skill of res.skillsImported) {
          process.stdout.write(`  + .ctxsync_context/skills/${skill}/\n`);
        }

        if (res.conflicts.length > 0) {
          process.stderr.write(formatMergeConflictsReport(res.conflicts) + "\n");
          process.stdout.write(
            `\nOriginals were NOT deleted. Resolve the ${res.conflicts.length} merge conflict(s) above before running \`npx ctxsync sync --yes\`.\n`,
          );
        } else {
          process.stdout.write(
            `\nOriginals were NOT deleted. Review .ctxsync_context/, then run:\n  npx ctxsync sync --dry-run\n  npx ctxsync sync --yes\n`,
          );
        }
        return 0;
      }

      case "sync": {
        if (flags.global === true) {
          const res = syncGlobalProfile({
            homeDir: typeof flags.home === "string" ? flags.home : undefined,
            dryRun: flags["dry-run"] === true,
            confirmed: flags.yes === true || flags.force === true,
          });
          process.stdout.write(
            `Global profile (${res.homeDir}): ${res.planned.length} target file(s), ${res.written.length} written.\n`,
          );
          for (const f of flags["dry-run"] ? res.planned : res.written) {
            process.stdout.write(`  ${flags["dry-run"] ? "plan" : "write"}  ~/${f}\n`);
          }
          for (const note of res.notes) {
            process.stdout.write(`  note   ${note}\n`);
          }
          return 0;
        }

        const root = resolveRepo(flags, true);
        const model = loadContextModel(root);
        const check = flags.check === true;
        const dryRun = flags["dry-run"] === true;
        const yes = flags.yes === true;
        const force = flags.force === true;

        // Immediately surface unresolved import merge conflicts before writing any IDE files
        const mergeConflicts = findUnresolvedMergeConflicts(model);
        if (mergeConflicts.length > 0) {
          process.stderr.write(formatMergeConflictsReport(mergeConflicts) + "\n");
          if (check) {
            process.stderr.write(
              `\nSync check failed: resolve unresolved merge conflict(s) in .ctxsync_context/ before syncing.\n`,
            );
            return 1;
          }
          if (!dryRun && !force) {
            process.stderr.write(
              `\nSync aborted to avoid writing merge conflict markers into IDE files.\nResolve the conflict(s) above and re-run \`npx ctxsync sync --yes\` (or pass \`--force\` to sync anyway).\n`,
            );
            return 1;
          }
        }

        // Surface always-on budget warning and lint errors during sync
        const lintIssues = lintModel(model);
        for (const issue of lintIssues) {
          if (issue.code === "MERGE_CONFLICT") continue; // Already printed prominently above
          if (issue.code === "ALWAYS_ON_BUDGET" || issue.severity === "error") {
            process.stderr.write(
              `[${issue.severity}] ${issue.code} (${issue.file}): ${issue.message}${issue.suggestion ? ` — ${issue.suggestion}` : ""}\n`,
            );
          }
        }

        if (check) {
          const plan = computeSyncPlan(model);
          let hasError = false;
          for (const item of plan.items) {
            if (item.action === "unchanged") continue;
            if (item.action === "foreign") {
              process.stderr.write(`warning  ${item.path}: ${item.reason}\n`);
              continue;
            }
            hasError = true;
            const srcHint =
              item.sources.length > 0 ? ` [source: ${item.sources.join(", ")}]` : "";
            process.stderr.write(`error    ${item.action} ${item.path}: ${item.reason}${srcHint}\n`);
          }
          if (plan.degraded.length > 0) {
            for (const d of plan.degraded) {
              process.stdout.write(`degraded ${d.path} (${d.adapter}): ${d.reason}\n`);
            }
          }
          if (hasError || checkPlanHasDrift(plan)) {
            process.stderr.write(
              `\nSync check failed: generated files are out of sync with .ctxsync_context/.\nRun \`npx ctxsync sync\` (or \`npx ctxsync adopt <file>\` to keep a manual edit).\n`,
            );
            return 1;
          }
          process.stdout.write(
            `Sync check passed (${plan.counts.unchanged} files up to date, ${plan.degraded.length} degraded).\n`,
          );
          return 0;
        }

        const res = applySyncPlan(model, { dryRun, yes, force });
        for (const item of res.plan.items) {
          if (item.action === "unchanged") continue;
          const prefix = dryRun ? `[dry-run] ${item.action}` : item.action;
          process.stdout.write(`  ${prefix.padEnd(18)} ${item.path}\n`);
          if (item.action === "conflict" && !force) {
            const oldText = item.diskContent?.toString("utf8") ?? "";
            const newText =
              typeof item.rendered?.content === "string"
                ? item.rendered.content
                : "";
            process.stdout.write(`    ${item.reason}\n`);
            if (oldText || newText) {
              process.stdout.write(
                formatUnifiedDiff(item.path, oldText, newText)
                  .split("\n")
                  .map((l) => `    ${l}`)
                  .join("\n") + "\n",
              );
            }
          } else if (item.action === "foreign" && !yes && !force) {
            process.stdout.write(`    ${item.reason}\n`);
          }
        }

        if (res.plan.degraded.length > 0) {
          process.stdout.write(`\nDegraded rules (${res.plan.degraded.length}):\n`);
          for (const d of res.plan.degraded) {
            process.stdout.write(`  - ${d.path} (${d.adapter}): ${d.reason}\n`);
          }
        }

        if (!dryRun) {
          process.stdout.write(
            `\nSynced: ${res.written.length} written, ${res.deleted.length} deleted, ${res.plan.counts.unchanged} unchanged`,
          );
          if (res.skippedConflicts.length > 0) {
            process.stdout.write(`, ${res.skippedConflicts.length} conflict(s) skipped`);
          }
          if (res.skippedForeign.length > 0) {
            process.stdout.write(`, ${res.skippedForeign.length} foreign file(s) skipped (use --yes to overwrite)`);
          }
          process.stdout.write(".\n");
        }

        return res.skippedConflicts.length > 0 ? 1 : 0;
      }

      case "diff": {
        const root = resolveRepo(flags, true);
        const model = loadContextModel(root);
        const plan = computeSyncPlan(model);
        let printed = 0;

        for (const item of plan.items) {
          if (item.action === "unchanged") continue;
          printed++;
          const oldText = item.diskContent ? item.diskContent.toString("utf8") : "";
          const newText =
            typeof item.rendered?.content === "string"
              ? item.rendered.content
              : item.rendered?.content
                ? "[binary file]"
                : "";
          process.stdout.write(`# [${item.action}] ${item.path} (${item.reason})\n`);
          process.stdout.write(formatUnifiedDiff(item.path, oldText, newText) + "\n\n");
        }

        if (printed === 0) {
          process.stdout.write("No differences — all generated files are up to date.\n");
        }
        return 0;
      }

      case "adopt": {
        const target = positional[1];
        if (!target) {
          process.stderr.write("Usage: ctxsync adopt <generated-file>\n");
          return 1;
        }
        const root = resolveRepo(flags, true);
        const res = adoptGeneratedFile(root, target);
        process.stdout.write(`Adopted edits from ${res.adoptedFrom}:\n`);
        for (const src of res.updatedSources) {
          process.stdout.write(`  updated  ${src}\n`);
        }
        for (const warn of res.warnings) {
          process.stderr.write(`  warning  ${warn}\n`);
        }
        process.stdout.write(
          `Re-synced ${res.syncResult.written.length} target file(s).\n`,
        );
        return 0;
      }

      case "explain": {
        const target = positional[1];
        if (!target) {
          process.stderr.write("Usage: ctxsync explain <file-path>\n");
          return 1;
        }
        const root = resolveRepo(flags, true);
        const model = loadContextModel(root);
        const report = explainFile(model, target);
        process.stdout.write(`Rules for ${report.file}:\n`);
        for (const t of report.targets) {
          process.stdout.write(`\n[${t.target}]\n`);
          for (const r of t.activeNow) {
            const pat = r.matchedPatterns ? ` (${r.matchedPatterns.join(", ")})` : "";
            const deg = r.degraded ? ` [DEGRADED: ${r.degraded}]` : "";
            process.stdout.write(`  active       ${r.id} [${r.howApplied}]${pat}${deg}\n`);
          }
          for (const r of t.conditional) {
            const deg = r.degraded ? ` [DEGRADED: ${r.degraded}]` : "";
            const desc = r.description ? ` — ${r.description}` : "";
            process.stdout.write(`  conditional  ${r.id} [${r.howApplied}]${desc}${deg}\n`);
          }
          if (t.hasHandoff) {
            process.stdout.write(`  memory       handoff.md active\n`);
          }
          if (t.hasDecisionsPointer) {
            process.stdout.write(`  memory       decisions.md pointer available\n`);
          }
        }
        return 0;
      }

      case "lint": {
        const root = resolveRepo(flags, true);
        const model = loadContextModel(root);
        const issues = lintModel(model);
        let errors = 0;
        let warnings = 0;
        for (const issue of issues) {
          if (issue.severity === "error") errors++;
          else warnings++;
          const loc = issue.line ? `${issue.file}:${issue.line}` : issue.file;
          process.stdout.write(
            `${issue.severity.toUpperCase().padEnd(7)} ${issue.code}  ${loc}\n  ${issue.message}\n`,
          );
          if (issue.suggestion) {
            process.stdout.write(`  hint: ${issue.suggestion}\n`);
          }
        }
        process.stdout.write(`\nLint summary: ${errors} error(s), ${warnings} warning(s).\n`);
        return errors > 0 ? 1 : 0;
      }

      case "watch": {
        const root = resolveRepo(flags, true);
        const yes = flags.yes === true;
        process.stdout.write(`Watching ${path.join(root, ".ctxsync_context")} for changes (Ctrl+C to stop)...\n`);
        const handle = watchContext(root, {
          yes,
          onSync: (msg) => process.stdout.write(`${msg}\n`),
          onError: (err) => process.stderr.write(`watch error: ${err.message}\n`),
        });
        await new Promise<void>((resolve) => {
          const stop = () => {
            handle.close();
            resolve();
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        return 0;
      }

      case "hook": {
        const sub = positional[1];
        if (sub !== "install") {
          process.stderr.write("Usage: ctxsync hook install\n");
          return 1;
        }
        const root = resolveRepo(flags, false);
        const res = installGitPreCommitHook(root);
        process.stdout.write(`Git pre-commit hook ${res.status}: ${res.hookPath}\n`);
        return 0;
      }

      case "install":
      case "uninstall": {
        const target = positional[1]?.toLowerCase();
        if (!target || (target !== "all" && !isHarnessName(target))) {
          process.stderr.write(
            `Usage: ctxsync ${cmd} <${ALL_HARNESSES.join("|")}|all> [--global|--project] [--dry-run]\n`,
          );
          return 1;
        }
        const root = resolveRepo(flags, false);
        const scope: InstallScope | undefined =
          flags.project === true
            ? "project"
            : flags.global === true
              ? "global"
              : undefined;
        const opts = {
          harness: target as HarnessName | "all",
          scope,
          repoRoot: root,
          homeDir: typeof flags.home === "string" ? flags.home : undefined,
          dryRun: flags["dry-run"] === true,
        };
        if (cmd === "install") {
          const res = installHarness(opts);
          const prefix = res.dryRun ? "[dry-run] Would install" : "Installed";
          for (const action of res.actions) {
            process.stdout.write(
              `${prefix} Code Agents Context Sync for ${action.harness} (${action.scope}):\n`,
            );
            for (const p of action.installedPaths) {
              process.stdout.write(`  + ${p}\n`);
            }
            for (const note of action.notes) {
              process.stdout.write(`  note: ${note}\n`);
            }
          }
          return 0;
        } else {
          const res = uninstallHarness(opts);
          const prefix = res.dryRun ? "[dry-run] Would remove" : "Removed";
          if (res.removedPaths.length === 0) {
            process.stdout.write(`Nothing installed for ${target}.\n`);
          } else {
            process.stdout.write(`${prefix} ${res.removedPaths.length} item(s) for ${target}:\n`);
            for (const p of res.removedPaths) {
              process.stdout.write(`  - ${p}\n`);
            }
          }
          return 0;
        }
      }

      case "mcp": {
        startMcpStdioServer();
        // Keep process open until stdin closes
        await new Promise<void>((resolve) => {
          process.stdin.once("end", resolve);
        });
        return 0;
      }

      case "doctor": {
        const root = resolveRepo(flags, false);
        const report = runDoctor(root);
        process.stdout.write(formatDoctorReport(report, flags.mcp === true) + "\n");
        return 0;
      }

      case "export": {
        const isGlobal = flags.global === true;
        const root = resolveRepo(flags, false);
        const outFlag =
          typeof flags.out === "string"
            ? flags.out
            : typeof positional[1] === "string"
              ? positional[1]
              : undefined;
        const res = exportContextZip(root, {
          outputPath: outFlag,
          includeGenerated: flags["source-only"] !== true,
          global: isGlobal,
          homeDir: typeof flags.home === "string" ? flags.home : undefined,
          allowSecrets: flags["allow-secrets"] === true,
        });
        process.stdout.write(
          `Exported ${res.fileCount} file(s) (${res.zipBytes} bytes) -> ${res.outputPath}\n`,
        );
        for (const f of res.files) {
          process.stdout.write(`  [${f.category.padEnd(12)}] ${f.path} (${f.bytes} B)\n`);
        }
        process.stdout.write(`  [manifest    ] export-manifest.json\n`);
        return 0;
      }

      case "eject": {
        const root = resolveRepo(flags, true);
        const res = ejectRepo(root);
        process.stdout.write(
          `Ejected ctxsync: stripped markers from ${res.strippedFiles.length} file(s)${res.lockRemoved ? ", removed .ctxsync_context/.sync-lock.json" : ""}.\n`,
        );
        for (const f of res.strippedFiles) {
          process.stdout.write(`  cleaned  ${f}\n`);
        }
        process.stdout.write(
          `\nAll generated files remain as normal editable files. To disable the Antigravity plugin:\n  agy plugin disable code-agents-context-sync\n`,
        );
        return 0;
      }

      default:
        process.stderr.write(`Unknown command "${cmd}". Run \`ctxsync --help\` for usage.\n`);
        return 1;
    }
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
