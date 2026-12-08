import * as fs from "node:fs";
import * as path from "node:path";
import { findOwningAdapter } from "./adapters/index.js";
import { atomicWriteFile, readLock } from "./lock.js";
import { loadContextModel, parseRuleFile, serializeRule } from "./model.js";
import {
  CONTEXT_DIR_NAME,
  assertInsideRoot,
  normalizeLf,
  toRepoPath,
} from "./paths.js";
import { applySyncPlan, type ApplySyncResult } from "./plan.js";
import type { ImportedRule } from "./types.js";

export interface AdoptResult {
  adoptedFrom: string;
  updatedSources: string[];
  warnings: string[];
  syncResult: ApplySyncResult;
}

/**
 * `ctxsync adopt <file>` (F10):
 * Parse a manually-edited generated file via its owning adapter, propagate edits back
 * into its `.ctxsync_context/` source file(s), preserve unrecognized tool-specific fields in
 * `.ctxsync_context/overrides/<tool>.md` with a warning, and immediately run `sync`.
 */
export function adoptGeneratedFile(
  repoRoot: string,
  targetFile: string,
): AdoptResult {
  const resolvedRoot = path.resolve(repoRoot);
  const repoRel = toRepoPath(resolvedRoot, targetFile);
  if (!repoRel) {
    throw new Error(`Target file "${targetFile}" is outside repository root "${resolvedRoot}".`);
  }

  const absTarget = assertInsideRoot(resolvedRoot, repoRel);
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    throw new Error(`File not found: ${repoRel}`);
  }

  const adapter = findOwningAdapter(repoRel);
  if (!adapter || !adapter.parseFile) {
    throw new Error(`No adapter owns "${repoRel}". Cannot adopt unknown file format.`);
  }

  const parsedList = adapter.parseFile(resolvedRoot, repoRel);
  if (parsedList.length === 0) {
    throw new Error(`Adapter "${adapter.id}" could not parse any rules from "${repoRel}".`);
  }

  const lock = readLock(resolvedRoot);
  const lockEntry = lock.files[repoRel];
  const updatedSources: string[] = [];
  const warnings: string[] = [];

  for (const imported of parsedList) {
    // Preserve unrecognized tool-specific frontmatter fields into overrides/<tool>.md
    if (imported.extraFields && Object.keys(imported.extraFields).length > 0) {
      const overrideRel = `${CONTEXT_DIR_NAME}/overrides/${adapter.id}.md`;
      const overrideAbs = assertInsideRoot(resolvedRoot, overrideRel);
      const existingOverride = fs.existsSync(overrideAbs)
        ? fs.readFileSync(overrideAbs, "utf8").trim()
        : "";
      const note = [
        `<!-- Adopted ${adapter.id}-specific metadata from ${repoRel} -->`,
        ...Object.entries(imported.extraFields).map(
          ([k, v]) => `- ${adapter.id} field \`${k}\`: \`${JSON.stringify(v)}\``,
        ),
      ].join("\n");
      const nextOverride = existingOverride ? `${existingOverride}\n\n${note}\n` : `${note}\n`;
      atomicWriteFile(resolvedRoot, overrideRel, normalizeLf(nextOverride));
      updatedSources.push(overrideRel);
      warnings.push(
        `Tool-specific field(s) [${Object.keys(imported.extraFields).join(", ")}] from ${repoRel} are not in the neutral schema; saved to ${overrideRel}.`,
      );
    }

    const sourcePath = resolveTargetSourcePath(imported, lockEntry?.sources);
    if (sourcePath === `${CONTEXT_DIR_NAME}/AGENTS.md`) {
      atomicWriteFile(resolvedRoot, sourcePath, normalizeLf(imported.body));
      updatedSources.push(sourcePath);
      continue;
    }

    if (sourcePath.startsWith(`${CONTEXT_DIR_NAME}/overrides/`)) {
      atomicWriteFile(resolvedRoot, sourcePath, normalizeLf(imported.body));
      updatedSources.push(sourcePath);
      continue;
    }

    if (sourcePath.startsWith(`${CONTEXT_DIR_NAME}/memory/`)) {
      atomicWriteFile(resolvedRoot, sourcePath, normalizeLf(imported.body));
      updatedSources.push(sourcePath);
      continue;
    }

    // Rule file in .ctxsync_context/rules/<id>.md: preserve existing metadata (e.g. description, targets) when adapter doesn't carry it
    const sourceAbs = assertInsideRoot(resolvedRoot, sourcePath);
    let existingRule: ReturnType<typeof parseRuleFile> | undefined;
    if (fs.existsSync(sourceAbs)) {
      try {
        existingRule = parseRuleFile(fs.readFileSync(sourceAbs, "utf8"), sourcePath);
      } catch {
        // Overwrite with adopted structure
      }
    }

    const id = existingRule?.id ?? imported.id;
    const activation = existingRule?.activation === "auto" || existingRule?.activation === "manual"
      ? // Avoid downgrading degraded auto/manual rules when adopting from Claude/Copilot
        imported.fromAdapter === "claude" || imported.fromAdapter === "copilot"
          ? existingRule.activation
          : imported.activation
      : imported.activation;

    const description = imported.description ?? existingRule?.description;
    const files =
      activation === "files"
        ? (imported.files && imported.files.length > 0 ? imported.files : existingRule?.files)
        : undefined;

    const serialized = serializeRule({
      id,
      activation,
      description,
      files,
      targets: existingRule?.targets,
      body: imported.body,
    });

    atomicWriteFile(resolvedRoot, sourcePath, serialized);
    updatedSources.push(sourcePath);
  }

  // Re-load model and immediately sync across all targets (force-updating the adopted file itself)
  const model = loadContextModel(resolvedRoot);
  const syncResult = applySyncPlan(model, { force: true, yes: true });

  return {
    adoptedFrom: repoRel,
    updatedSources: Array.from(new Set(updatedSources)),
    warnings,
    syncResult,
  };
}

function resolveTargetSourcePath(
  imported: ImportedRule,
  lockSources?: string[],
): string {
  const candidates = imported.markerSources ?? lockSources ?? [];

  if (imported.isRootInstructions) {
    if (candidates.includes(`${CONTEXT_DIR_NAME}/AGENTS.md`)) {
      return `${CONTEXT_DIR_NAME}/AGENTS.md`;
    }
    const overrideMatch = candidates.find((s) =>
      s.startsWith(`${CONTEXT_DIR_NAME}/overrides/`),
    );
    if (overrideMatch && candidates.length === 1) {
      return overrideMatch;
    }
    return `${CONTEXT_DIR_NAME}/AGENTS.md`;
  }

  const ruleCandidate = candidates.find((s) =>
    s.startsWith(`${CONTEXT_DIR_NAME}/rules/`),
  );
  if (ruleCandidate) return ruleCandidate;

  const overrideCandidate = candidates.find((s) =>
    s.startsWith(`${CONTEXT_DIR_NAME}/overrides/`),
  );
  if (overrideCandidate) return overrideCandidate;

  const memoryCandidate = candidates.find((s) =>
    s.startsWith(`${CONTEXT_DIR_NAME}/memory/`),
  );
  if (memoryCandidate) return memoryCandidate;

  return `${CONTEXT_DIR_NAME}/rules/${imported.id}.md`;
}
