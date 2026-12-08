import { getAdapter } from "./adapters/index.js";
import { findUnresolvedMergeConflicts } from "./conflicts.js";
import { globsOverlap } from "./glob.js";
import { renderAllAdapters } from "./plan.js";
import { detectDangerousCommands, detectSecrets } from "./secrets.js";
import type { ContextModel, GeneratedFile, LintIssue, Rule } from "./types.js";

/**
 * Rough token estimation (~4 chars per token, slightly conservative for Cyrillic/Unicode).
 */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  // UTF-8 byte length / 3.5 approximates both Latin (~4 chars/tok) and Cyrillic (~2-3 chars/tok)
  return Math.ceil(Buffer.byteLength(trimmed, "utf8") / 3.5);
}

/**
 * Calculate total always-on token footprint (AGENTS.md + always rules + always-on overrides).
 */
export function calculateAlwaysOnTokens(model: ContextModel): number {
  let total = 0;
  if (model.agentsMd) {
    total += estimateTokens(model.agentsMd.content);
  }
  for (const rule of model.rules) {
    if (rule.activation === "always") {
      total += estimateTokens(rule.body);
    }
  }
  for (const ov of Object.values(model.overrides)) {
    total += estimateTokens(ov.content);
  }
  return total;
}

const CONTRADICTION_PAIRS: Array<[RegExp, RegExp, string]> = [
  [/\buse\s+tabs\b|\btabs\b/i, /\buse\s+spaces\b|\bspaces\s+for\s+indent/i, "tabs vs spaces"],
  [/\bsemicolons?\s+(?:required|always)\b|\balways\s+use\s+semicolons?\b/i, /\bno\s+semicolons?\b|\bnever\s+use\s+semicolons?\b|\bwithout\s+semicolons?\b/i, "semicolons"],
  [/\bvitest\b/i, /\bjest\b/i, "test runner (vitest vs jest)"],
  [/\bsingle\s+quotes?\b/i, /\bdouble\s+quotes?\b/i, "quote style"],
  [/\bfloat\b|\bdouble\b/i, /\bnever\s+`?float`?\b|\bfloat\s+запрещ/i, "Float prohibition"],
];

function findContradictionHint(bodyA: string, bodyB: string): string | null {
  for (const [reA, reB, label] of CONTRADICTION_PAIRS) {
    if ((reA.test(bodyA) && reB.test(bodyB)) || (reB.test(bodyA) && reA.test(bodyB))) {
      return label;
    }
  }
  return null;
}

function rulesShareScope(a: Rule, b: Rule): boolean {
  if (a.activation === "always" && b.activation === "always") return true;
  if (a.activation === "files" && b.activation === "files" && a.files && b.files) {
    for (const ga of a.files) {
      for (const gb of b.files) {
        if (globsOverlap(ga, gb)) return true;
      }
    }
  }
  return false;
}

function checkTextSecurity(
  file: string,
  text: string,
  issues: LintIssue[],
  checkDangerousCmds: boolean,
): void {
  for (const secret of detectSecrets(text)) {
    issues.push({
      severity: "error",
      code: "SECRET_DETECTED",
      file,
      line: secret.line,
      message: `Potential ${secret.kind} detected (${secret.masked}). Never commit secrets in rules or project memory.`,
      suggestion: "Remove the secret and reference an environment variable instead.",
    });
  }

  if (checkDangerousCmds) {
    for (const cmd of detectDangerousCommands(text)) {
      issues.push({
        severity: "warning",
        code: "DANGEROUS_COMMAND",
        file,
        line: cmd.line,
        message: `Rule contains potentially risky command "${cmd.command}": ${cmd.snippet}`,
        suggestion: "Review carefully in PR (use CODEOWNERS on .ctxsync_context/) to prevent prompt-injected commands.",
      });
    }
  }
}

/**
 * Run all linter checks on a ContextModel and its rendered output (F9).
 */
