import * as fs from "node:fs";
import * as path from "node:path";
import { compareStrings, normalizeGlob, slugifyRuleId } from "../paths.js";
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
  parseGlobList,
  renderMarkdownWithMarker,
  ruleAppliesToTarget,
  stripMarker,
} from "./shared.js";

const KNOWN_COPILOT_KEYS = new Set(["applyTo"]);
const RULE_BLOCK_START = /^<!--\s*ctxsync:rule\s+id=([a-z0-9-]+)(?:\s+description="([^"]*)")?\s*-->$/;
const RULE_BLOCK_END = /^<!--\s*\/ctxsync:rule\s*-->$/;
const SECTION_START = /^<!--\s*ctxsync:section\s+([a-z-]+)\s*-->$/;
const SECTION_END = /^<!--\s*\/ctxsync:section\s*-->$/;

function parseAutoPointersFromCopilot(repoRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  const filePath = path.join(repoRoot, ".github", "copilot-instructions.md");
  if (!fs.existsSync(filePath)) return map;
  const text = fs.readFileSync(filePath, "utf8");
  const re = /^- If (.+?) — read `\.github\/context\/([a-z0-9-]+)\.md`\.$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    map.set(m[2]!, m[1]!.trim());
  }
  return map;
}

function parseCopilotInstructionsFile(
  raw: string,
  originPath: string,
): ImportedRule[] {
  const { content, sources } = stripMarker(raw);
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const out: ImportedRule[] = [];
  const baseLines: string[] = [];

  let currentRuleId: string | null = null;
  let currentRuleDesc: string | undefined;
  let currentRuleLines: string[] = [];
  let inGeneratedSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (SECTION_START.test(trimmed)) {
      inGeneratedSection = true;
      continue;
    }
    if (SECTION_END.test(trimmed)) {
      inGeneratedSection = false;
      continue;
    }
    if (inGeneratedSection) continue;

    const startMatch: RegExpExecArray | null = !currentRuleId
      ? RULE_BLOCK_START.exec(trimmed)
      : null;
    if (startMatch) {
      currentRuleId = startMatch[1]!;
      currentRuleDesc = startMatch[2] || undefined;
      currentRuleLines = [];
      continue;
    }
    if (currentRuleId && RULE_BLOCK_END.test(trimmed)) {
      const body = currentRuleLines.join("\n").trim();
      if (body) {
        out.push({
          id: currentRuleId,
          activation: "always",
          description: currentRuleDesc,
          body,
          fromAdapter: "copilot",
          originPath,
          markerSources: [`.ctxsync_context/rules/${currentRuleId}.md`],
        });
      }
      currentRuleId = null;
      currentRuleDesc = undefined;
      currentRuleLines = [];
      continue;
    }

    if (currentRuleId) {
      currentRuleLines.push(line);
    } else {
      baseLines.push(line);
    }
  }

  const baseBody = baseLines.join("\n").trim();
  if (baseBody) {
    out.unshift({
      id: "copilot-instructions",
      activation: "always",
      body: baseBody,
      fromAdapter: "copilot",
      originPath,
      isRootInstructions: true,
      markerSources: sources,
    });
  }

  return out;
}

function parseSingleCopilotFile(
  repoRoot: string,
  repoRelPath: string,
  autoPointers?: Map<string, string>,
): ImportedRule[] {
  const abs = path.join(repoRoot, repoRelPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
  const raw = fs.readFileSync(abs, "utf8");

  if (repoRelPath === ".github/copilot-instructions.md") {
    return parseCopilotInstructionsFile(raw, repoRelPath);
  }

  if (repoRelPath.startsWith(".github/context/") && repoRelPath.endsWith(".md")) {
    const id = slugifyRuleId(path.posix.basename(repoRelPath, ".md"));
    const { content, sources } = stripMarker(raw);
    const pointers = autoPointers ?? parseAutoPointersFromCopilot(repoRoot);
    const desc = pointers.get(id);
    return [
      {
        id,
        activation: desc ? "auto" : "manual",
        description: desc ?? `Manual rule imported from ${repoRelPath}`,
        body: content.trim(),
        fromAdapter: "copilot",
        originPath: repoRelPath,
        markerSources: sources,
      },
    ];
  }

  if (
    repoRelPath.startsWith(".github/instructions/") &&
    repoRelPath.endsWith(".instructions.md")
  ) {
    let parsed;
    try {
      parsed = parseFrontmatter(raw, repoRelPath);
    } catch {
      return [];
    }
    const applyTo = parseGlobList(parsed.data.applyTo);
    const { content: stripped, sources } = stripMarker(parsed.body);
    const id = slugifyRuleId(
      path.posix.basename(repoRelPath, ".instructions.md"),
    );

    const extraFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed.data)) {
      if (!KNOWN_COPILOT_KEYS.has(k)) {
        extraFields[k] = v;
      }
    }

    return [
      {
        id,
        activation: applyTo.length > 0 ? "files" : "always",
        files: applyTo.length > 0 ? applyTo : undefined,
        body: stripped.trim(),
        fromAdapter: "copilot",
        originPath: repoRelPath,
        extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
        markerSources: sources,
      },
    ];
  }

  return [];
}

