import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type HarnessName =
  | "antigravity"
  | "claude"
  | "codex"
  | "grok"
  | "cursor"
  | "copilot"
  | "windsurf";

export const ALL_HARNESSES: readonly HarnessName[] = [
  "antigravity",
  "claude",
  "codex",
  "grok",
  "cursor",
  "copilot",
  "windsurf",
];

export type InstallScope = "global" | "project";

export interface InstallOptions {
  harness: HarnessName | "all";
  scope?: InstallScope;
  repoRoot: string;
  homeDir?: string;
  distDir?: string;
  dryRun?: boolean;
}

export interface HarnessInstallAction {
  harness: HarnessName;
  scope: InstallScope;
  installedPaths: string[];
  notes: string[];
}

export interface InstallResult {
  dryRun: boolean;
  actions: HarnessInstallAction[];
}

const TOML_START = "# >>> code-agents-context-sync (managed by ctxsync) >>>";
const TOML_END = "# <<< code-agents-context-sync <<<";
const SKILL_NAMES = ["handoff", "sync-context", "export-context", "remember"];

export function isHarnessName(value: string): value is HarnessName {
  return (ALL_HARNESSES as readonly string[]).includes(value);
}

/**
 * Locate the built `dist/` directory containing the harness bundles.
 */
export function resolveDistDir(explicit?: string): string {
  if (explicit) return path.resolve(explicit);

  // When running from dist/cli.mjs or dist/index.mjs, __dirname IS dist/
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (fs.existsSync(path.join(here, "code-agents-context-sync", "plugin.json"))) {
    return here;
  }
  const parentDist = path.resolve(here, "..", "dist");
  if (fs.existsSync(path.join(parentDist, "code-agents-context-sync", "plugin.json"))) {
    return parentDist;
  }
  const cwdDist = path.resolve(process.cwd(), "dist");
  if (fs.existsSync(path.join(cwdDist, "code-agents-context-sync", "plugin.json"))) {
    return cwdDist;
  }
  throw new Error(
    "Could not locate built plugin bundles in dist/. Run `npm run build` first.",
  );
}

function copyDirRecursive(src: string, dest: string, dryRun: boolean): void {
  if (dryRun) return;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === ".DS_Store") continue;
      copyDirRecursive(path.join(src, entry), path.join(dest, entry), dryRun);
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    if (src.endsWith("ctxsync.mjs")) {
      fs.chmodSync(dest, 0o755);
    }
  }
}

