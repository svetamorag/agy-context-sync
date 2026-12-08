import { ruleAppliesToTarget } from "./adapters/shared.js";
import { matchGlobs } from "./glob.js";
import { normalizeGlob, toPosixPath } from "./paths.js";
import type { ActivationMode, ContextModel, Rule, TargetId } from "./types.js";

export interface ExplainedRuleEntry {
  id: string;
  sourcePath: string;
  activation: ActivationMode;
  howApplied: "always" | "matched-glob" | "model-decision" | "manual-mention" | "degraded-pointer" | "degraded-manual";
  matchedPatterns?: string[];
  description?: string;
  degraded?: string;
}

export interface TargetExplainReport {
  target: TargetId;
  activeNow: ExplainedRuleEntry[];
  conditional: ExplainedRuleEntry[];
  hasHandoff: boolean;
  hasDecisionsPointer: boolean;
}

export interface ExplainReport {
  file: string;
  targets: TargetExplainReport[];
}

function describeRuleForTarget(
  rule: Rule,
  target: TargetId,
  filePath: string,
): { active: boolean; entry?: ExplainedRuleEntry } {
  if (!ruleAppliesToTarget(rule, target)) {
    return { active: false };
  }

  if (rule.activation === "always") {
    return {
      active: true,
      entry: {
        id: rule.id,
        sourcePath: rule.sourcePath,
        activation: "always",
        howApplied: "always",
        description: rule.description,
      },
    };
  }

  if (rule.activation === "files") {
    const patterns = rule.files ?? [];
    if (!matchGlobs(filePath, patterns)) {
      return { active: false };
    }
    const matchedPatterns = patterns.filter((p) => !p.startsWith("!") && matchGlobs(filePath, [p]));
    const degraded =
      target === "codex"
        ? `Codex lacks native glob scoping; exposed as pointer to .codex/context/${rule.id}.md`
        : target === "grok"
          ? `Grok lacks native glob scoping; exposed as pointer to .grok/context/${rule.id}.md`
          : undefined;
    return {
      active: true,
      entry: {
        id: rule.id,
        sourcePath: rule.sourcePath,
        activation: "files",
        howApplied: degraded ? "degraded-pointer" : "matched-glob",
        matchedPatterns,
        description: rule.description,
        degraded,
      },
    };
  }

  if (rule.activation === "auto") {
    const isDegraded =
      target === "claude" || target === "copilot" || target === "codex" || target === "grok";
    const degraded =
      target === "claude"
        ? `Degraded: pointer in CLAUDE.md -> .claude/context/${rule.id}.md`
        : target === "copilot"
          ? `Degraded: pointer in .github/copilot-instructions.md -> .github/context/${rule.id}.md`
          : target === "codex"
            ? `Degraded: pointer in AGENTS.override.md -> .codex/context/${rule.id}.md`
            : target === "grok"
              ? `Degraded: pointer in .grok/rules/ctx-grok.md -> .grok/context/${rule.id}.md`
              : undefined;
    return {
      active: false,
      entry: {
        id: rule.id,
        sourcePath: rule.sourcePath,
        activation: "auto",
        howApplied: isDegraded ? "degraded-pointer" : "model-decision",
        description: rule.description,
        degraded,
      },
    };
  }

  // manual
  const isDegraded =
    target === "claude" || target === "copilot" || target === "codex" || target === "grok";
  const degraded =
    target === "claude"
      ? `Degraded: stored in .claude/context/${rule.id}.md without auto-trigger`
      : target === "copilot"
        ? `Degraded: stored in .github/context/${rule.id}.md without auto-trigger`
        : target === "codex"
          ? `Degraded: not auto-loaded in Codex`
          : target === "grok"
            ? `Degraded: not auto-loaded in Grok`
            : undefined;
  return {
    active: false,
    entry: {
      id: rule.id,
      sourcePath: rule.sourcePath,
      activation: "manual",
      howApplied: isDegraded ? "degraded-manual" : "manual-mention",
      description: rule.description,
      degraded,
    },
  };
}

/**
 * Explain which rules apply to a given repository file path across all configured targets (F11).
 */
export function explainFile(model: ContextModel, targetFilePath: string): ExplainReport {
  const normFile = normalizeGlob(toPosixPath(targetFilePath));
  const targets: TargetExplainReport[] = [];

  for (const target of model.config.targets) {
    const activeNow: ExplainedRuleEntry[] = [];
    const conditional: ExplainedRuleEntry[] = [];

    if (model.agentsMd && model.agentsMd.content.trim()) {
      activeNow.push({
        id: "AGENTS.md",
        sourcePath: model.agentsMd.sourcePath,
        activation: "always",
        howApplied: "always",
        description: "Repository base instructions",
      });
    }

    const override = model.overrides[target];
    if (override && override.content.trim()) {
      activeNow.push({
        id: `override:${target}`,
        sourcePath: override.sourcePath,
        activation: "always",
        howApplied: "always",
        description: `${target}-specific override`,
      });
    }

    for (const rule of model.rules) {
      const { active, entry } = describeRuleForTarget(rule, target, normFile);
      if (!entry) continue;
      if (active) {
        activeNow.push(entry);
      } else {
        conditional.push(entry);
      }
    }

    targets.push({
      target,
      activeNow,
      conditional,
      hasHandoff: Boolean(model.memory.handoff),
      hasDecisionsPointer: Boolean(model.memory.decisions),
    });
  }

  return { file: normFile, targets };
}