export function lintModel(model: ContextModel, preRendered?: GeneratedFile[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const rendered = preRendered ?? renderAllAdapters(model);

  // 1. Per-adapter file size limits (e.g. Antigravity 24,000 byte limit)
  for (const file of rendered) {
    const adapter = file.adapterId ? getAdapter(file.adapterId) : undefined;
    const maxBytes = adapter?.limits?.maxFileBytes;
    if (maxBytes !== undefined) {
      const byteLen =
        typeof file.content === "string"
          ? Buffer.byteLength(file.content, "utf8")
          : file.content.byteLength;
      if (byteLen > maxBytes) {
        issues.push({
          severity: "error",
          code: "FILE_SIZE_LIMIT",
          file: file.path,
          message: `Generated file for "${file.adapterId}" is ${byteLen} bytes, exceeding the ${maxBytes}-byte limit.`,
          suggestion: `Split ${file.sourceIds.join(", ")} into smaller focused rules.`,
        });
      }
    }
  }

  // 2. Always-on token budget check (maxAlwaysTokens default 8,000 inside Antigravity's 20,000 budget)
  const alwaysTokens = calculateAlwaysOnTokens(model);
  if (alwaysTokens > model.config.lint.maxAlwaysTokens) {
    issues.push({
      severity: "warning",
      code: "ALWAYS_ON_BUDGET",
      file: ".ctxsync_context/context.json",
      message: `Always-on rules total ~${alwaysTokens} tokens, exceeding maxAlwaysTokens (${model.config.lint.maxAlwaysTokens}).`,
      suggestion:
        "Move specialized always-on rules to activation: auto (model_decision) or files to protect Antigravity's 20,000-token global+always-on budget.",
    });
  }

  // 3. Rule-level checks: empty descriptions, empty bodies, secrets, dangerous commands
  for (const rule of model.rules) {
    if (!rule.body.trim()) {
      issues.push({
        severity: "warning",
        code: "EMPTY_RULE_BODY",
        file: rule.sourcePath,
        message: `Rule "${rule.id}" has an empty body.`,
      });
    }

    if (
      (rule.activation === "auto" || rule.activation === "manual") &&
      (!rule.description || rule.description.trim().length < 5)
    ) {
      issues.push({
        severity: "error",
        code: "WEAK_DESCRIPTION",
        file: rule.sourcePath,
        line: rule.lineMap?.description ?? 1,
        message: `Rule "${rule.id}" (${rule.activation}) needs a clear description (>= 5 chars) so models/users know when to activate it.`,
      });
    } else if (rule.activation === "files" && !rule.description) {
      issues.push({
        severity: "warning",
        code: "MISSING_DESCRIPTION",
        file: rule.sourcePath,
        line: 1,
        message: `Rule "${rule.id}" has no description (recommended for explain output and Cursor/Antigravity metadata).`,
      });
    }

    checkTextSecurity(rule.sourcePath, rule.body, issues, true);
  }

  // 4. Overlapping / conflicting rules
  for (let i = 0; i < model.rules.length; i++) {
    for (let j = i + 1; j < model.rules.length; j++) {
      const a = model.rules[i]!;
      const b = model.rules[j]!;
      if (!rulesShareScope(a, b)) continue;

      const contradiction = findContradictionHint(a.body, b.body);
      if (contradiction) {
        issues.push({
          severity: "warning",
          code: "CONFLICTING_RULES",
          file: a.sourcePath,
          message: `Rules "${a.id}" and "${b.id}" overlap in scope and appear to conflict on ${contradiction}.`,
          suggestion: `Consolidate or disambiguate "${a.sourcePath}" and "${b.sourcePath}".`,
        });
      } else if (
        a.activation === "files" &&
        b.activation === "files" &&
        a.files &&
        b.files &&
        a.files.some((ga) => b.files!.includes(ga))
      ) {
        issues.push({
          severity: "warning",
          code: "OVERLAPPING_GLOBS",
          file: a.sourcePath,
          message: `Rules "${a.id}" and "${b.id}" share identical glob pattern(s). Verify they do not contradict each other.`,
        });
      }
    }
  }

  // 5. Security checks on AGENTS.md, overrides, skills, and memory
  if (model.agentsMd) {
    checkTextSecurity(model.agentsMd.sourcePath, model.agentsMd.content, issues, true);
  }
  for (const ov of Object.values(model.overrides)) {
    checkTextSecurity(ov.sourcePath, ov.content, issues, true);
  }
  for (const skill of model.skills) {
    for (const file of skill.files) {
      if (file.isText) {
        checkTextSecurity(file.sourcePath, file.content.toString("utf8"), issues, false);
      }
    }
  }

  // 6. Memory format & security validation
  if (model.memory.decisions) {
    checkTextSecurity(
      model.memory.decisions.sourcePath,
      model.memory.decisions.content,
      issues,
      false,
    );
    const entries = model.memory.decisions.content.split(/(?=^##\s+D-\d+)/m);
    for (const entry of entries) {
      const trimmed = entry.trim();
      if (!trimmed.startsWith("## D-")) continue;
      const nonEmptyLines = trimmed.split("\n").filter((l) => l.trim().length > 0);
      if (nonEmptyLines.length > 6) {
        const heading = nonEmptyLines[0]!;
        issues.push({
          severity: "warning",
          code: "MEMORY_DECISION_TOO_LONG",
          file: model.memory.decisions.sourcePath,
          message: `Decision entry "${heading}" has ${nonEmptyLines.length} lines (limit: 6 lines).`,
          suggestion: "Keep each decision entry concise (<= 6 lines).",
        });
      }
    }
  }

  if (model.memory.handoff) {
    checkTextSecurity(
      model.memory.handoff.sourcePath,
      model.memory.handoff.content,
      issues,
      false,
    );
    const lineCount = model.memory.handoff.content.trimEnd().split("\n").length;
    if (lineCount > 40) {
      issues.push({
        severity: "warning",
        code: "MEMORY_HANDOFF_TOO_LONG",
        file: model.memory.handoff.sourcePath,
        message: `handoff.md has ${lineCount} lines (limit: 40 lines).`,
        suggestion: "Rewrite handoff.md concisely via memory_handoff (<= 40 lines).",
      });
    }
  }

  // 7. Unresolved import merge conflicts in .ctxsync_context/
  for (const conflict of findUnresolvedMergeConflicts(model)) {
    const origins = conflict.variants.map((v) => v.origin).join(" vs ");
    issues.push({
      severity: "error",
      code: "MERGE_CONFLICT",
      file: conflict.file,
      line: conflict.line,
      message: origins
        ? `Unresolved merge conflict between ${origins}.`
        : "Unresolved `<!-- ctxsync: merge conflict -->` marker.",
      suggestion:
        "Merge shared rules, move tool-specific text to .ctxsync_context/overrides/<tool>.md, and remove the conflict markers before syncing.",
    });
  }

  return issues;
}
