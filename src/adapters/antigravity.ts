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
  isAlwaysRuleInlinedInAgentsMd,
  parseGlobList,
  renderMarkdownWithMarker,
  renderSkillsToPrefix,
  ruleAppliesToTarget,
  stripMarker,
} from "./shared.js";

const KNOWN_AG_KEYS = new Set(["trigger", "description", "globs", "glob"]);

function renderAntigravityRule(rule: Rule): GeneratedFile {
  const fields: YamlField[] = [];
  switch (rule.activation) {
    case "always":
      fields.push({ key: "trigger", value: "always_on" });
      if (rule.description) {
        fields.push({ key: "description", value: rule.description });
      }
      break;
    case "auto":
      fields.push({ key: "trigger", value: "model_decision" });
      if (rule.description) {
        fields.push({ key: "description", value: rule.description });
      }
      break;
    case "files":
      fields.push({ key: "trigger", value: "glob" });
      if (rule.description) {
        fields.push({ key: "description", value: rule.description });
      }
      fields.push({
        key: "globs",
        value: (rule.files ?? []).map(normalizeGlob).join(", "),
        quote: true,
      });
      break;
    case "manual":
      fields.push({ key: "trigger", value: "manual" });
      if (rule.description) {
        fields.push({ key: "description", value: rule.description });
      }
      break;
  }

  const content = renderMarkdownWithMarker({
    frontmatter: serializeFrontmatter(fields),
    sources: [rule.sourcePath],
    body: rule.body,
  });

  return finalizeGeneratedFile(
    {
      path: `.agents/rules/${rule.id}.md`,
      content,
      sourceIds: [rule.sourcePath],
    },
    "antigravity",
  );
}

function parseSingleAntigravityFile(
  repoRoot: string,
  repoRelPath: string,
): ImportedRule[] {
  const abs = path.join(repoRoot, repoRelPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];

  const raw = fs.readFileSync(abs, "utf8");
  let parsed;
  try {
    parsed = parseFrontmatter(raw, repoRelPath);
  } catch {
    return [];
  }
  if (!parsed.hasFrontmatter) return [];

  const trigger = typeof parsed.data.trigger === "string" ? parsed.data.trigger.trim() : "";
  let activation: ActivationMode;
  switch (trigger) {
    case "always_on":
      activation = "always";
      break;
    case "model_decision":
      activation = "auto";
      break;
    case "glob":
      activation = "files";
      break;
    case "manual":
      activation = "manual";
      break;
    default:
      // Antigravity silently drops files with unknown trigger
      return [];
  }

  const { content: strippedBody, sources } = stripMarker(parsed.body);
  const body = strippedBody.trim();
  const description =
    typeof parsed.data.description === "string" && parsed.data.description.trim()
      ? parsed.data.description.trim()
      : undefined;

  const rawGlobs = parsed.data.globs ?? parsed.data.glob;
  const files = activation === "files" ? parseGlobList(rawGlobs) : undefined;

  const extraFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    if (!KNOWN_AG_KEYS.has(k)) {
      extraFields[k] = v;
    }
  }

  return [
    {
      id: slugifyRuleId(path.posix.basename(repoRelPath, ".md")),
      activation,
      description,
      files: files && files.length > 0 ? files : undefined,
      body,
      fromAdapter: "antigravity",
      originPath: repoRelPath,
      extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
      markerSources: sources,
    },
  ];
}

export const antigravityAdapter: Adapter = {
  id: "antigravity",

  limits: {
    maxFileBytes: 24_000,
    maxAlwaysTokens: 20_000,
  },

  render(model: ContextModel): GeneratedFile[] {
    const out: GeneratedFile[] = [];

    const rules = model.rules
      .filter((r) => ruleAppliesToTarget(r, "antigravity"))
      .sort((a, b) => compareStrings(a.id, b.id));

    for (const rule of rules) {
      if (isAlwaysRuleInlinedInAgentsMd(rule, model)) {
        // Already loaded via root AGENTS.md to avoid duplicating the 20k token budget
        continue;
      }
      out.push(renderAntigravityRule(rule));
    }

    // overrides/antigravity.md -> .agents/rules/ctx-antigravity.md (trigger: always_on)
    const override = model.overrides["antigravity"];
    if (override && override.content.trim()) {
      const fm = serializeFrontmatter([{ key: "trigger", value: "always_on" }]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".agents/rules/ctx-antigravity.md",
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

    // memory/decisions.md -> model_decision pointer rule .agents/rules/ctx-decisions.md
    if (model.memory.decisions) {
      const fm = serializeFrontmatter([
        { key: "trigger", value: "model_decision" },
        {
          key: "description",
          value:
            "Before making architectural decisions or choosing libraries, consult project decisions in .ctxsync_context/memory/decisions.md or call memory_search.",
        },
      ]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".agents/rules/ctx-decisions.md",
            content: renderMarkdownWithMarker({
              frontmatter: fm,
              sources: [model.memory.decisions.sourcePath],
              body:
                "Before proposing architectural changes, data-model choices, or new dependencies, read `.ctxsync_context/memory/decisions.md` or call the `memory_search` MCP tool so established project decisions are respected.",
            }),
            sourceIds: [model.memory.decisions.sourcePath],
          },
          this.id,
        ),
      );
    }

    // skills/<name>/** -> .agents/skills/<name>/**
    out.push(...renderSkillsToPrefix(model.skills, ".agents/skills", this.id));

    return out;
  },

  parseFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
    return parseSingleAntigravityFile(repoRoot, repoRelPath);
  },

  parse(repoRoot: string): ImportedRule[] {
    const out: ImportedRule[] = [];
    // Antigravity does not scan subfolders under .agents/rules/
    const rulesDir = path.join(repoRoot, ".agents", "rules");
    if (!fs.existsSync(rulesDir) || !fs.statSync(rulesDir).isDirectory()) {
      return out;
    }
    const entries = fs
      .readdirSync(rulesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .sort((a, b) => compareStrings(a.name, b.name));

    for (const entry of entries) {
      if (entry.name === "ctx-decisions.md") continue;
      out.push(...parseSingleAntigravityFile(repoRoot, `.agents/rules/${entry.name}`));
    }
    return out;
  },

  owns(filePath: string): boolean {
    if (filePath.startsWith(".agents/rules/") && filePath.endsWith(".md")) {
      // Flat folder only (no subfolders)
      return !filePath.slice(".agents/rules/".length).includes("/");
    }
    return filePath.startsWith(".agents/skills/");
  },
};
