import * as fs from "node:fs";
import * as path from "node:path";
import { compareStrings, normalizeGlob, slugifyRuleId } from "../paths.js";
import type {
  ActivationMode,
  Adapter,
  ContextModel,
  GeneratedFile,
  ImportedRule,
  Rule,
} from "../types.js";
import { parseFrontmatter, serializeFrontmatter, type YamlField } from "../yaml.js";
import {
  finalizeGeneratedFile,
  parseGlobList,
  renderMarkdownWithMarker,
  ruleAppliesToTarget,
  stripMarker,
} from "./shared.js";

const KNOWN_WINDSURF_KEYS = new Set(["trigger", "description", "globs"]);

function renderWindsurfRule(rule: Rule): GeneratedFile {
  const fields: YamlField[] = [];
  switch (rule.activation) {
    case "always":
      fields.push({ key: "trigger", value: "always_on" });
      if (rule.description) fields.push({ key: "description", value: rule.description });
      break;
    case "auto":
      fields.push({ key: "trigger", value: "model_decision" });
      if (rule.description) fields.push({ key: "description", value: rule.description });
      break;
    case "files":
      fields.push({ key: "trigger", value: "glob" });
      if (rule.description) fields.push({ key: "description", value: rule.description });
      fields.push({
        key: "globs",
        value: (rule.files ?? []).map(normalizeGlob).join(", "),
        quote: true,
      });
      break;
    case "manual":
      fields.push({ key: "trigger", value: "manual" });
      if (rule.description) fields.push({ key: "description", value: rule.description });
      break;
  }

  return finalizeGeneratedFile(
    {
      path: `.windsurf/rules/${rule.id}.md`,
      content: renderMarkdownWithMarker({
        frontmatter: serializeFrontmatter(fields),
        sources: [rule.sourcePath],
        body: rule.body,
      }),
      sourceIds: [rule.sourcePath],
    },
    "windsurf",
  );
}

function parseSingleWindsurfFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
  const abs = path.join(repoRoot, repoRelPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
  const raw = fs.readFileSync(abs, "utf8");
  let parsed;
  try {
    parsed = parseFrontmatter(raw, repoRelPath);
  } catch {
    return [];
  }

  const trigger = typeof parsed.data.trigger === "string" ? parsed.data.trigger.trim() : "always_on";
  let activation: ActivationMode = "always";
  if (trigger === "model_decision") activation = "auto";
  else if (trigger === "glob") activation = "files";
  else if (trigger === "manual") activation = "manual";

  const { content: stripped, sources } = stripMarker(parsed.body);
  const files = activation === "files" ? parseGlobList(parsed.data.globs) : undefined;
  const description =
    typeof parsed.data.description === "string" && parsed.data.description.trim()
      ? parsed.data.description.trim()
      : undefined;

  const extraFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    if (!KNOWN_WINDSURF_KEYS.has(k)) extraFields[k] = v;
  }

  return [
    {
      id: slugifyRuleId(path.posix.basename(repoRelPath, ".md")),
      activation,
      description,
      files: files && files.length > 0 ? files : undefined,
      body: stripped.trim(),
      fromAdapter: "windsurf",
      originPath: repoRelPath,
      extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
      markerSources: sources,
    },
  ];
}

export const windsurfAdapter: Adapter = {
  id: "windsurf",

  limits: {
    maxFileBytes: 12_000,
  },

  render(model: ContextModel): GeneratedFile[] {
    const out: GeneratedFile[] = [];

    if (model.agentsMd && model.agentsMd.content.trim()) {
      const fm = serializeFrontmatter([{ key: "trigger", value: "always_on" }]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".windsurf/rules/ctx-agents.md",
            content: renderMarkdownWithMarker({
              frontmatter: fm,
              sources: [model.agentsMd.sourcePath],
              body: model.agentsMd.content,
            }),
            sourceIds: [model.agentsMd.sourcePath],
          },
          this.id,
        ),
      );
    }

    const rules = model.rules
      .filter((r) => ruleAppliesToTarget(r, "windsurf"))
      .sort((a, b) => compareStrings(a.id, b.id));

    for (const rule of rules) {
      out.push(renderWindsurfRule(rule));
    }

    if (model.memory.handoff) {
      const fm = serializeFrontmatter([{ key: "trigger", value: "always_on" }]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".windsurf/rules/ctx-handoff.md",
            content: renderMarkdownWithMarker({
              frontmatter: fm,
              sources: [model.memory.handoff.sourcePath],
              body: model.memory.handoff.content,
            }),
            sourceIds: [model.memory.handoff.sourcePath],
          },
          this.id,
        ),
      );
    }

    const override = model.overrides["windsurf"];
    if (override && override.content.trim()) {
      const fm = serializeFrontmatter([{ key: "trigger", value: "always_on" }]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".windsurf/rules/ctx-windsurf.md",
            content: renderMarkdownWithMarker({
              frontmatter: fm,
              sources: [override.sourcePath],
              body: override.content,
            }),
            sourceIds: [override.sourcePath],
          },
          this.id,
        ),
      );
    }

    return out;
  },

  parseFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
    return parseSingleWindsurfFile(repoRoot, repoRelPath);
  },

  parse(repoRoot: string): ImportedRule[] {
    const rulesDir = path.join(repoRoot, ".windsurf", "rules");
    if (!fs.existsSync(rulesDir) || !fs.statSync(rulesDir).isDirectory()) return [];
    const entries = fs
      .readdirSync(rulesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .sort((a, b) => compareStrings(a.name, b.name));

    const out: ImportedRule[] = [];
    for (const entry of entries) {
      if (entry.name === "ctx-handoff.md" || entry.name === "ctx-agents.md") continue;
      out.push(...parseSingleWindsurfFile(repoRoot, `.windsurf/rules/${entry.name}`));
    }
    return out;
  },

  owns(filePath: string): boolean {
    return filePath.startsWith(".windsurf/rules/") && filePath.endsWith(".md");
  },
};
