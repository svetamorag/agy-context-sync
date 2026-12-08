import { formatUnifiedDiff } from "./plan.js";
import type { ContextModel } from "./types.js";

export const MERGE_CONFLICT_START = "<!-- ctxsync: merge conflict -->";
export const MERGE_CONFLICT_END = "<!-- /ctxsync: merge conflict -->";

export interface MergeConflictVariant {
  origin: string;
  adapter?: string;
  body: string;
}

export interface UnresolvedMergeConflict {
  file: string;
  line: number;
  variants: MergeConflictVariant[];
}

const VARIANT_HEADER_RE = /^<!--\s*Variant from\s+(.+?)(?:\s+\(([^)]+)\))?\s*-->$/;

/**
 * Parse all unresolved `<!-- ctxsync: merge conflict -->` blocks from a file's text.
 */
export function parseMergeConflictsInText(
  file: string,
  text: string,
): UnresolvedMergeConflict[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const conflicts: UnresolvedMergeConflict[] = [];

  let inBlock = false;
  let blockStartLine = 0;
  let variants: MergeConflictVariant[] = [];
  let currentVariant: { origin: string; adapter?: string; lines: string[] } | null = null;

  const flushVariant = () => {
    if (!currentVariant) return;
    variants.push({
      origin: currentVariant.origin,
      adapter: currentVariant.adapter,
      body: currentVariant.lines.join("\n").trim(),
    });
    currentVariant = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!inBlock && trimmed === MERGE_CONFLICT_START) {
      inBlock = true;
      blockStartLine = i + 1;
      variants = [];
      currentVariant = null;
      continue;
    }

    if (inBlock) {
      if (trimmed === MERGE_CONFLICT_END) {
        flushVariant();
        conflicts.push({
          file,
          line: blockStartLine,
          variants,
        });
        inBlock = false;
        continue;
      }

      const varMatch = VARIANT_HEADER_RE.exec(trimmed);
      if (varMatch) {
        flushVariant();
        currentVariant = {
          origin: varMatch[1]!.trim(),
          adapter: varMatch[2]?.trim(),
          lines: [],
        };
        continue;
      }

      // Skip instructional comment lines before first variant
      if (!currentVariant && trimmed.startsWith("<!--") && trimmed.endsWith("-->")) {
        continue;
      }

      if (currentVariant) {
        currentVariant.lines.push(line);
      }
    }
  }

  // Handle unclosed conflict marker defensively
  if (inBlock) {
    flushVariant();
    conflicts.push({
      file,
      line: blockStartLine,
      variants,
    });
  }

  return conflicts;
}

/**
 * Find all unresolved merge conflicts across `.ctxsync_context/AGENTS.md`, `.ctxsync_context/rules/*.md`,
 * and `.ctxsync_context/overrides/*.md`.
 */
export function findUnresolvedMergeConflicts(
  model: ContextModel,
): UnresolvedMergeConflict[] {
  const found: UnresolvedMergeConflict[] = [];

  if (model.agentsMd) {
    found.push(
      ...parseMergeConflictsInText(model.agentsMd.sourcePath, model.agentsMd.content),
    );
  }

  for (const rule of model.rules) {
    // Reconstruct approximate offset inside rule file (body starts after frontmatter)
    const conflicts = parseMergeConflictsInText(rule.sourcePath, rule.body);
    found.push(...conflicts);
  }

  for (const ov of Object.values(model.overrides)) {
    found.push(...parseMergeConflictsInText(ov.sourcePath, ov.content));
  }

  return found;
}

/**
 * Format a high-visibility terminal report showing every unresolved merge conflict,
 * the conflicting origin files, an inline diff between variants, and resolution steps.
 */
export function formatMergeConflictsReport(
  conflicts: UnresolvedMergeConflict[],
): string {
  if (conflicts.length === 0) return "";

  const lines: string[] = [
    "",
    `! ACTION REQUIRED: ${conflicts.length} unresolved merge conflict(s) in .ctxsync_context/`,
  ];

  for (const conflict of conflicts) {
    lines.push("");
    lines.push(`  Conflict in ${conflict.file} (line ${conflict.line}):`);
    if (conflict.variants.length > 0) {
      const originList = conflict.variants
        .map((v) => (v.adapter ? `${v.origin} (${v.adapter})` : v.origin))
        .join("  vs  ");
      lines.push(`    Sources: ${originList}`);
    }

    if (conflict.variants.length === 2) {
      const [a, b] = conflict.variants;
      const diff = formatUnifiedDiff(
        `${a!.origin} -> ${b!.origin}`,
        a!.body + "\n",
        b!.body + "\n",
      );
      for (const dl of diff.split("\n")) {
        lines.push(`    ${dl}`);
      }
    } else if (conflict.variants.length > 0) {
      conflict.variants.forEach((v, idx) => {
        const preview = v.body.split("\n").slice(0, 4).join(" / ");
        lines.push(
          `    [${idx + 1}] ${v.origin}: ${preview.slice(0, 140)}${preview.length > 140 ? "..." : ""}`,
        );
      });
    }
  }

  lines.push("");
  lines.push("  How to resolve:");
  lines.push(
    "    1. Open the file(s) above, merge shared rules, move tool-specific text to .ctxsync_context/overrides/<tool>.md, and remove the `<!-- ctxsync: merge conflict -->` block.",
  );
  lines.push(
    "    2. Or ask your Antigravity / IDE agent in chat (e.g. run /sync-context) to reconcile the variants for you.",
  );
  lines.push("    3. Then run: npx ctxsync sync --yes");

  return lines.join("\n");
}
