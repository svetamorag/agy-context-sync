import * as fs from "node:fs";
import * as path from "node:path";
import { compareStrings } from "../paths.js";
import type { Adapter, ContextModel, GeneratedFile, ImportedRule } from "../types.js";
import {
  finalizeGeneratedFile,
  renderMarkdownWithMarker,
  ruleAppliesToTarget,
  stripMarker,
} from "./shared.js";

/**
 * OpenAI Codex CLI adapter (F13).
 * Codex natively reads root `AGENTS.md` (and `AGENTS.override.md`).
 * When `agents-md` is already active, Codex writes `AGENTS.override.md` only if
 * Codex-specific rules, overrides, or handoff/pointers are needed; otherwise it
 * renders `AGENTS.md` directly.
 */
export const codexAdapter: Adapter = {
  id: "codex",

  render(model: ContextModel): GeneratedFile[] {
    const out: GeneratedFile[] = [];
    const hasAgentsMdTarget = model.config.targets.includes("agents-md");

    const rules = model.rules
      .filter((r) => ruleAppliesToTarget(r, "codex"))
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
        if (hasAgentsMdTarget && model.config.inlineAlwaysRules && (!rule.targets || rule.targets.includes("agents-md"))) {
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
              path: `.codex/context/${rule.id}.md`,
              content: renderMarkdownWithMarker({
                sources: [rule.sourcePath],
                body: rule.body,
              }),
              sourceIds: [rule.sourcePath],
              degraded: `Codex has no scoped rule frontmatter; emitted to .codex/context/${rule.id}.md with pointer`,
            },
            this.id,
          ),
        );
        sections.push(`- ${scope} — read \`.codex/context/${rule.id}.md\`.`);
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

    const override = model.overrides["codex"];
    if (override && override.content.trim()) {
      sections.push(override.content.trim());
      sources.push(override.sourcePath);
    }

    if (sections.length > 0) {
      const targetPath = hasAgentsMdTarget ? "AGENTS.override.md" : "AGENTS.md";
      out.push(
        finalizeGeneratedFile(
          {
            path: targetPath,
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
    const abs = path.join(repoRoot, repoRelPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
    const { content, sources } = stripMarker(fs.readFileSync(abs, "utf8"));
    const body = content.trim();
    if (!body) return [];
    return [
      {
        id: "codex-instructions",
        activation: "always",
        body,
        fromAdapter: "codex",
        originPath: repoRelPath,
        isRootInstructions: true,
        markerSources: sources,
      },
    ];
  },

  parse(repoRoot: string): ImportedRule[] {
    if (fs.existsSync(path.join(repoRoot, "AGENTS.override.md"))) {
      return this.parseFile!(repoRoot, "AGENTS.override.md");
    }
    return [];
  },

  owns(filePath: string): boolean {
    return (
      filePath === "AGENTS.override.md" ||
      (filePath.startsWith(".codex/context/") && filePath.endsWith(".md"))
    );
  },
};
