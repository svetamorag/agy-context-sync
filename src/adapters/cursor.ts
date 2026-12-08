import * as fs from "node:fs";
import * as path from "node:path";
import { compareStrings, normalizeGlob, slugifyRuleId, toPosixPath } from "../paths.js";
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
  ruleAppliesToTarget,
  stripMarker,
} from "./shared.js";

const KNOWN_CURSOR_KEYS = new Set(["description", "globs", "alwaysApply"]);

function renderCursorRule(rule: Rule): GeneratedFile {
  const fields: YamlField[] = [];
  switch (rule.activation) {
    case "always":
      if (rule.description) {
        fields.push({ key: "description", value: rule.description });
      }
      fields.push({ key: "alwaysApply", value: true });
      break;
    case "files":
      if (rule.description) {
        fields.push({ key: "description", value: rule.description });
      }
      fields.push({
        key: "globs",
        value: (rule.files ?? []).map(normalizeGlob).join(","),
      });
      fields.push({ key: "alwaysApply", value: false });
      break;
    case "auto":
      if (rule.description) {
        fields.push({ key: "description", value: rule.description });
      }
      fields.push({ key: "alwaysApply", value: false });
      break;
    case "manual":
      // Cursor manual mode: omit description and globs, alwaysApply: false (invoked via @<id>)
      fields.push({ key: "alwaysApply", value: false });
      break;
  }

  return finalizeGeneratedFile(
    {
      path: `.cursor/rules/${rule.id}.mdc`,
      content: renderMarkdownWithMarker({
        frontmatter: serializeFrontmatter(fields),
        sources: [rule.sourcePath],
        body: rule.body,
      }),
      sourceIds: [rule.sourcePath],
    },
    "cursor",
  );
}

function walkMdcFiles(rootDir: string, currentDir: string, acc: string[]): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => compareStrings(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkMdcFiles(rootDir, full, acc);
    } else if (entry.isFile() && entry.name.endsWith(".mdc")) {
      acc.push(toPosixPath(path.relative(rootDir, full)));
    }
  }
}

function parseSingleCursorFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
  const abs = path.join(repoRoot, repoRelPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];

  const raw = fs.readFileSync(abs, "utf8");
  let parsed;
  try {
    parsed = parseFrontmatter(raw, repoRelPath);
  } catch {
    return [];
  }

  const alwaysApply = parsed.data.alwaysApply === true;
  const globs = parseGlobList(parsed.data.globs);
  const description =
    typeof parsed.data.description === "string" && parsed.data.description.trim()
      ? parsed.data.description.trim()
      : undefined;

  let activation: ActivationMode;
  if (alwaysApply) {
    activation = "always";
  } else if (globs.length > 0) {
    activation = "files";
  } else if (description) {
    activation = "auto";
  } else {
    activation = "manual";
  }

  const { content: strippedBody, sources } = stripMarker(parsed.body);
  const body = strippedBody.trim();

  const relUnderCursor = repoRelPath.startsWith(".cursor/rules/")
    ? repoRelPath.slice(".cursor/rules/".length)
    : path.posix.basename(repoRelPath);
  const id = slugifyRuleId(relUnderCursor.replace(/\//g, "-"));

  const extraFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    if (!KNOWN_CURSOR_KEYS.has(k)) {
      extraFields[k] = v;
    }
  }

  return [
    {
      id,
      activation,
      description,
      files: globs.length > 0 ? globs : undefined,
      body,
      fromAdapter: "cursor",
      originPath: repoRelPath,
      extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
      markerSources: sources,
    },
  ];
}

export const cursorAdapter: Adapter = {
  id: "cursor",

  render(model: ContextModel): GeneratedFile[] {
    const out: GeneratedFile[] = [];

    const rules = model.rules
      .filter((r) => ruleAppliesToTarget(r, "cursor"))
      .sort((a, b) => compareStrings(a.id, b.id));

    for (const rule of rules) {
      if (isAlwaysRuleInlinedInAgentsMd(rule, model)) {
        continue;
      }
      out.push(renderCursorRule(rule));
    }

    // overrides/cursor.md -> .cursor/rules/ctx-cursor.mdc
    const override = model.overrides["cursor"];
    if (override && override.content.trim()) {
      const fm = serializeFrontmatter([{ key: "alwaysApply", value: true }]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".cursor/rules/ctx-cursor.mdc",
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

    // memory/handoff.md -> .cursor/rules/ctx-handoff.mdc (alwaysApply: true)
    if (model.memory.handoff) {
      const fm = serializeFrontmatter([
        { key: "description", value: "Current project handoff state (auto-synced from .ctxsync_context/memory/handoff.md)" },
        { key: "alwaysApply", value: true },
      ]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".cursor/rules/ctx-handoff.mdc",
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

    // memory/decisions.md -> .cursor/rules/ctx-decisions.mdc (model-decision via description)
    if (model.memory.decisions) {
      const fm = serializeFrontmatter([
        {
          key: "description",
          value:
            "Before making architectural decisions or choosing libraries, read .ctxsync_context/memory/decisions.md or call memory_search.",
        },
        { key: "alwaysApply", value: false },
      ]);
      out.push(
        finalizeGeneratedFile(
          {
            path: ".cursor/rules/ctx-decisions.mdc",
            content: renderMarkdownWithMarker({
              frontmatter: fm,
              sources: [model.memory.decisions.sourcePath],
              body:
                "Consult `.ctxsync_context/memory/decisions.md` (or call the `memory_search` MCP tool) before making architectural decisions or selecting libraries.",
            }),
            sourceIds: [model.memory.decisions.sourcePath],
          },
          this.id,
        ),
      );
    }

    return out;
  },

  parseFile(repoRoot: string, repoRelPath: string): ImportedRule[] {
    return parseSingleCursorFile(repoRoot, repoRelPath);
  },

  parse(repoRoot: string): ImportedRule[] {
    const rulesDir = path.join(repoRoot, ".cursor", "rules");
    if (!fs.existsSync(rulesDir) || !fs.statSync(rulesDir).isDirectory()) {
      return [];
    }
    const mdcPaths: string[] = [];
    walkMdcFiles(repoRoot, rulesDir, mdcPaths);

    const out: ImportedRule[] = [];
    for (const rel of mdcPaths) {
      const base = path.posix.basename(rel);
      if (base === "ctx-handoff.mdc" || base === "ctx-decisions.mdc") continue;
      out.push(...parseSingleCursorFile(repoRoot, rel));
    }
    return out;
  },

  owns(filePath: string): boolean {
    return filePath.startsWith(".cursor/rules/") && filePath.endsWith(".mdc");
  },
};
