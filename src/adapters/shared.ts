import type { ContextModel, GeneratedFile, Rule, Skill } from "../types.js";
import { compareStrings, normalizeLf, toPosixPath } from "../paths.js";
import { parseFrontmatter } from "../yaml.js";

const MARKER_REGEX =
  /^<!--\s*ctxsync:\s*generated from\s+(.+?)\s*(?:—|--)\s*edit the source,\s*then run\s*`npx ctxsync sync`\s*-->\s*$/;

/**
 * Build the canonical ctxsync generated file marker comment.
 */
export function makeMarker(sources: string[]): string {
  const unique = Array.from(new Set(sources.map(toPosixPath))).sort(compareStrings);
  const srcList = unique.length > 0 ? unique.join(", ") : ".ctxsync_context/";
  return `<!-- ctxsync: generated from ${srcList} — edit the source, then run \`npx ctxsync sync\` -->`;
}

/**
 * Assemble a Markdown file with optional YAML frontmatter + canonical marker + body.
 * Marker is placed on line 1 if no frontmatter, or immediately after closing `---`.
 */
export function renderMarkdownWithMarker(options: {
  frontmatter?: string;
  sources: string[];
  body: string;
}): string {
  const marker = makeMarker(options.sources);
  const body = options.body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();

  if (options.frontmatter) {
    const fm = options.frontmatter.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
    return normalizeLf(body ? `${fm}\n${marker}\n\n${body}\n` : `${fm}\n${marker}\n`);
  }
  return normalizeLf(body ? `${marker}\n\n${body}\n` : `${marker}\n`);
}

/**
 * Extract source paths from a ctxsync marker in a file body (if present).
 */
export function extractMarkerSources(text: string): string[] | undefined {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const m = MARKER_REGEX.exec(lines[i]!.trim());
    if (m) {
      return m[1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return undefined;
}

/**
 * Strip ctxsync generated-file marker line (and single trailing blank line) from content.
 */
export function stripMarker(text: string): { content: string; found: boolean; sources?: string[] } {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  let found = false;
  let sources: string[] | undefined;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = !found ? MARKER_REGEX.exec(line.trim()) : null;
    if (m) {
      found = true;
      sources = m[1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // Skip one immediate blank separator line after marker
      if (i + 1 < lines.length && lines[i + 1] === "") {
        i++;
      }
      continue;
    }
    out.push(line);
  }

  return {
    content: normalizeLf(out.join("\n")),
    found,
    sources,
  };
}

/**
 * Check whether a rule applies to a given adapter target.
 */
export function ruleAppliesToTarget(rule: Rule, targetId: string): boolean {
  if (!rule.targets || rule.targets.length === 0) return true;
  return rule.targets.includes(targetId);
}

/**
 * Check whether a shared `always` rule is inlined into root AGENTS.md.
 * Rules with explicit subset `targets` (not targeting all active AGENTS.md consumers)
 * remain in their specific adapter's native always-on file so tool scoping is preserved.
 */
export function isAlwaysRuleInlinedInAgentsMd(rule: Rule, model: ContextModel): boolean {
  if (rule.activation !== "always") return false;
  if (!model.config.inlineAlwaysRules) return false;
  if (!model.config.targets.includes("agents-md")) return false;
  // Only inline rules that are not restricted to a specific tool subset
  if (!rule.targets || rule.targets.length === 0) return true;
  return rule.targets.includes("agents-md");
}

/**
 * Render skill directories (`.ctxsync_context/skills/<name>/**`) to a target prefix
 * such as `.agents/skills` or `.claude/skills`.
 * Inserts the ctxsync marker inside `SKILL.md` right after frontmatter while keeping
 * scripts and binary files byte-identical.
 */
export function renderSkillsToPrefix(
  skills: Skill[],
  targetPrefix: string,
  adapterId: string,
): GeneratedFile[] {
  const out: GeneratedFile[] = [];
  for (const skill of skills) {
    for (const file of skill.files) {
      const destPath = `${targetPrefix}/${skill.name}/${file.relPath}`;
      if (file.relPath === "SKILL.md" && file.isText) {
        const raw = file.content.toString("utf8");
        const parsed = parseFrontmatter(raw, file.sourcePath);
        if (parsed.hasFrontmatter) {
          // Keep original frontmatter verbatim, insert marker right after closing ---
          const lines = raw.replace(/\r\n/g, "\n").split("\n");
          let endIdx = -1;
          for (let i = 1; i < lines.length; i++) {
            if (lines[i]!.trim() === "---" || lines[i]!.trim() === "...") {
              endIdx = i;
              break;
            }
          }
          if (endIdx !== -1) {
            const fmBlock = lines.slice(0, endIdx + 1).join("\n");
            const body = lines.slice(endIdx + 1).join("\n").trim();
            out.push({
              path: destPath,
              content: renderMarkdownWithMarker({
                frontmatter: fmBlock,
                sources: [file.sourcePath],
                body,
              }),
              sourceIds: [file.sourcePath],
              adapterId,
              executable: file.executable,
            });
            continue;
          }
        }
        out.push({
          path: destPath,
          content: renderMarkdownWithMarker({
            sources: [file.sourcePath],
            body: raw,
          }),
          sourceIds: [file.sourcePath],
          adapterId,
          executable: file.executable,
        });
      } else {
        out.push({
          path: destPath,
          content: file.content,
          sourceIds: [file.sourcePath],
          adapterId,
          executable: file.executable,
        });
      }
    }
  }
  return out;
}

/**
 * Deterministic normalization of a GeneratedFile (sorted sources, POSIX path, LF text).
 */
export function finalizeGeneratedFile(file: GeneratedFile, adapterId: string): GeneratedFile {
  const content =
    typeof file.content === "string" ? normalizeLf(file.content) : file.content;
  const sourceIds = Array.from(new Set(file.sourceIds.map(toPosixPath))).sort(compareStrings);
  return {
    ...file,
    path: toPosixPath(file.path),
    content,
    sourceIds,
    adapterId: file.adapterId ?? adapterId,
  };
}

/**
 * Parse comma-separated globs string or string array into normalized array.
 */
export function parseGlobList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((s) => s.trim().replace(/\\/g, "/"));
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw
      .split(",")
      .map((s) => s.trim().replace(/\\/g, "/"))
      .filter(Boolean);
  }
  return [];
}
