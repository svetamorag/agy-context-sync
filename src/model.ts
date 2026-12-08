import * as fs from "node:fs";
import * as path from "node:path";
import {
  ACTIVATION_MODES,
  ALL_BUILTIN_TARGETS,
  DEFAULT_TARGETS,
  ModelValidationError,
  type ActivationMode,
  type ContextConfig,
  type ContextModel,
  type MemoryState,
  type Rule,
  type Skill,
  type SkillFile,
  type TargetId,
} from "./types.js";
import {
  CONTEXT_DIR_NAME,
  assertInsideRoot,
  compareStrings,
  isValidRuleId,
  normalizeGlob,
  normalizeLf,
  toPosixPath,
} from "./paths.js";
import { parseFrontmatter, serializeFrontmatter, type YamlField } from "./yaml.js";

export const DEFAULT_CONFIG: ContextConfig = {
  targets: [...DEFAULT_TARGETS],
  inlineAlwaysRules: true,
  memory: {
    handoffInjectChars: 2000,
    stopReminder: false,
  },
  lint: {
    maxAlwaysTokens: 8000,
  },
  gitignoreGenerated: false,
};

const ALLOWED_RULE_KEYS = new Set([
  "id",
  "activation",
  "description",
  "files",
  "targets",
]);

const ALLOWED_CONFIG_KEYS = new Set([
  "$schema",
  "targets",
  "inlineAlwaysRules",
  "memory",
  "lint",
  "gitignoreGenerated",
]);

const KNOWN_TARGETS = new Set<string>(ALL_BUILTIN_TARGETS);

