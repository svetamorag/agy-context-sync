import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "./lock.js";
import { DEFAULT_CONFIG, serializeRule } from "./model.js";
import { CONTEXT_DIR_NAME, assertInsideRoot, normalizeLf } from "./paths.js";

export interface InitResult {
  contextDir: string;
  createdFiles: string[];
  skippedFiles: string[];
}

/**
 * Initialize `.ctxsync_context/` in `targetRoot` with `context.json`, `AGENTS.md`,
 * an example rule, and empty memory templates without overwriting existing files.
 */
export function initContext(targetRoot: string): InitResult {
  const resolvedRoot = path.resolve(targetRoot);
  const createdFiles: string[] = [];
  const skippedFiles: string[] = [];

  const writeIfMissing = (relPath: string, content: string) => {
    const abs = assertInsideRoot(resolvedRoot, relPath);
    if (fs.existsSync(abs)) {
      skippedFiles.push(relPath);
      return;
    }
    atomicWriteFile(resolvedRoot, relPath, content);
    createdFiles.push(relPath);
  };

  const configContent =
    JSON.stringify(
      {
        $schema: "./node_modules/ctxsync/schema/v1.json",
        targets: [...DEFAULT_CONFIG.targets],
        inlineAlwaysRules: DEFAULT_CONFIG.inlineAlwaysRules,
        memory: { ...DEFAULT_CONFIG.memory },
        lint: { ...DEFAULT_CONFIG.lint },
        gitignoreGenerated: DEFAULT_CONFIG.gitignoreGenerated,
      },
      null,
      2,
    ) + "\n";

  writeIfMissing(`${CONTEXT_DIR_NAME}/context.json`, configContent);

  writeIfMissing(
    `${CONTEXT_DIR_NAME}/AGENTS.md`,
    normalizeLf(
      [
        "# Project Guidelines",
        "",
        "- Keep changes focused, well-tested, and consistent with existing architecture.",
        "- Edit rules inside `.ctxsync_context/` and run `npx ctxsync sync` (never edit generated IDE files directly).",
      ].join("\n"),
    ),
  );

  writeIfMissing(
    `${CONTEXT_DIR_NAME}/rules/code-style.md`,
    serializeRule({
      id: "code-style",
      activation: "auto",
      description: "General coding conventions when implementing features or refactoring",
      body: [
        "- Prefer small, cohesive modules with explicit types and clear error messages.",
        "- Add or update unit tests alongside behavioral changes.",
      ].join("\n"),
    }),
  );

  // Ensure memory/ and skills/ and overrides/ folders exist cleanly
  const memoryDir = assertInsideRoot(resolvedRoot, `${CONTEXT_DIR_NAME}/memory`);
  fs.mkdirSync(memoryDir, { recursive: true });

  return {
    contextDir: path.join(resolvedRoot, CONTEXT_DIR_NAME),
    createdFiles,
    skippedFiles,
  };
}
