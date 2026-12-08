import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const CLI_BIN = path.join(REPO_ROOT, "dist", "cli.mjs");
export const PLUGIN_DIR = path.join(REPO_ROOT, "dist", "code-agents-context-sync");
export const PLUGIN_SCRIPTS = path.join(PLUGIN_DIR, "scripts");

export function createTempRepo(prefix = "ctxsync-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(abs, content);
    } else {
      fs.writeFileSync(abs, content, "utf8");
    }
  }
}

export function runCliProcess(args, cwd, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

export function runHookScript(scriptName, stdinPayload, extraEnv = {}) {
  const scriptPath = path.join(PLUGIN_SCRIPTS, scriptName);
  const input =
    typeof stdinPayload === "string"
      ? stdinPayload
      : JSON.stringify(stdinPayload);
  return spawnSync(process.execPath, [scriptPath], {
    cwd: PLUGIN_DIR,
    input,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}
