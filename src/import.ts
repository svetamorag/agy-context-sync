import * as fs from "node:fs";
import * as path from "node:path";
import { listAdapters, resolveAdapters } from "./adapters/index.js";
import { stripMarker } from "./adapters/shared.js";
import {
  MERGE_CONFLICT_END,
  MERGE_CONFLICT_START,
  type UnresolvedMergeConflict,
} from "./conflicts.js";
import { atomicWriteFile } from "./lock.js";
import { DEFAULT_CONFIG, serializeRule } from "./model.js";
import {
  CONTEXT_DIR_NAME,
  assertInsideRoot,
  compareStrings,
  normalizeGlob,
  normalizeLf,
  slugifyRuleId,
  toPosixPath,
} from "./paths.js";
import type { ImportedRule, TargetId } from "./types.js";

export interface ImportOptions {
  from?: string[];
  dryRun?: boolean;
}

export interface ImportedMergeGroup {
  id: string;
  targetPath: string;
  sources: string[];
  mergedDuplicates: number;
  hasConflict: boolean;
}

export interface ImportResult {
  createdConfig: boolean;
  agentsMdWritten: boolean;
  agentsMdHasConflict: boolean;
  rules: ImportedMergeGroup[];
  conflicts: UnresolvedMergeConflict[];
  skillsImported: string[];
  totalDiscovered: number;
}

function normalizeForSimilarity(text: string): string {
  return text
    .toLowerCase()
    .replace(/\r\n/g, "\n")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Compute normalized text similarity in [0, 1] using character bigrams (Sørensen–Dice)
 * combined with normalized line overlap. Fast, deterministic, language-agnostic (handles Cyrillic).
 */
export function textSimilarity(a: string, b: string): number {
  const na = normalizeForSimilarity(a);
  const nb = normalizeForSimilarity(b);
  if (na === nb) return 1;
  if (!na || !nb) return 0;

  // Bigram multiset Sørensen–Dice coefficient
  const bigrams = (s: string): Map<string, number> => {
    const map = new Map<string, number>();
    if (s.length < 2) {
      map.set(s, 1);
      return map;
    }
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) ?? 0) + 1);
    }
    return map;
  };

  const mapA = bigrams(na);
  const mapB = bigrams(nb);
  let intersection = 0;
  let totalA = 0;
  let totalB = 0;
  for (const c of mapA.values()) totalA += c;
  for (const c of mapB.values()) totalB += c;

  for (const [bg, countA] of mapA.entries()) {
    const countB = mapB.get(bg);
    if (countB) {
      intersection += Math.min(countA, countB);
    }
  }

  return (2 * intersection) / (totalA + totalB);
}

function mergeTwoDescriptions(a?: string, b?: string): string | undefined {
  if (a && !b) return a;
  if (b && !a) return b;
  if (!a && !b) return undefined;
  return a!.length >= b!.length ? a : b;
}

function mergeGlobs(a?: string[], b?: string[]): string[] | undefined {
  const set = new Set<string>();
  for (const g of a ?? []) set.add(normalizeGlob(g));
  for (const g of b ?? []) set.add(normalizeGlob(g));
  if (set.size === 0) return undefined;
  return Array.from(set).sort(compareStrings);
}

function formatConflictBody(variants: ImportedRule[]): string {
  const parts = [
    MERGE_CONFLICT_START,
    "<!-- Multiple tools had partially matching rules. Review and remove conflict markers. -->",
  ];
  for (const v of variants) {
    parts.push(`<!-- Variant from ${v.originPath} (${v.fromAdapter}) -->`);
    parts.push(v.body.trim());
  }
  parts.push(MERGE_CONFLICT_END);
  return parts.join("\n\n");
}

function copySkillDirToContext(
  repoRoot: string,
  srcSkillDir: string,
  skillName: string,
  dryRun: boolean,
): boolean {
  const destDir = `${CONTEXT_DIR_NAME}/skills/${skillName}`;
  const destAbs = assertInsideRoot(repoRoot, destDir);
  if (fs.existsSync(destAbs)) return false;

  const stack = [srcSkillDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    entries.sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      if (entry.name === ".DS_Store") continue;
      const full = path.join(cur, entry.name);
      assertInsideRoot(repoRoot, full);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const rel = toPosixPath(path.relative(srcSkillDir, full));
        const buf = fs.readFileSync(full);
        const stat = fs.statSync(full);
        const content =
          rel === "SKILL.md" ? stripMarker(buf.toString("utf8")).content : buf;
        if (!dryRun) {
          atomicWriteFile(repoRoot, `${destDir}/${rel}`, content, {
            executable: (stat.mode & 0o111) !== 0,
          });
        }
      }
    }
  }
  return true;
}