export const copilotAdapter: Adapter = {
  id: "copilot",

  render(model: ContextModel): GeneratedFile[] {
    const out: GeneratedFile[] = [];

    const rules = model.rules
      .filter((r) => ruleAppliesToTarget(r, "copilot"))
      .sort((a, b) => compareStrings(a.id, b.id));

    const alwaysRules: Rule[] = [];
    const autoRules: Rule[] = [];

    for (const rule of rules) {
      if (rule.activation === "always") {
        alwaysRules.push(rule);
      } else if (rule.activation === "files") {
        const fm = serializeFrontmatter([
          {
            key: "applyTo",
            value: (rule.files ?? []).map(normalizeGlob).join(","),
            quote: true,
          },
        ]);
        out.push(
          finalizeGeneratedFile(
            {
              path: `.github/instructions/${rule.id}.instructions.md`,
              content: renderMarkdownWithMarker({
                frontmatter: fm,
                sources: [rule.sourcePath],
                body: rule.body,
              }),
              sourceIds: [rule.sourcePath],
            },
            this.id,
          ),
        );
      } else if (rule.activation === "auto") {
        autoRules.push(rule);
        out.push(
          finalizeGeneratedFile(
            {
              path: `.github/context/${rule.id}.md`,
              content: renderMarkdownWithMarker({
                sources: [rule.sourcePath],
                body: rule.body,
              }),
              sourceIds: [rule.sourcePath],
              degraded: `GitHub Copilot has no model-decision trigger; emitted to .github/context/${rule.id}.md with pointer in .github/copilot-instructions.md`,
            },
            this.id,
          ),
        );
      } else {
        // manual -> degraded to .github/context/<id>.md without pointer
        out.push(
          finalizeGeneratedFile(
            {
              path: `.github/context/${rule.id}.md`,
              content: renderMarkdownWithMarker({
                sources: [rule.sourcePath],
                body: rule.body,
              }),
              sourceIds: [rule.sourcePath],
              degraded: `GitHub Copilot has no manual rule trigger; emitted to .github/context/${rule.id}.md without auto-load`,
            },
            this.id,
          ),
        );
      }
    }

    // Build .github/copilot-instructions.md
    const sections: string[] = [];
    const sources: string[] = [];

    if (model.agentsMd && model.agentsMd.content.trim()) {
      sections.push(model.agentsMd.content.trim());
      sources.push(model.agentsMd.sourcePath);
    }

    for (const rule of alwaysRules) {
      const descAttr = rule.description
        ? ` description=${JSON.stringify(rule.description)}`
        : "";
      sections.push(
        `<!-- ctxsync:rule id=${rule.id}${descAttr} -->\n${rule.body.trim()}\n<!-- /ctxsync:rule -->`,
      );
      sources.push(rule.sourcePath);
    }

    if (model.memory.handoff) {
      sections.push(
        `<!-- ctxsync:section handoff -->\n## Current Handoff\n\n${model.memory.handoff.content.trim()}\n<!-- /ctxsync:section -->`,
      );
      sources.push(model.memory.handoff.sourcePath);
    }

    if (model.memory.decisions) {
      sections.push(
        `<!-- ctxsync:section decisions -->\n## Project Memory\n\nBefore architectural decisions or selecting libraries, read \`.ctxsync_context/memory/decisions.md\` or call \`memory_search\`.\n<!-- /ctxsync:section -->`,
      );
      sources.push(model.memory.decisions.sourcePath);
    }

    if (autoRules.length > 0) {
      const pointerLines = autoRules.map((r) => {
        sources.push(r.sourcePath);
        const desc = r.description ?? r.id;
        return `- If ${desc} — read \`.github/context/${r.id}.md\`.`;
      });
      sections.push(
        `<!-- ctxsync:section auto-pointers -->\n## Contextual Rules (load on demand)\n\n${pointerLines.join("\n")}\n<!-- /ctxsync:section -->`,
      );
    }

    const override = model.overrides["copilot"];
    if (override && override.content.trim()) {
      sections.push(
        `<!-- ctxsync:section override -->\n${override.content.trim()}\n<!-- /ctxsync:section -->`,
      );
      sources.push(override.sourcePath);
    }

    if (sections.length > 0) {
      out.push(
        finalizeGeneratedFile(
          {
            path: ".github/copilot-instructions.md",
            content: renderMarkdownWithMarker({
              sources,
              body: sections.join("\n\n"),
            }),
            sourceIds: sources,
          },
          this.id,
        ),
      );
    }

    return out;
  },

  parseFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
    return parseSingleCopilotFile(repoRoot, repoRelPath);
  },

  parse(repoRoot: string): ImportedRule[] {
    const out: ImportedRule[] = [];
    const pointers = parseAutoPointersFromCopilot(repoRoot);

    const mainPath = ".github/copilot-instructions.md";
    if (fs.existsSync(path.join(repoRoot, mainPath))) {
      out.push(...parseSingleCopilotFile(repoRoot, mainPath, pointers));
    }

    const instDir = path.join(repoRoot, ".github", "instructions");
    if (fs.existsSync(instDir) && fs.statSync(instDir).isDirectory()) {
      const entries = fs
        .readdirSync(instDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".instructions.md"))
        .sort((a, b) => compareStrings(a.name, b.name));
      for (const entry of entries) {
        out.push(
          ...parseSingleCopilotFile(
            repoRoot,
            `.github/instructions/${entry.name}`,
            pointers,
          ),
        );
      }
    }

    const ctxDir = path.join(repoRoot, ".github", "context");
    if (fs.existsSync(ctxDir) && fs.statSync(ctxDir).isDirectory()) {
      const entries = fs
        .readdirSync(ctxDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".md"))
        .sort((a, b) => compareStrings(a.name, b.name));
      for (const entry of entries) {
        out.push(
          ...parseSingleCopilotFile(repoRoot, `.github/context/${entry.name}`, pointers),
        );
      }
    }

    return out;
  },

  owns(filePath: string): boolean {
    return (
      filePath === ".github/copilot-instructions.md" ||
      (filePath.startsWith(".github/instructions/") &&
        filePath.endsWith(".instructions.md")) ||
      (filePath.startsWith(".github/context/") && filePath.endsWith(".md"))
    );
  },
};