function readJsonOrEmpty(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeJsonFile(filePath: string, data: unknown, dryRun: boolean): void {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function upsertMcpJson(
  filePath: string,
  rootKey: "mcpServers" | "servers",
  serverEntry: Record<string, unknown>,
  dryRun: boolean,
): void {
  const existing = readJsonOrEmpty(filePath);
  const section =
    existing[rootKey] && typeof existing[rootKey] === "object"
      ? { ...(existing[rootKey] as Record<string, unknown>) }
      : {};
  section.ctx = serverEntry;
  existing[rootKey] = section;
  writeJsonFile(filePath, existing, dryRun);
}

function removeMcpJson(
  filePath: string,
  rootKey: "mcpServers" | "servers",
  dryRun: boolean,
): boolean {
  if (!fs.existsSync(filePath)) return false;
  const existing = readJsonOrEmpty(filePath);
  const section = existing[rootKey];
  if (!section || typeof section !== "object" || !("ctx" in section)) return false;
  const next = { ...(section as Record<string, unknown>) };
  delete next.ctx;
  existing[rootKey] = next;
  writeJsonFile(filePath, existing, dryRun);
  return true;
}

function isCtxSyncHookEntry(entry: unknown): boolean {
  const serialized = JSON.stringify(entry ?? "");
  return (
    serialized.includes("code-agents-context-sync") ||
    serialized.includes("on-session-start.mjs") ||
    serialized.includes("guard-generated.mjs") ||
    serialized.includes("on-source-change.mjs") ||
    serialized.includes("on-stop.mjs")
  );
}

function upsertHooksJson(
  filePath: string,
  events: Record<string, unknown[]>,
  dryRun: boolean,
  extraRootFields?: Record<string, unknown>,
): void {
  const existing = readJsonOrEmpty(filePath);
  if (extraRootFields) {
    for (const [k, v] of Object.entries(extraRootFields)) {
      if (!(k in existing)) existing[k] = v;
    }
  }
  const existingHooks =
    existing.hooks && typeof existing.hooks === "object"
      ? { ...(existing.hooks as Record<string, unknown>) }
      : {};

  for (const [eventName, newEntries] of Object.entries(events)) {
    const prev = Array.isArray(existingHooks[eventName])
      ? (existingHooks[eventName] as unknown[])
      : [];
    const filtered = prev.filter((e) => !isCtxSyncHookEntry(e));
    existingHooks[eventName] = [...filtered, ...newEntries];
  }

  existing.hooks = existingHooks;
  writeJsonFile(filePath, existing, dryRun);
}

function removeHooksJson(filePath: string, dryRun: boolean): boolean {
  if (!fs.existsSync(filePath)) return false;
  const existing = readJsonOrEmpty(filePath);
  if (!existing.hooks || typeof existing.hooks !== "object") return false;
  const existingHooks = { ...(existing.hooks as Record<string, unknown>) };
  let changed = false;
  for (const [eventName, list] of Object.entries(existingHooks)) {
    if (!Array.isArray(list)) continue;
    const filtered = list.filter((e) => !isCtxSyncHookEntry(e));
    if (filtered.length !== list.length) {
      changed = true;
      if (filtered.length === 0) {
        delete existingHooks[eventName];
      } else {
        existingHooks[eventName] = filtered;
      }
    }
  }
  if (!changed) return false;
  existing.hooks = existingHooks;
  writeJsonFile(filePath, existing, dryRun);
  return true;
}

function upsertCodexToml(
  tomlPath: string,
  ctxsyncScriptPath: string,
  dryRun: boolean,
  enableHooksFeature = false,
): void {
  const escaped = ctxsyncScriptPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  let content = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, "utf8") : "";

  const lines = [TOML_START];
  // Only add [features] hooks = true if requested and not already declared outside our managed block
  const outsideBlock =
    content.includes(TOML_START) && content.includes(TOML_END)
      ? content.slice(0, content.indexOf(TOML_START)) +
        content.slice(content.indexOf(TOML_END) + TOML_END.length)
      : content;
  if (enableHooksFeature && !/^\s*\[features\]/m.test(outsideBlock)) {
    lines.push("[features]", "hooks = true", "");
  }
  lines.push(
    "[mcp_servers.ctx]",
    'command = "node"',
    `args = ["${escaped}", "mcp"]`,
    TOML_END,
  );
  const block = lines.join("\n");

  const startIdx = content.indexOf(TOML_START);
  const endIdx = content.indexOf(TOML_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    content =
      content.slice(0, startIdx) +
      block +
      content.slice(endIdx + TOML_END.length);
  } else {
    const sep = content.length > 0 && !content.endsWith("\n") ? "\n\n" : content.length > 0 ? "\n" : "";
    content = `${content}${sep}${block}\n`;
  }

  if (!dryRun) {
    fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
    fs.writeFileSync(tomlPath, content, "utf8");
  }
}

function removeCodexToml(tomlPath: string, dryRun: boolean): boolean {
  if (!fs.existsSync(tomlPath)) return false;
  const content = fs.readFileSync(tomlPath, "utf8");
  const startIdx = content.indexOf(TOML_START);
  const endIdx = content.indexOf(TOML_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return false;

  const before = content.slice(0, startIdx).replace(/\n+$/, "");
  const after = content.slice(endIdx + TOML_END.length).replace(/^\n+/, "");
  const next = before && after ? `${before}\n\n${after}\n` : before ? `${before}\n` : after ? `${after}\n` : "";
  if (!dryRun) {
    fs.writeFileSync(tomlPath, next, "utf8");
  }
  return true;
}

function quoteCmd(scriptPath: string, harness: HarnessName): string {
  return `node "${scriptPath}" --harness ${harness}`;
}

function installSingleHarness(
  harness: HarnessName,
  scope: InstallScope,
  repoRoot: string,
  homeDir: string,
  distDir: string,
  dryRun: boolean,
): HarnessInstallAction {
  const installedPaths: string[] = [];
  const notes: string[] = [];

  switch (harness) {
    case "antigravity": {
      const src = path.join(distDir, "code-agents-context-sync");
      const dest =
        scope === "global"
          ? path.join(homeDir, ".gemini", "config", "plugins", "code-agents-context-sync")
          : path.join(repoRoot, ".agents", "plugins", "code-agents-context-sync");
      if (!dryRun) fs.rmSync(dest, { recursive: true, force: true });
      copyDirRecursive(src, dest, dryRun);
      installedPaths.push(dest);
      notes.push("Antigravity loads the plugin automatically (no restart required).");
      break;
    }

    case "claude": {
      const src = path.join(distDir, "claude-code-plugin");
      if (scope === "global") {
        const dest = path.join(homeDir, ".claude", "plugins", "code-agents-context-sync");
        if (!dryRun) fs.rmSync(dest, { recursive: true, force: true });
        copyDirRecursive(src, dest, dryRun);
        installedPaths.push(dest);
        notes.push(
          `Load with: claude --plugin-dir "${dest}" (or enable code-agents-context-sync in Claude Code plugins).`,
        );
      } else {
        const scriptsDest = path.join(repoRoot, ".claude", "hooks", "ctxsync");
        copyDirRecursive(path.join(src, "scripts"), scriptsDest, dryRun);
        installedPaths.push(scriptsDest);

        for (const skill of SKILL_NAMES) {
          const skillDest = path.join(repoRoot, ".claude", "skills", skill);
          copyDirRecursive(path.join(src, "skills", skill), skillDest, dryRun);
          installedPaths.push(skillDest);
        }

        const mcpPath = path.join(repoRoot, ".mcp.json");
        upsertMcpJson(
          mcpPath,
          "mcpServers",
          {
            command: "node",
            args: [".claude/hooks/ctxsync/ctxsync.mjs", "mcp"],
          },
          dryRun,
        );
        installedPaths.push(mcpPath);

        const settingsPath = path.join(repoRoot, ".claude", "settings.json");
        upsertHooksJson(
          settingsPath,
          {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: 'node ".claude/hooks/ctxsync/on-session-start.mjs" --harness claude',
                    timeout: 5,
                  },
                ],
              },
            ],
            PreToolUse: [
              {
                matcher: "Write|Edit|MultiEdit",
                hooks: [
                  {
                    type: "command",
                    command: 'node ".claude/hooks/ctxsync/guard-generated.mjs" --harness claude',
                    timeout: 3,
                  },
                ],
              },
            ],
            PostToolUse: [
              {
                matcher: "Write|Edit|MultiEdit",
                hooks: [
                  {
                    type: "command",
                    command: 'node ".claude/hooks/ctxsync/on-source-change.mjs" --harness claude',
                    timeout: 5,
                  },
                ],
              },
            ],
            Stop: [
              {
                hooks: [
                  {
                    type: "command",
                    command: 'node ".claude/hooks/ctxsync/on-stop.mjs" --harness claude',
                    timeout: 3,
                  },
                ],
              },
            ],
          },
          dryRun,
        );
        installedPaths.push(settingsPath);
        notes.push("Configured .mcp.json, .claude/settings.json hooks, and .claude/skills/.");
      }
      break;
    }

    case "codex": {
      const src = path.join(distDir, "codex-plugin");
      const base = scope === "global" ? path.join(homeDir, ".codex") : path.join(repoRoot, ".codex");
      const pluginDest = path.join(base, "plugins", "code-agents-context-sync");
      if (!dryRun) fs.rmSync(pluginDest, { recursive: true, force: true });
      copyDirRecursive(src, pluginDest, dryRun);
      installedPaths.push(pluginDest);

      const skillsBase =
        scope === "global" ? path.join(homeDir, ".codex", "skills") : path.join(repoRoot, ".agents", "skills");
      for (const skill of SKILL_NAMES) {
        const skillDest = path.join(skillsBase, skill);
        copyDirRecursive(path.join(src, "skills", skill), skillDest, dryRun);
        installedPaths.push(skillDest);
      }

      const scriptsRelOrAbs =
        scope === "global"
          ? path.join(pluginDest, "scripts")
          : ".codex/plugins/code-agents-context-sync/scripts";
      const hooksPath = path.join(base, "hooks.json");
      upsertHooksJson(
        hooksPath,
        {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/on-session-start.mjs`, "codex"),
                  timeout: 5,
                },
              ],
            },
          ],
          PreToolUse: [
            {
              matcher: "apply_patch|write_file|edit_file|Write|Edit",
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/guard-generated.mjs`, "codex"),
                  timeout: 3,
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "apply_patch|write_file|edit_file|Write|Edit",
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/on-source-change.mjs`, "codex"),
                  timeout: 5,
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/on-stop.mjs`, "codex"),
                  timeout: 3,
                },
              ],
            },
          ],
        },
        dryRun,
      );
      installedPaths.push(hooksPath);

      const tomlPath = path.join(base, "config.toml");
      upsertCodexToml(tomlPath, `${scriptsRelOrAbs}/ctxsync.mjs`, dryRun, true);
      installedPaths.push(tomlPath);
      notes.push(
        "Configured Codex plugin, skills, hooks.json, [features] hooks = true, and [mcp_servers.ctx] in config.toml.",
      );
      break;
    }

    case "grok": {
      const src = path.join(distDir, "grok-plugin");
      const base = scope === "global" ? path.join(homeDir, ".grok") : path.join(repoRoot, ".grok");
      const pluginDest = path.join(base, "plugins", "code-agents-context-sync");
      if (!dryRun) fs.rmSync(pluginDest, { recursive: true, force: true });
      copyDirRecursive(src, pluginDest, dryRun);
      installedPaths.push(pluginDest);

      for (const skill of SKILL_NAMES) {
        const skillDest = path.join(base, "skills", skill);
        copyDirRecursive(path.join(src, "skills", skill), skillDest, dryRun);
        installedPaths.push(skillDest);
      }

      const scriptsRelOrAbs =
        scope === "global"
          ? path.join(pluginDest, "scripts")
          : ".grok/plugins/code-agents-context-sync/scripts";
      const hooksPath = path.join(base, "hooks", "hooks.json");
      upsertHooksJson(
        hooksPath,
        {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/on-session-start.mjs`, "grok"),
                  timeout: 5,
                },
              ],
            },
          ],
          PreToolUse: [
            {
              matcher: "Write|Edit|MultiEdit|write_file|edit_file",
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/guard-generated.mjs`, "grok"),
                  timeout: 3,
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "Write|Edit|MultiEdit|write_file|edit_file",
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/on-source-change.mjs`, "grok"),
                  timeout: 5,
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                {
                  type: "command",
                  command: quoteCmd(`${scriptsRelOrAbs}/on-stop.mjs`, "grok"),
                  timeout: 3,
                },
              ],
            },
          ],
        },
        dryRun,
      );
      installedPaths.push(hooksPath);

      const tomlPath = path.join(base, "config.toml");
      upsertCodexToml(tomlPath, `${scriptsRelOrAbs}/ctxsync.mjs`, dryRun);
      installedPaths.push(tomlPath);
      notes.push(
        "Configured Grok Build plugin, skills, hooks/hooks.json, and [mcp_servers.ctx] in config.toml. Verify with `grok inspect`.",
      );
      break;
    }

    case "cursor": {
      const src = path.join(distDir, "cursor-plugin");
      const base =
        scope === "global" ? path.join(homeDir, ".cursor") : path.join(repoRoot, ".cursor");
      const pluginDest = path.join(base, "plugins", "code-agents-context-sync");
      if (!dryRun) fs.rmSync(pluginDest, { recursive: true, force: true });
      copyDirRecursive(src, pluginDest, dryRun);
      installedPaths.push(pluginDest);

      for (const skill of SKILL_NAMES) {
        const skillDest = path.join(base, "skills", skill);
        copyDirRecursive(path.join(src, "skills", skill), skillDest, dryRun);
        installedPaths.push(skillDest);

        const cmdSrc = path.join(src, "commands", `${skill}.md`);
        const cmdDest = path.join(base, "commands", `${skill}.md`);
        copyDirRecursive(cmdSrc, cmdDest, dryRun);
        installedPaths.push(cmdDest);
      }

      if (scope === "project") {
        const ruleDest = path.join(base, "rules", "project-memory.mdc");
        copyDirRecursive(path.join(src, "rules", "project-memory.mdc"), ruleDest, dryRun);
        installedPaths.push(ruleDest);
      }

      const scriptsRelOrAbs =
        scope === "global"
          ? path.join(pluginDest, "scripts")
          : ".cursor/plugins/code-agents-context-sync/scripts";
      const mcpPath = path.join(base, "mcp.json");
      upsertMcpJson(
        mcpPath,
        "mcpServers",
        {
          command: "node",
          args: [`${scriptsRelOrAbs}/ctxsync.mjs`, "mcp"],
        },
        dryRun,
      );
      installedPaths.push(mcpPath);

      const hooksPath = path.join(base, "hooks.json");
      upsertHooksJson(
        hooksPath,
        {
          sessionStart: [{ command: quoteCmd(`${scriptsRelOrAbs}/on-session-start.mjs`, "cursor") }],
          preToolUse: [{ command: quoteCmd(`${scriptsRelOrAbs}/guard-generated.mjs`, "cursor") }],
          afterFileEdit: [{ command: quoteCmd(`${scriptsRelOrAbs}/on-source-change.mjs`, "cursor") }],
          stop: [{ command: quoteCmd(`${scriptsRelOrAbs}/on-stop.mjs`, "cursor") }],
        },
        dryRun,
        { version: 1 },
      );
      installedPaths.push(hooksPath);
      notes.push("Configured Cursor plugin, MCP server, hooks, skills, and slash commands.");
      break;
    }

    case "copilot": {
      const src = path.join(distDir, "copilot-bundle");
      const scriptsDest = path.join(repoRoot, ".github", "hooks", "scripts");
      copyDirRecursive(path.join(src, ".github", "hooks", "scripts"), scriptsDest, dryRun);
      installedPaths.push(scriptsDest);

      const hookJsonDest = path.join(repoRoot, ".github", "hooks", "ctxsync.json");
      copyDirRecursive(path.join(src, ".github", "hooks", "ctxsync.json"), hookJsonDest, dryRun);
      installedPaths.push(hookJsonDest);

      for (const skill of SKILL_NAMES) {
        const skillDest = path.join(repoRoot, ".github", "skills", skill);
        copyDirRecursive(path.join(src, ".github", "skills", skill), skillDest, dryRun);
        installedPaths.push(skillDest);

        const promptDest = path.join(repoRoot, ".github", "prompts", `${skill}.prompt.md`);
        copyDirRecursive(
          path.join(src, ".github", "prompts", `${skill}.prompt.md`),
          promptDest,
          dryRun,
        );
        installedPaths.push(promptDest);
      }

      const instrDest = path.join(
        repoRoot,
        ".github",
        "instructions",
        "project-memory.instructions.md",
      );
      copyDirRecursive(
        path.join(src, ".github", "instructions", "project-memory.instructions.md"),
        instrDest,
        dryRun,
      );
      installedPaths.push(instrDest);

      const vscodeMcp = path.join(repoRoot, ".vscode", "mcp.json");
      upsertMcpJson(
        vscodeMcp,
        "servers",
        {
          type: "stdio",
          command: "node",
          args: ["${workspaceFolder}/.github/hooks/scripts/ctxsync.mjs", "mcp"],
        },
        dryRun,
      );
      installedPaths.push(vscodeMcp);
      notes.push(
        "Configured VS Code / GitHub Copilot MCP (.vscode/mcp.json), .github/hooks/ctxsync.json, skills, and prompts.",
      );
      break;
    }

    case "windsurf": {
      const src = path.join(distDir, "windsurf-bundle");
      if (scope === "global") {
        const base = path.join(homeDir, ".codeium", "windsurf");
        const pluginDest = path.join(base, "plugins", "code-agents-context-sync");
        if (!dryRun) fs.rmSync(pluginDest, { recursive: true, force: true });
        copyDirRecursive(src, pluginDest, dryRun);
        installedPaths.push(pluginDest);

        const scriptsDir = path.join(pluginDest, "scripts");
        const mcpPath = path.join(base, "mcp_config.json");
        upsertMcpJson(
          mcpPath,
          "mcpServers",
          {
            command: "node",
            args: [path.join(scriptsDir, "ctxsync.mjs"), "mcp"],
          },
          dryRun,
        );
        installedPaths.push(mcpPath);

        const hooksPath = path.join(base, "hooks.json");
        upsertHooksJson(
          hooksPath,
          {
            pre_write_code: [
              {
                command: quoteCmd(path.join(scriptsDir, "guard-generated.mjs"), "windsurf"),
                show_output: true,
              },
            ],
            post_write_code: [
              {
                command: quoteCmd(path.join(scriptsDir, "on-source-change.mjs"), "windsurf"),
                show_output: false,
              },
            ],
          },
          dryRun,
        );
        installedPaths.push(hooksPath);
        notes.push("Configured global Windsurf MCP server and Cascade hooks.");
      } else {
        const base = path.join(repoRoot, ".windsurf");
        const scriptsDest = path.join(base, "hooks", "ctxsync");
        copyDirRecursive(path.join(src, "scripts"), scriptsDest, dryRun);
        installedPaths.push(scriptsDest);

        for (const skill of SKILL_NAMES) {
          const wfDest = path.join(base, "workflows", `${skill}.md`);
          copyDirRecursive(path.join(src, "workflows", `${skill}.md`), wfDest, dryRun);
          installedPaths.push(wfDest);
        }

        const ruleDest = path.join(base, "rules", "project-memory.md");
        copyDirRecursive(path.join(src, "rules", "project-memory.md"), ruleDest, dryRun);
        installedPaths.push(ruleDest);

        const hooksPath = path.join(base, "hooks.json");
        upsertHooksJson(
          hooksPath,
          {
            pre_write_code: [
              {
                command: 'node ".windsurf/hooks/ctxsync/guard-generated.mjs" --harness windsurf',
                show_output: true,
              },
            ],
            post_write_code: [
              {
                command: 'node ".windsurf/hooks/ctxsync/on-source-change.mjs" --harness windsurf',
                show_output: false,
              },
            ],
          },
          dryRun,
        );
        installedPaths.push(hooksPath);
        notes.push("Configured project .windsurf/ Cascade hooks, workflows, and rule.");
      }
      break;
    }
  }

  return { harness, scope, installedPaths, notes };
}

/**
 * Install the native Code Agents Context Sync plugin / bundle for one or all harnesses.
 */
export function installHarness(opts: InstallOptions): InstallResult {
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const repoRoot = path.resolve(opts.repoRoot);
  const distDir = resolveDistDir(opts.distDir);
  const dryRun = opts.dryRun === true;

  const targets: HarnessName[] =
    opts.harness === "all" ? [...ALL_HARNESSES] : [opts.harness];

  const actions = targets.map((h) => {
    const defaultScope: InstallScope = h === "copilot" ? "project" : "global";
    const scope: InstallScope = h === "copilot" ? "project" : (opts.scope ?? defaultScope);
    return installSingleHarness(h, scope, repoRoot, homeDir, distDir, dryRun);
  });

  return { dryRun, actions };
}

export interface UninstallResult {
  dryRun: boolean;
  removedPaths: string[];
}

/**
 * Uninstall the Code Agents Context Sync plugin / bundle for one or all harnesses cleanly,
 * preserving unrelated user MCP servers, hooks, and settings.
 */
export function uninstallHarness(opts: InstallOptions): UninstallResult {
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const repoRoot = path.resolve(opts.repoRoot);
  const dryRun = opts.dryRun === true;
  const targets: HarnessName[] =
    opts.harness === "all" ? [...ALL_HARNESSES] : [opts.harness];
  const removedPaths: string[] = [];

  const rmIfExists = (p: string) => {
    if (!fs.existsSync(p)) return;
    if (!dryRun) fs.rmSync(p, { recursive: true, force: true });
    removedPaths.push(p);
  };

  for (const h of targets) {
    const scope: InstallScope = h === "copilot" ? "project" : (opts.scope ?? "global");
    switch (h) {
      case "antigravity":
        rmIfExists(
          scope === "global"
            ? path.join(homeDir, ".gemini", "config", "plugins", "code-agents-context-sync")
            : path.join(repoRoot, ".agents", "plugins", "code-agents-context-sync"),
        );
        break;
      case "claude":
        if (scope === "global") {
          rmIfExists(path.join(homeDir, ".claude", "plugins", "code-agents-context-sync"));
        } else {
          rmIfExists(path.join(repoRoot, ".claude", "hooks", "ctxsync"));
          for (const s of SKILL_NAMES) rmIfExists(path.join(repoRoot, ".claude", "skills", s));
          if (removeMcpJson(path.join(repoRoot, ".mcp.json"), "mcpServers", dryRun)) {
            removedPaths.push(`${path.join(repoRoot, ".mcp.json")} (ctx entry)`);
          }
          if (removeHooksJson(path.join(repoRoot, ".claude", "settings.json"), dryRun)) {
            removedPaths.push(`${path.join(repoRoot, ".claude", "settings.json")} (ctxsync hooks)`);
          }
        }
        break;
      case "codex": {
        const base =
          scope === "global" ? path.join(homeDir, ".codex") : path.join(repoRoot, ".codex");
        rmIfExists(path.join(base, "plugins", "code-agents-context-sync"));
        const skillsBase =
          scope === "global"
            ? path.join(homeDir, ".codex", "skills")
            : path.join(repoRoot, ".agents", "skills");
        for (const s of SKILL_NAMES) rmIfExists(path.join(skillsBase, s));
        if (removeHooksJson(path.join(base, "hooks.json"), dryRun)) {
          removedPaths.push(`${path.join(base, "hooks.json")} (ctxsync hooks)`);
        }
        if (removeCodexToml(path.join(base, "config.toml"), dryRun)) {
          removedPaths.push(`${path.join(base, "config.toml")} (ctx entry)`);
        }
        break;
      }
      case "grok": {
        const base =
          scope === "global" ? path.join(homeDir, ".grok") : path.join(repoRoot, ".grok");
        rmIfExists(path.join(base, "plugins", "code-agents-context-sync"));
        for (const s of SKILL_NAMES) rmIfExists(path.join(base, "skills", s));
        if (removeHooksJson(path.join(base, "hooks", "hooks.json"), dryRun)) {
          removedPaths.push(`${path.join(base, "hooks", "hooks.json")} (ctxsync hooks)`);
        }
        if (removeCodexToml(path.join(base, "config.toml"), dryRun)) {
          removedPaths.push(`${path.join(base, "config.toml")} (ctx entry)`);
        }
        break;
      }
      case "cursor": {
        const base =
          scope === "global" ? path.join(homeDir, ".cursor") : path.join(repoRoot, ".cursor");
        rmIfExists(path.join(base, "plugins", "code-agents-context-sync"));
        for (const s of SKILL_NAMES) {
          rmIfExists(path.join(base, "skills", s));
          rmIfExists(path.join(base, "commands", `${s}.md`));
        }
        if (scope === "project") {
          rmIfExists(path.join(base, "rules", "project-memory.mdc"));
        }
        if (removeMcpJson(path.join(base, "mcp.json"), "mcpServers", dryRun)) {
          removedPaths.push(`${path.join(base, "mcp.json")} (ctx entry)`);
        }
        if (removeHooksJson(path.join(base, "hooks.json"), dryRun)) {
          removedPaths.push(`${path.join(base, "hooks.json")} (ctxsync hooks)`);
        }
        break;
      }
      case "copilot": {
        rmIfExists(path.join(repoRoot, ".github", "hooks", "scripts"));
        rmIfExists(path.join(repoRoot, ".github", "hooks", "ctxsync.json"));
        for (const s of SKILL_NAMES) {
          rmIfExists(path.join(repoRoot, ".github", "skills", s));
          rmIfExists(path.join(repoRoot, ".github", "prompts", `${s}.prompt.md`));
        }
        rmIfExists(
          path.join(repoRoot, ".github", "instructions", "project-memory.instructions.md"),
        );
        if (removeMcpJson(path.join(repoRoot, ".vscode", "mcp.json"), "servers", dryRun)) {
          removedPaths.push(`${path.join(repoRoot, ".vscode", "mcp.json")} (ctx entry)`);
        }
        break;
      }
      case "windsurf": {
        if (scope === "global") {
          const base = path.join(homeDir, ".codeium", "windsurf");
          rmIfExists(path.join(base, "plugins", "code-agents-context-sync"));
          if (removeMcpJson(path.join(base, "mcp_config.json"), "mcpServers", dryRun)) {
            removedPaths.push(`${path.join(base, "mcp_config.json")} (ctx entry)`);
          }
          if (removeHooksJson(path.join(base, "hooks.json"), dryRun)) {
            removedPaths.push(`${path.join(base, "hooks.json")} (ctxsync hooks)`);
          }
        } else {
          const base = path.join(repoRoot, ".windsurf");
          rmIfExists(path.join(base, "hooks", "ctxsync"));
          for (const s of SKILL_NAMES) rmIfExists(path.join(base, "workflows", `${s}.md`));
          rmIfExists(path.join(base, "rules", "project-memory.md"));
          if (removeHooksJson(path.join(base, "hooks.json"), dryRun)) {
            removedPaths.push(`${path.join(base, "hooks.json")} (ctxsync hooks)`);
          }
        }
        break;
      }
    }
  }

  return { dryRun, removedPaths };
}
