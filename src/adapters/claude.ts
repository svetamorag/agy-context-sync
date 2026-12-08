import * as fs from "node:fs";
import * as path from "node:path";
import { compareStrings, normalizeGlob, slugifyRuleId, toPosixPath } from "../paths.js";
import type {
  Adapter,
  ContextModel,
  GeneratedFile,
  ImportedRule,
  Rule,
} from "../types.js";
import { parseFrontmatter, serializeFrontmatter } from "../yaml.js";
import {
  finalizeGeneratedFile,
  isAlwaysRuleInlinedInAgentsMd,
  parseGlobList,
  renderMarkdownWithMarker,
  renderSkillsToPrefix,
  ruleAppliesToTarget,
  stripMarker,
} from "./shared.js";

const KNOWN_CLAUDE_KEYS = new Set(["paths"]);

function walkMdFiles(rootDir: string, currentDir: string, acc: string[]): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => compareStrings(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkMdFiles(rootDir, full, acc);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      acc.push(toPosixPath(path.relative(rootDir, full)));
    }
  }
}

function renderClaudeRule(rule: Rule): GeneratedFile {
  if (rule.activation === "always") {
    return finalizeGeneratedFile(
      {
        path: `.claude/rules/${rule.id}.md`,
        content: renderMarkdownWithMarker({
          sources: [rule.sourcePath],
          body: rule.body,
        }),
        sourceIds: [rule.sourcePath],
      },
      "claude",
    );
  }

  if (rule.activation === "files") {
    const fm = serializeFrontmatter([
      {
        key: "paths",
        value: (rule.files ?? []).map(normalizeGlob),
        blockArray: true,
      },
    ]);
    return finalizeGeneratedFile(
      {
        path: `.claude/rules/${rule.id}.md`,
        content: renderMarkdownWithMarker({
          frontmatter: fm,
          sources: [rule.sourcePath],
          body: rule.body,
        }),
        sourceIds: [rule.sourcePath],
      },
      "claude",
    );
  }

  if (rule.activation === "auto") {
    return finalizeGeneratedFile(
      {
        path: `.claude/context/${rule.id}.md`,
        content: renderMarkdownWithMarker({
          sources: [rule.sourcePath],
          body: rule.body,
        }),
        sourceIds: [rule.sourcePath],
        degraded: `Claude Code has no model-decision trigger; emitted to .claude/context/${rule.id}.md with pointer in CLAUDE.md`,
      },
      "claude",
    );
  }

  // manual -> degraded to .claude/context/<id>.md without pointer
  return finalizeGeneratedFile(
    {
      path: `.claude/context/${rule.id}.md`,
      content: renderMarkdownWithMarker({
        sources: [rule.sourcePath],
        body: rule.body,
      }),
      sourceIds: [rule.sourcePath],
      degraded: `Claude Code has no manual rule trigger; emitted to .claude/context/${rule.id}.md without auto-load`,
    },
    "claude",
  );
}

function parseAutoPointersFromClaudeMd(repoRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  const claudeMdPath = path.join(repoRoot, "CLAUDE.md");
  if (!fs.existsSync(claudeMdPath)) return map;

  const text = fs.readFileSync(claudeMdPath, "utf8");
  const re = /^- If (.+?) — read `\.claude\/context\/([a-z0-9-]+)\.md`\.$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    map.set(m[2]!, m[1]!.trim());
  }
  return map;
}

