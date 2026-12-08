import * as fs from "node:fs";
import * as path from "node:path";
import { compareStrings } from "../paths.js";
import type { Adapter, ContextModel, GeneratedFile, ImportedRule } from "../types.js";
import {
  finalizeGeneratedFile,
  renderMarkdownWithMarker,
  renderSkillsToPrefix,
  ruleAppliesToTarget,
  stripMarker,
} from "./shared.js";

/**
 * xAI Grok Build (`grok` CLI) adapter.
 * Grok Build natively reads root `AGENTS.md` (root down to CWD), flat plain-Markdown
 * rules in `.grok/rules/*.md`, and skills in `.grok/skills/<name>/`.
 */
export const grokAdapter: Adapter = {
  id: "grok",

  render(model: ContextModel): GeneratedFile[] {
    const out: GeneratedFile[] = [];
    const hasAgentsMdTarget = model.config.targets.includes("agents-md");

    const rules = model.rules
      .filter((r) => ruleAppliesToTarget(r, "grok"))
      .sort((a, b) => compareStrings(a.id, b.id));

    const sections: string[] = [];
    const sources: string[] = [];

    if (!hasAgentsMdTarget && model.agentsMd && model.agentsMd.content.trim()) {
      sections.push(model.agentsMd.content.trim());
      sources.push(model.agentsMd.sourcePath);
    }

    for (const rule of rules) {
      if (rule.activation === "always") {
        // Avoid duplicating rules already inlined in root AGENTS.md
        if (
          hasAgentsMdTarget &&
          model.config.inlineAlwaysRules &&
          (!rule.targets || rule.targets.includes("agents-md"))
        ) {
          continue;
        }
        sections.push(rule.body.trim());
        sources.push(rule.sourcePath);
      } else if (rule.activation === "files" || rule.activation === "auto") {
        const scope =
          rule.activation === "files"
            ? `Files: ${(rule.files ?? []).join(", ")}`
            : `When: ${rule.description ?? rule.id}`;
        out.push(
          finalizeGeneratedFile(
            {
              path: `.grok/context/${rule.id}.md`,
              content: renderMarkdownWithMarker({
                sources: [rule.sourcePath],
                body: rule.body,
              }),
              sourceIds: [rule.sourcePath],
              degraded: `Grok Build strips frontmatter in .grok/rules/*.md; emitted to .grok/context/${rule.id}.md with pointer`,
            },
            this.id,
          ),
        );
        sections.push(`- ${scope} — read \`.grok/context/${rule.id}.md\`.`);
        sources.push(rule.sourcePath);
      }
    }

    if (model.memory.handoff) {
      sections.push(`## Current Handoff\n\n${model.memory.handoff.content.trim()}`);
      sources.push(model.memory.handoff.sourcePath);
    }

    if (model.memory.decisions) {
      sections.push(
        "Before architectural decisions or selecting libraries, read `.ctxsync_context/memory/decisions.md` or call `memory_search`.",
      );
      sources.push(model.memory.decisions.sourcePath);
    }

    const override = model.overrides["grok"];
    if (override && override.content.trim()) {
      sections.push(override.content.trim());
      sources.push(override.sourcePath);
    }

    if (sections.length > 0) {
      out.push(
        finalizeGeneratedFile(
          {
            path: ".grok/rules/ctx-grok.md",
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

    // Mirror project skills to `.grok/skills/<name>/`
    out.push(...renderSkillsToPrefix(model.skills, ".grok/skills", this.id));

    return out;
  },

  parseFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
    const abs = path.join(repoRoot, repoRelPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
    const { content, sources } = stripMarker(fs.readFileSync(abs, "utf8"));
    const body = content.trim();
    if (!body) return [];
    const baseName = path.basename(repoRelPath, ".md");
    return [
      {
        id: baseName === "ctx-grok" ? "grok-instructions" : baseName,
        activation: "always",
        body,
        fromAdapter: "grok",
        originPath: repoRelPath,
        isRootInstructions: baseName === "ctx-grok",
        markerSources: sources,
      },
    ];
  },

  parse(repoRoot: string): ImportedRule[] {
    const rulesDir = path.join(repoRoot, ".grok", "rules");
    if (!fs.existsSync(rulesDir) || !fs.statSync(rulesDir).isDirectory()) return [];
    const imported: ImportedRule[] = [];
    for (const entry of fs.readdirSync(rulesDir).sort()) {
      if (!entry.endsWith(".md")) continue;
      const full = path.join(rulesDir, entry);
      if (!fs.statSync(full).isFile()) continue;
      imported.push(...this.parseFile!(repoRoot, `.grok/rules/${entry}`));
    }
    return imported;
  },

  owns(filePath: string): boolean {
    return (
      (filePath.startsWith(".grok/rules/") && filePath.endsWith(".md")) ||
      (filePath.startsWith(".grok/context/") && filePath.endsWith(".md")) ||
      filePath.startsWith(".grok/skills/")
    );
  },
};