/**
 * Import existing rules & skills from IDE folders into `.ctxsync_context/`.
 * - Deduplicates identical/near-identical rules (similarity >= 90%)
 * - Preserves partially conflicting variants with `<!-- ctxsync: merge conflict -->`
 * - Never deletes original files (first `ctxsync sync --yes` replaces them after review)
 */
export function importExistingRules(
  repoRoot: string,
  options: ImportOptions = {},
): ImportResult {
  const resolvedRoot = path.resolve(repoRoot);
  const adapters =
    options.from && options.from.length > 0
      ? resolveAdapters(options.from)
      : listAdapters();

  const discovered: ImportedRule[] = [];
  for (const adapter of adapters) {
    discovered.push(...adapter.parse(resolvedRoot));
  }

  // Separate root instructions (AGENTS.md / CLAUDE.md / copilot-instructions base) from named rules
  const rootInstructions: ImportedRule[] = [];
  const namedRules: ImportedRule[] = [];
  for (const item of discovered) {
    if (item.isRootInstructions) {
      rootInstructions.push(item);
    } else {
      namedRules.push(item);
    }
  }

  // 1. Ensure .ctxsync_context/context.json exists
  const configRel = `${CONTEXT_DIR_NAME}/context.json`;
  const configAbs = assertInsideRoot(resolvedRoot, configRel);
  let createdConfig = false;
  if (!fs.existsSync(configAbs)) {
    createdConfig = true;
    if (!options.dryRun) {
      const cfg = {
        $schema: "./node_modules/ctxsync/schema/v1.json",
        targets: [...DEFAULT_CONFIG.targets] as TargetId[],
        inlineAlwaysRules: DEFAULT_CONFIG.inlineAlwaysRules,
        memory: { ...DEFAULT_CONFIG.memory },
        lint: { ...DEFAULT_CONFIG.lint },
        gitignoreGenerated: DEFAULT_CONFIG.gitignoreGenerated,
      };
      atomicWriteFile(resolvedRoot, configRel, JSON.stringify(cfg, null, 2) + "\n");
    }
  }

  // 2. Merge root instructions into .ctxsync_context/AGENTS.md
  let agentsMdWritten = false;
  let agentsMdHasConflict = false;
  const conflicts: UnresolvedMergeConflict[] = [];
  if (rootInstructions.length > 0) {
    const uniqueRoots: ImportedRule[] = [];
    for (const r of rootInstructions) {
      const dup = uniqueRoots.find((u) => textSimilarity(u.body, r.body) >= 0.9);
      if (!dup) {
        uniqueRoots.push(r);
      }
    }
    const agentsRel = `${CONTEXT_DIR_NAME}/AGENTS.md`;
    agentsMdHasConflict = uniqueRoots.length > 1;
    const body = agentsMdHasConflict
      ? formatConflictBody(uniqueRoots)
      : uniqueRoots[0]!.body;
    if (!options.dryRun) {
      atomicWriteFile(resolvedRoot, agentsRel, normalizeLf(body));
    }
    if (agentsMdHasConflict) {
      conflicts.push({
        file: agentsRel,
        line: 1,
        variants: uniqueRoots.map((v) => ({
          origin: v.originPath,
          adapter: v.fromAdapter,
          body: v.body.trim(),
        })),
      });
    }
    agentsMdWritten = true;
  }

  // 3. Deduplicate & merge named rules (similarity >= 90% -> single rule; partial -> merge conflict)
  interface Cluster {
    id: string;
    representative: ImportedRule;
    variants: ImportedRule[];
    hasConflict: boolean;
    duplicatesMerged: number;
  }

  const clusters: Cluster[] = [];
  const usedIds = new Set<string>();

  for (const rule of namedRules) {
    // First check exact/near-duplicate (>= 90% text similarity) across all clusters
    const exactMatch = clusters.find(
      (c) => textSimilarity(c.representative.body, rule.body) >= 0.9,
    );
    if (exactMatch) {
      exactMatch.duplicatesMerged++;
      exactMatch.representative = {
        ...exactMatch.representative,
        description: mergeTwoDescriptions(
          exactMatch.representative.description,
          rule.description,
        ),
        files: mergeGlobs(exactMatch.representative.files, rule.files),
      };
      exactMatch.variants.push(rule);
      continue;
    }

    // Check partial conflict: same ID or moderate similarity (45%..89%)
    const partialMatch = clusters.find(
      (c) =>
        c.id === rule.id ||
        textSimilarity(c.representative.body, rule.body) >= 0.45,
    );
    if (partialMatch) {
      partialMatch.hasConflict = true;
      partialMatch.variants.push(rule);
      partialMatch.representative = {
        ...partialMatch.representative,
        description: mergeTwoDescriptions(
          partialMatch.representative.description,
          rule.description,
        ),
        files: mergeGlobs(partialMatch.representative.files, rule.files),
      };
      continue;
    }

    let id = slugifyRuleId(rule.id);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    clusters.push({
      id,
      representative: { ...rule, id },
      variants: [rule],
      hasConflict: false,
      duplicatesMerged: 0,
    });
  }

  clusters.sort((a, b) => compareStrings(a.id, b.id));

  const ruleGroups: ImportedMergeGroup[] = [];
  for (const cluster of clusters) {
    const rep = cluster.representative;
    const activation = rep.activation;
    let description = rep.description;
    if ((activation === "auto" || activation === "manual") && !description) {
      description = `Imported ${activation} rule (${cluster.id})`;
    }

    // Keep distinct non-duplicate variants for merge conflict output
    const distinctVariants: ImportedRule[] = [];
    for (const v of cluster.variants) {
      if (!distinctVariants.some((d) => textSimilarity(d.body, v.body) >= 0.9)) {
        distinctVariants.push(v);
      }
    }

    const isConflicted = cluster.hasConflict && distinctVariants.length > 1;
    const body = isConflicted ? formatConflictBody(distinctVariants) : rep.body;

    const targetPath = `${CONTEXT_DIR_NAME}/rules/${cluster.id}.md`;
    const serialized = serializeRule({
      id: cluster.id,
      activation,
      description,
      files: activation === "files" ? rep.files : undefined,
      body,
    });

    if (!options.dryRun) {
      atomicWriteFile(resolvedRoot, targetPath, serialized);
    }

    if (isConflicted) {
      const markerLine =
        serialized.split("\n").findIndex((l) => l.trim() === MERGE_CONFLICT_START) + 1;
      conflicts.push({
        file: targetPath,
        line: markerLine > 0 ? markerLine : 1,
        variants: distinctVariants.map((v) => ({
          origin: v.originPath,
          adapter: v.fromAdapter,
          body: v.body.trim(),
        })),
      });
    }

    ruleGroups.push({
      id: cluster.id,
      targetPath,
      sources: cluster.variants.map((v) => v.originPath).sort(compareStrings),
      mergedDuplicates: cluster.duplicatesMerged,
      hasConflict: isConflicted,
    });
  }

  // 4. Import skills from .agents/skills/, .agent/skills/, .claude/skills/
  const skillsImported: string[] = [];
  const skillRoots = [
    path.join(resolvedRoot, ".agents", "skills"),
    path.join(resolvedRoot, ".agent", "skills"),
    path.join(resolvedRoot, ".claude", "skills"),
  ];
  for (const sRoot of skillRoots) {
    if (!fs.existsSync(sRoot) || !fs.statSync(sRoot).isDirectory()) continue;
    const entries = fs
      .readdirSync(sRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      const skillDir = path.join(sRoot, entry.name);
      if (!fs.existsSync(path.join(skillDir, "SKILL.md"))) continue;
      const skillName = slugifyRuleId(entry.name);
      if (skillsImported.includes(skillName)) continue;
      if (copySkillDirToContext(resolvedRoot, skillDir, skillName, Boolean(options.dryRun))) {
        skillsImported.push(skillName);
      }
    }
  }

  return {
    createdConfig,
    agentsMdWritten,
    agentsMdHasConflict,
    rules: ruleGroups,
    conflicts,
    skillsImported,
    totalDiscovered: discovered.length,
  };
}