function parseSingleClaudeFile(
  repoRoot: string,
  repoRelPath: string,
  autoPointers?: Map<string, string>,
): ImportedRule[] {
  const abs = path.join(repoRoot, repoRelPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
  const raw = fs.readFileSync(abs, "utf8");

  if (repoRelPath === "CLAUDE.md" || repoRelPath === ".claude/CLAUDE.md") {
    const { content, sources } = stripMarker(raw);
    // Filter out pure @-import directives and generated pointer sections
    const meaningfulLines = content
      .split("\n")
      .filter((line) => {
        const t = line.trim();
        if (t === "@AGENTS.md" || t === "@.ctxsync_context/memory/handoff.md") return false;
        if (/^- If .+ — read `\.claude\/context\/[a-z0-9-]+\.md`\.$/.test(t)) return false;
        if (t === "## Contextual Rules (load on demand)" || t === "## Project Memory") return false;
        if (t.includes("`.ctxsync_context/memory/decisions.md`")) return false;
        return true;
      });
    const body = meaningfulLines.join("\n").trim();
    if (!body) return [];
    return [
      {
        id: "claude-instructions",
        activation: "always",
        body,
        fromAdapter: "claude",
        originPath: repoRelPath,
        isRootInstructions: true,
        markerSources: sources,
      },
    ];
  }

  if (repoRelPath.startsWith(".claude/context/") && repoRelPath.endsWith(".md")) {
    const id = slugifyRuleId(path.posix.basename(repoRelPath, ".md"));
    const { content, sources } = stripMarker(raw);
    const pointers = autoPointers ?? parseAutoPointersFromClaudeMd(repoRoot);
    const desc = pointers.get(id);
    return [
      {
        id,
        activation: desc ? "auto" : "manual",
        description: desc ?? `Manual rule imported from ${repoRelPath}`,
        body: content.trim(),
        fromAdapter: "claude",
        originPath: repoRelPath,
        markerSources: sources,
      },
    ];
  }

  // .claude/rules/**/*.md
  let parsed;
  try {
    parsed = parseFrontmatter(raw, repoRelPath);
  } catch {
    return [];
  }
  const paths = parseGlobList(parsed.data.paths);
  const { content: stripped, sources } = stripMarker(parsed.body);
  const relUnder = repoRelPath.startsWith(".claude/rules/")
    ? repoRelPath.slice(".claude/rules/".length)
    : path.posix.basename(repoRelPath);
  const id = slugifyRuleId(relUnder.replace(/\//g, "-"));

  const extraFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    if (!KNOWN_CLAUDE_KEYS.has(k)) {
      extraFields[k] = v;
    }
  }

  return [
    {
      id,
      activation: paths.length > 0 ? "files" : "always",
      files: paths.length > 0 ? paths : undefined,
      body: stripped.trim(),
      fromAdapter: "claude",
      originPath: repoRelPath,
      extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
      markerSources: sources,
    },
  ];
}

export const claudeAdapter: Adapter = {
  id: "claude",

  render(model: ContextModel): GeneratedFile[] {
    const out: GeneratedFile[] = [];

    const rules = model.rules
      .filter((r) => ruleAppliesToTarget(r, "claude"))
      .sort((a, b) => compareStrings(a.id, b.id));

    const autoRules: Rule[] = [];
    for (const rule of rules) {
      if (isAlwaysRuleInlinedInAgentsMd(rule, model)) {
        // Included via @AGENTS.md import in CLAUDE.md
        continue;
      }
      if (rule.activation === "auto") {
        autoRules.push(rule);
      }
      out.push(renderClaudeRule(rule));
    }

    // Build root CLAUDE.md
    const claudeSections: string[] = [];
    const claudeSources: string[] = [];

    const hasAgentsMdOutput =
      model.config.targets.includes("agents-md") &&
      Boolean(
        (model.agentsMd && model.agentsMd.content.trim()) ||
          (model.config.inlineAlwaysRules &&
            model.rules.some((r) => isAlwaysRuleInlinedInAgentsMd(r, model))) ||
          model.overrides["agents-md"],
      );

    if (hasAgentsMdOutput) {
      claudeSections.push("@AGENTS.md");
      if (model.agentsMd) claudeSources.push(model.agentsMd.sourcePath);
    } else if (model.agentsMd && model.agentsMd.content.trim()) {
      claudeSections.push(model.agentsMd.content.trim());
      claudeSources.push(model.agentsMd.sourcePath);
    }

    if (model.memory.handoff) {
      claudeSections.push("@.ctxsync_context/memory/handoff.md");
      claudeSources.push(model.memory.handoff.sourcePath);
    }

    if (model.memory.decisions) {
      claudeSections.push(
        "## Project Memory\n\nBefore architectural decisions or choosing libraries, read `.ctxsync_context/memory/decisions.md` or call `memory_search`.",
      );
      claudeSources.push(model.memory.decisions.sourcePath);
    }

    if (autoRules.length > 0) {
      // Pointers use backticks (NOT @import) so Claude Code only mentions rather than auto-loading
      const pointerLines = autoRules.map((r) => {
        claudeSources.push(r.sourcePath);
        const desc = r.description ?? r.id;
        return `- If ${desc} — read \`.claude/context/${r.id}.md\`.`;
      });
      claudeSections.push(`## Contextual Rules (load on demand)\n\n${pointerLines.join("\n")}`);
    }

    const override = model.overrides["claude"];
    if (override && override.content.trim()) {
      claudeSections.push(override.content.trim());
      claudeSources.push(override.sourcePath);
    }

    if (claudeSections.length > 0) {
      out.push(
        finalizeGeneratedFile(
          {
            path: "CLAUDE.md",
            content: renderMarkdownWithMarker({
              sources: claudeSources,
              body: claudeSections.join("\n\n"),
            }),
            sourceIds: claudeSources,
          },
          this.id,
        ),
      );
    }

    // skills/<name>/** -> .claude/skills/<name>/**
    out.push(...renderSkillsToPrefix(model.skills, ".claude/skills", this.id));

    return out;
  },

  parseFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
    return parseSingleClaudeFile(repoRoot, repoRelPath);
  },

  parse(repoRoot: string): ImportedRule[] {
    const out: ImportedRule[] = [];
    const pointers = parseAutoPointersFromClaudeMd(repoRoot);

    for (const rootCandidate of ["CLAUDE.md", ".claude/CLAUDE.md"]) {
      const abs = path.join(repoRoot, rootCandidate);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        out.push(...parseSingleClaudeFile(repoRoot, rootCandidate, pointers));
      }
    }

    const rulesDir = path.join(repoRoot, ".claude", "rules");
    if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
      const paths: string[] = [];
      walkMdFiles(repoRoot, rulesDir, paths);
      for (const rel of paths) {
        out.push(...parseSingleClaudeFile(repoRoot, rel, pointers));
      }
    }

    const contextDir = path.join(repoRoot, ".claude", "context");
    if (fs.existsSync(contextDir) && fs.statSync(contextDir).isDirectory()) {
      const paths: string[] = [];
      walkMdFiles(repoRoot, contextDir, paths);
      for (const rel of paths) {
        out.push(...parseSingleClaudeFile(repoRoot, rel, pointers));
      }
    }

    return out;
  },

  owns(filePath: string): boolean {
    return (
      filePath === "CLAUDE.md" ||
      (filePath.startsWith(".claude/rules/") && filePath.endsWith(".md")) ||
      (filePath.startsWith(".claude/context/") && filePath.endsWith(".md")) ||
      filePath.startsWith(".claude/skills/")
    );
  },
};