export function parseContextConfig(
  rawText: string,
  relPath = ".ctxsync_context/context.json",
): ContextConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new ModelValidationError(
      relPath,
      `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      1,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ModelValidationError(relPath, "context.json must be a JSON object", 1);
  }

  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new ModelValidationError(relPath, `Unknown config field "${key}"`);
    }
  }

  let targets: TargetId[] = [...DEFAULT_TARGETS];
  if (obj.targets !== undefined) {
    if (!Array.isArray(obj.targets)) {
      throw new ModelValidationError(relPath, `"targets" must be an array of target IDs`);
    }
    const seen = new Set<string>();
    targets = [];
    for (const t of obj.targets) {
      if (typeof t !== "string" || !t.trim()) {
        throw new ModelValidationError(relPath, `Each item in "targets" must be a non-empty string`);
      }
      if (!seen.has(t)) {
        seen.add(t);
        targets.push(t);
      }
    }
  }

  let inlineAlwaysRules = DEFAULT_CONFIG.inlineAlwaysRules;
  if (obj.inlineAlwaysRules !== undefined) {
    if (typeof obj.inlineAlwaysRules !== "boolean") {
      throw new ModelValidationError(relPath, `"inlineAlwaysRules" must be a boolean`);
    }
    inlineAlwaysRules = obj.inlineAlwaysRules;
  }

  let gitignoreGenerated = DEFAULT_CONFIG.gitignoreGenerated;
  if (obj.gitignoreGenerated !== undefined) {
    if (typeof obj.gitignoreGenerated !== "boolean") {
      throw new ModelValidationError(relPath, `"gitignoreGenerated" must be a boolean`);
    }
    gitignoreGenerated = obj.gitignoreGenerated;
  }

  const memory = { ...DEFAULT_CONFIG.memory };
  if (obj.memory !== undefined) {
    if (!obj.memory || typeof obj.memory !== "object" || Array.isArray(obj.memory)) {
      throw new ModelValidationError(relPath, `"memory" must be an object`);
    }
    const m = obj.memory as Record<string, unknown>;
    for (const k of Object.keys(m)) {
      if (k !== "handoffInjectChars" && k !== "stopReminder") {
        throw new ModelValidationError(relPath, `Unknown field "memory.${k}"`);
      }
    }
    if (m.handoffInjectChars !== undefined) {
      if (
        typeof m.handoffInjectChars !== "number" ||
        !Number.isInteger(m.handoffInjectChars) ||
        m.handoffInjectChars < 0 ||
        m.handoffInjectChars > 10000
      ) {
        throw new ModelValidationError(
          relPath,
          `"memory.handoffInjectChars" must be an integer between 0 and 10000`,
        );
      }
      memory.handoffInjectChars = m.handoffInjectChars;
    }
    if (m.stopReminder !== undefined) {
      if (typeof m.stopReminder !== "boolean") {
        throw new ModelValidationError(relPath, `"memory.stopReminder" must be a boolean`);
      }
      memory.stopReminder = m.stopReminder;
    }
  }

  const lint = { ...DEFAULT_CONFIG.lint };
  if (obj.lint !== undefined) {
    if (!obj.lint || typeof obj.lint !== "object" || Array.isArray(obj.lint)) {
      throw new ModelValidationError(relPath, `"lint" must be an object`);
    }
    const l = obj.lint as Record<string, unknown>;
    for (const k of Object.keys(l)) {
      if (k !== "maxAlwaysTokens") {
        throw new ModelValidationError(relPath, `Unknown field "lint.${k}"`);
      }
    }
    if (l.maxAlwaysTokens !== undefined) {
      if (
        typeof l.maxAlwaysTokens !== "number" ||
        !Number.isInteger(l.maxAlwaysTokens) ||
        l.maxAlwaysTokens < 100
      ) {
        throw new ModelValidationError(
          relPath,
          `"lint.maxAlwaysTokens" must be an integer >= 100`,
        );
      }
      lint.maxAlwaysTokens = l.maxAlwaysTokens;
    }
  }

  return {
    $schema: typeof obj.$schema === "string" ? obj.$schema : undefined,
    targets,
    inlineAlwaysRules,
    memory,
    lint,
    gitignoreGenerated,
  };
}

export function parseRuleFile(rawContent: string, sourcePath: string): Rule {
  const parsed = parseFrontmatter(rawContent, sourcePath);
  if (!parsed.hasFrontmatter) {
    throw new ModelValidationError(
      sourcePath,
      "Missing YAML frontmatter (expected '---' block with 'activation')",
      1,
    );
  }

  for (const key of Object.keys(parsed.data)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      throw new ModelValidationError(
        sourcePath,
        `Unknown frontmatter field "${key}"`,
        parsed.lineMap[key] ?? 1,
      );
    }
  }

  // id
  const fileBase = path.posix.basename(toPosixPath(sourcePath), ".md");
  let id = fileBase;
  if (parsed.data.id !== undefined && parsed.data.id !== "") {
    if (typeof parsed.data.id !== "string") {
      throw new ModelValidationError(
        sourcePath,
        `"id" must be a kebab-case string`,
        parsed.lineMap.id,
      );
    }
    id = parsed.data.id.trim();
  }
  if (!isValidRuleId(id)) {
    throw new ModelValidationError(
      sourcePath,
      `Invalid rule id "${id}" (must be kebab-case: ^[a-z0-9][a-z0-9-]{0,63}$)`,
      parsed.lineMap.id ?? 1,
    );
  }

  // activation
  const rawActivation = parsed.data.activation;
  if (typeof rawActivation !== "string" || !ACTIVATION_MODES.includes(rawActivation as ActivationMode)) {
    throw new ModelValidationError(
      sourcePath,
      `Invalid or missing "activation" (must be one of: ${ACTIVATION_MODES.join(", ")})`,
      parsed.lineMap.activation ?? 1,
    );
  }
  const activation = rawActivation as ActivationMode;

  // description
  let description: string | undefined;
  if (parsed.data.description !== undefined) {
    if (typeof parsed.data.description !== "string") {
      throw new ModelValidationError(
        sourcePath,
        `"description" must be a string`,
        parsed.lineMap.description,
      );
    }
    const trimmed = parsed.data.description.trim();
    if (trimmed.length > 0) {
      description = trimmed;
    }
  }
  if ((activation === "auto" || activation === "manual") && !description) {
    throw new ModelValidationError(
      sourcePath,
      `"description" is required when activation is "${activation}"`,
      parsed.lineMap.description ?? parsed.lineMap.activation ?? 1,
    );
  }

  // files
  let files: string[] | undefined;
  if (parsed.data.files !== undefined) {
    let rawFiles: unknown[];
    if (Array.isArray(parsed.data.files)) {
      rawFiles = parsed.data.files;
    } else if (typeof parsed.data.files === "string" && parsed.data.files.trim() !== "") {
      rawFiles = parsed.data.files.split(",").map((s) => s.trim());
    } else {
      throw new ModelValidationError(
        sourcePath,
        `"files" must be a non-empty list of glob patterns`,
        parsed.lineMap.files,
      );
    }
    const normalizedFiles: string[] = [];
    for (const item of rawFiles) {
      if (typeof item !== "string" || !item.trim()) {
        throw new ModelValidationError(
          sourcePath,
          `Every entry in "files" must be a non-empty glob string`,
          parsed.lineMap.files,
        );
      }
      const norm = normalizeGlob(item);
      if (!normalizedFiles.includes(norm)) {
        normalizedFiles.push(norm);
      }
    }
    if (normalizedFiles.length > 0) {
      files = normalizedFiles;
    }
  }

  if (activation === "files" && (!files || files.length === 0)) {
    throw new ModelValidationError(
      sourcePath,
      `"files" (list of globs) is required when activation is "files"`,
      parsed.lineMap.files ?? parsed.lineMap.activation ?? 1,
    );
  }

  // targets
  let targets: TargetId[] | undefined;
  if (parsed.data.targets !== undefined) {
    if (!Array.isArray(parsed.data.targets)) {
      throw new ModelValidationError(
        sourcePath,
        `"targets" must be an array of target IDs`,
        parsed.lineMap.targets,
      );
    }
    const list: TargetId[] = [];
    for (const t of parsed.data.targets) {
      if (typeof t !== "string" || !t.trim()) {
        throw new ModelValidationError(
          sourcePath,
          `Every entry in "targets" must be a non-empty string`,
          parsed.lineMap.targets,
        );
      }
      if (!list.includes(t)) list.push(t);
    }
    if (list.length > 0) {
      targets = list;
    }
  }

  return {
    id,
    activation,
    description,
    files,
    targets,
    body: parsed.body.trimEnd(),
    sourcePath: toPosixPath(sourcePath),
    lineMap: parsed.lineMap,
  };
}

/**
 * Serialize a Rule into canonical `.ctxsync_context/rules/<id>.md` format.
 */
export function serializeRule(rule: {
  id: string;
  activation: ActivationMode;
  description?: string;
  files?: string[];
  targets?: TargetId[];
  body: string;
}): string {
  const fields: YamlField[] = [
    { key: "id", value: rule.id },
    { key: "activation", value: rule.activation },
  ];
  if (rule.description && rule.description.trim()) {
    fields.push({ key: "description", value: rule.description.trim() });
  }
  if (rule.files && rule.files.length > 0) {
    fields.push({
      key: "files",
      value: rule.files.map(normalizeGlob),
      blockArray: true,
    });
  }
  if (rule.targets && rule.targets.length > 0) {
    fields.push({ key: "targets", value: rule.targets });
  }

  const fm = serializeFrontmatter(fields);
  const body = rule.body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  return normalizeLf(body ? `${fm}\n${body}\n` : fm);
}

function isLikelyTextFile(relPath: string, buf: Buffer): boolean {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (
    [".md", ".txt", ".json", ".yaml", ".yml", ".sh", ".bash", ".zsh", ".js", ".mjs", ".cjs", ".ts", ".py", ".rb", ".go", ".rs", ".css", ".html", ".svg", ".xml", ".toml", ".ini", ".env"].includes(
      ext,
    )
  ) {
    return true;
  }
  // Check for NUL bytes in first 4KB
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function walkSkillDir(
  repoRoot: string,
  skillAbsDir: string,
  currentDir: string,
  skillName: string,
  out: SkillFile[],
): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => compareStrings(a.name, b.name));

  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue;
    const full = path.join(currentDir, entry.name);
    // Security: block any symlink or path escaping repoRoot
    assertInsideRoot(repoRoot, full);

    if (entry.isDirectory()) {
      walkSkillDir(repoRoot, skillAbsDir, full, skillName, out);
    } else if (entry.isFile()) {
      const relPath = toPosixPath(path.relative(skillAbsDir, full));
      const sourcePath = toPosixPath(path.relative(repoRoot, full));
      const rawBuf = fs.readFileSync(full);
      const isText = isLikelyTextFile(relPath, rawBuf);
      const content = isText
        ? Buffer.from(normalizeLf(rawBuf.toString("utf8")), "utf8")
        : rawBuf;
      const stat = fs.statSync(full);
      const executable = (stat.mode & 0o111) !== 0;

      out.push({
        relPath,
        sourcePath,
        content,
        isText,
        executable,
      });
    }
  }
}

/**
 * Load and validate the entire `.ctxsync_context/` model from a repository root.
 */
export function loadContextModel(repoRoot: string): ContextModel {
  const resolvedRoot = path.resolve(repoRoot);
  const contextDir = path.join(resolvedRoot, CONTEXT_DIR_NAME);

  if (!fs.existsSync(contextDir) || !fs.statSync(contextDir).isDirectory()) {
    throw new ModelValidationError(
      CONTEXT_DIR_NAME,
      `Directory "${CONTEXT_DIR_NAME}/" not found in ${resolvedRoot}. Run "ctxsync init" or "ctxsync import".`,
    );
  }

  // 1. context.json
  const configPath = path.join(contextDir, "context.json");
  const config: ContextConfig = fs.existsSync(configPath)
    ? parseContextConfig(fs.readFileSync(configPath, "utf8"), ".ctxsync_context/context.json")
    : { ...DEFAULT_CONFIG, targets: [...DEFAULT_CONFIG.targets], memory: { ...DEFAULT_CONFIG.memory }, lint: { ...DEFAULT_CONFIG.lint } };

  // 2. AGENTS.md
  let agentsMd: ContextModel["agentsMd"];
  const agentsPath = path.join(contextDir, "AGENTS.md");
  if (fs.existsSync(agentsPath) && fs.statSync(agentsPath).isFile()) {
    agentsMd = {
      sourcePath: ".ctxsync_context/AGENTS.md",
      content: normalizeLf(fs.readFileSync(agentsPath, "utf8")),
    };
  }

  // 3. rules/*.md (sorted deterministically by id)
  const rules: Rule[] = [];
  const seenRuleIds = new Map<string, string>();
  const rulesDir = path.join(contextDir, "rules");
  if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
    const entries = fs
      .readdirSync(rulesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .sort((a, b) => compareStrings(a.name, b.name));

    for (const entry of entries) {
      const fullPath = path.join(rulesDir, entry.name);
      assertInsideRoot(resolvedRoot, fullPath);
      const relPath = `.ctxsync_context/rules/${entry.name}`;
      const raw = fs.readFileSync(fullPath, "utf8");
      const rule = parseRuleFile(raw, relPath);

      const dup = seenRuleIds.get(rule.id);
      if (dup) {
        throw new ModelValidationError(
          relPath,
          `Duplicate rule id "${rule.id}" (already defined in ${dup})`,
          rule.lineMap?.id ?? 1,
        );
      }
      seenRuleIds.set(rule.id, relPath);
      rules.push(rule);
    }
  }
  rules.sort((a, b) => compareStrings(a.id, b.id));

  // 4. skills/<name>/SKILL.md + sibling assets
  const skills: Skill[] = [];
  const skillsDir = path.join(contextDir, "skills");
  if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
    const dirs = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => compareStrings(a.name, b.name));

    for (const dir of dirs) {
      const skillName = dir.name;
      if (!isValidRuleId(skillName)) {
        throw new ModelValidationError(
          `.ctxsync_context/skills/${skillName}`,
          `Invalid skill folder name "${skillName}" (must be kebab-case)`,
        );
      }
      const skillAbsDir = path.join(skillsDir, skillName);
      assertInsideRoot(resolvedRoot, skillAbsDir);

      const skillMdPath = path.join(skillAbsDir, "SKILL.md");
      if (!fs.existsSync(skillMdPath)) {
        throw new ModelValidationError(
          `.ctxsync_context/skills/${skillName}/SKILL.md`,
          `Skill folder "${skillName}" is missing SKILL.md`,
        );
      }

      const skillMdRaw = fs.readFileSync(skillMdPath, "utf8");
      const fm = parseFrontmatter(skillMdRaw, `.ctxsync_context/skills/${skillName}/SKILL.md`);
      const desc = typeof fm.data.description === "string" ? fm.data.description.trim() : "";
      if (!desc) {
        throw new ModelValidationError(
          `.ctxsync_context/skills/${skillName}/SKILL.md`,
          `Skill SKILL.md requires a non-empty "description" in frontmatter`,
          fm.lineMap.description ?? 1,
        );
      }

      const files: SkillFile[] = [];
      walkSkillDir(resolvedRoot, skillAbsDir, skillAbsDir, skillName, files);
      files.sort((a, b) => compareStrings(a.relPath, b.relPath));

      skills.push({
        name: skillName,
        description: desc,
        sourceDir: `.ctxsync_context/skills/${skillName}`,
        files,
      });
    }
  }

  // 5. overrides/<tool>.md
  const overrides: Record<string, { sourcePath: string; content: string }> = {};
  const overridesDir = path.join(contextDir, "overrides");
  if (fs.existsSync(overridesDir) && fs.statSync(overridesDir).isDirectory()) {
    const entries = fs
      .readdirSync(overridesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .sort((a, b) => compareStrings(a.name, b.name));

    for (const entry of entries) {
      const toolId = entry.name.slice(0, -3);
      const fullPath = path.join(overridesDir, entry.name);
      assertInsideRoot(resolvedRoot, fullPath);
      overrides[toolId] = {
        sourcePath: `.ctxsync_context/overrides/${entry.name}`,
        content: normalizeLf(fs.readFileSync(fullPath, "utf8")),
      };
    }
  }

  // 6. memory/decisions.md & memory/handoff.md
  const memory: MemoryState = {};
  const memoryDir = path.join(contextDir, "memory");
  if (fs.existsSync(memoryDir) && fs.statSync(memoryDir).isDirectory()) {
    const decisionsPath = path.join(memoryDir, "decisions.md");
    if (fs.existsSync(decisionsPath) && fs.statSync(decisionsPath).isFile()) {
      const content = normalizeLf(fs.readFileSync(decisionsPath, "utf8"));
      if (content.trim().length > 0) {
        memory.decisions = {
          sourcePath: ".ctxsync_context/memory/decisions.md",
          content,
        };
      }
    }
    const handoffPath = path.join(memoryDir, "handoff.md");
    if (fs.existsSync(handoffPath) && fs.statSync(handoffPath).isFile()) {
      const stat = fs.statSync(handoffPath);
      const content = normalizeLf(fs.readFileSync(handoffPath, "utf8"));
      if (content.trim().length > 0) {
        memory.handoff = {
          sourcePath: ".ctxsync_context/memory/handoff.md",
          content,
          mtimeMs: stat.mtimeMs,
        };
      }
    }
  }

  return {
    repoRoot: resolvedRoot,
    contextDir,
    config,
    agentsMd,
    rules,
    skills,
    overrides,
    memory,
  };
}

/**
 * Fast mtime check: returns true if `.sync-lock.json` is missing OR any file inside
 * `.ctxsync_context/` (excluding `.sync-lock.json`) is newer than `.sync-lock.json`.
 */
export function isSourceNewerThanLock(repoRoot: string): boolean {
  const contextDir = path.join(path.resolve(repoRoot), CONTEXT_DIR_NAME);
  if (!fs.existsSync(contextDir)) return false;

  const lockPath = path.join(contextDir, ".sync-lock.json");
  if (!fs.existsSync(lockPath)) return true;

  let lockMtime: number;
  try {
    lockMtime = fs.statSync(lockPath).mtimeMs;
  } catch {
    return true;
  }

  const stack = [contextDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".sync-lock.json" || entry.name === ".DS_Store") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          if (fs.statSync(full).mtimeMs > lockMtime) {
            return true;
          }
        } catch {
          // Ignore transient race
        }
      }
    }
  }
  return false;
}

export function isKnownBuiltinTarget(id: string): boolean {
  return KNOWN_TARGETS.has(id);
}
