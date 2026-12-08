import * as fs from "node:fs";
import * as path from "node:path";
import { compareStrings, slugifyRuleId } from "../paths.js";
import type { Adapter, ContextModel, GeneratedFile, ImportedRule } from "../types.js";
import {
  finalizeGeneratedFile,
  isAlwaysRuleInlinedInAgentsMd,
  renderMarkdownWithMarker,
  stripMarker,
} from "./shared.js";

const RULE_BLOCK_START = /^<!--\s*ctxsync:rule\s+id=([a-z0-9-]+)(?:\s+description="([^"]*)")?\s*-->$/;
const RULE_BLOCK_END = /^<!--\s*\/ctxsync:rule\s*-->$/;

function parseInlinedBlocks(
  rawContent: string,
  originPath: string,
  fromAdapter: string,
): ImportedRule[] {
  const { content, sources } = stripMarker(rawContent);
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const results: ImportedRule[] = [];
  const baseLines: string[] = [];

  let currentId: string | null = null;
  let currentDesc: string | undefined;
  let currentLines: string[] = [];

  for (const line of lines) {
    const startMatch: RegExpExecArray | null = !currentId
      ? RULE_BLOCK_START.exec(line.trim())
      : null;
    if (startMatch) {
      currentId = startMatch[1]!;
      currentDesc = startMatch[2] || undefined;
      currentLines = [];
      continue;
    }
    if (currentId && RULE_BLOCK_END.test(line.trim())) {
      const body = currentLines.join("\n").trim();
      if (body) {
        results.push({
          id: currentId,
          activation: "always",
          description: currentDesc,
          body,
          fromAdapter,
          originPath,
          markerSources: [`.ctxsync_context/rules/${currentId}.md`],
        });
      }
      currentId = null;
      currentDesc = undefined;
      currentLines = [];
      continue;
    }
    if (currentId) {
      currentLines.push(line);
    } else {
      baseLines.push(line);
    }
  }

  const baseBody = baseLines.join("\n").trim();
  if (baseBody) {
    results.unshift({
      id: slugifyRuleId(path.posix.basename(originPath, ".md")),
      activation: "always",
      body: baseBody,
      fromAdapter,
      originPath,
      isRootInstructions: true,
      markerSources: sources,
    });
  }
  return results;
}

export const agentsMdAdapter: Adapter = {
  id: "agents-md",

  render(model: ContextModel): GeneratedFile[] {
    const sections: string[] = [];
    const sources: string[] = [];

    if (model.agentsMd && model.agentsMd.content.trim()) {
      sections.push(model.agentsMd.content.trim());
      sources.push(model.agentsMd.sourcePath);
    }

    if (model.config.inlineAlwaysRules) {
      const alwaysRules = model.rules
        .filter((r) => isAlwaysRuleInlinedInAgentsMd(r, model))
        .sort((a, b) => compareStrings(a.id, b.id));

      for (const rule of alwaysRules) {
        const descAttr = rule.description
          ? ` description=${JSON.stringify(rule.description)}`
          : "";
        sections.push(
          `<!-- ctxsync:rule id=${rule.id}${descAttr} -->\n${rule.body.trim()}\n<!-- /ctxsync:rule -->`,
        );
        sources.push(rule.sourcePath);
      }
    }

    const override = model.overrides["agents-md"];
    if (override && override.content.trim()) {
      sections.push(override.content.trim());
      sources.push(override.sourcePath);
    }

    if (sections.length === 0) {
      return [];
    }

    const body = sections.join("\n\n");
    return [
      finalizeGeneratedFile(
        {
          path: "AGENTS.md",
          content: renderMarkdownWithMarker({ sources, body }),
          sourceIds: sources,
        },
        this.id,
      ),
    ];
  },

  parseFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
    const abs = path.join(repoRoot, repoRelPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
    const raw = fs.readFileSync(abs, "utf8");
    return parseInlinedBlocks(raw, repoRelPath, this.id);
  },

  parse(repoRoot: string): ImportedRule[] {
    const results: ImportedRule[] = [];
    for (const candidate of ["AGENTS.md", "GEMINI.md"]) {
      const abs = path.join(repoRoot, candidate);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        results.push(...this.parseFile!(repoRoot, candidate));
      }
    }
    return results;
  },

  owns(filePath: string): boolean {
    return filePath === "AGENTS.md";
  },
};
