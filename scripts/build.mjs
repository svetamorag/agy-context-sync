import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const PLUGIN_SRC = path.join(ROOT, "plugin");
const PLUGIN_DIST = path.join(DIST, "code-agents-context-sync");

const args = new Set(process.argv.slice(2));
const pluginOnly = args.has("--plugin-only");
const createArchive = args.has("--archive");

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === ".DS_Store") continue;
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content.endsWith("\n") ? content : `${content}\n`, "utf8");
}

function readSkillEntries() {
  const skillsDir = path.join(PLUGIN_SRC, "skills");
  const entries = [];
  for (const name of fs.readdirSync(skillsDir).sort()) {
    const skillMd = path.join(skillsDir, name, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    const raw = fs.readFileSync(skillMd, "utf8");
    const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    let description = `Run /${name} via Code Agents Context Sync`;
    let body = raw;
    if (match) {
      const descLine = match[1].split("\n").find((l) => l.startsWith("description:"));
      if (descLine) {
        description = descLine.slice("description:".length).trim().replace(/^["']|["']$/g, "");
      }
      body = match[2].trim();
    }
    entries.push({ name, description, raw, body });
  }
  return entries;
}

function readProjectMemoryBody() {
  const rulePath = path.join(PLUGIN_SRC, "rules", "project-memory.md");
  const raw = fs.readFileSync(rulePath, "utf8");
  const match = raw.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/);
  return (match ? match[1] : raw).trim();
}

function copyScripts(destScriptsDir, bundledCtxSyncPath) {
  copyRecursive(path.join(PLUGIN_SRC, "scripts"), destScriptsDir);
  const targetBundle = path.join(destScriptsDir, "ctxsync.mjs");
  fs.copyFileSync(bundledCtxSyncPath, targetBundle);
  fs.chmodSync(targetBundle, 0o755);
}

function buildClaudeCodePlugin(pkg, bundledCtxSyncPath) {
  const out = path.join(DIST, "claude-code-plugin");
  fs.rmSync(out, { recursive: true, force: true });

  writeJson(path.join(out, ".claude-plugin", "plugin.json"), {
    name: "code-agents-context-sync",
    displayName: "Code Agents Context Sync",
    version: pkg.version,
    description:
      "One source (.ctxsync_context/) for rules, skills, and project memory synced to Claude Code, Antigravity, Cursor, Codex, Grok Build, Copilot, and Windsurf.",
    author: { name: "Sveta Morag", url: "https://github.com/svetamorag" },
    repository: "https://github.com/svetamorag/ctxsync-context-sync",
    license: "MIT",
    mcpServers: "./.mcp.json",
    hooks: "./hooks/hooks.json",
  });

  const iconSrc = path.join(PLUGIN_SRC, "assets", "icon.png");
  if (fs.existsSync(iconSrc)) {
    fs.copyFileSync(iconSrc, path.join(out, ".claude-plugin", "icon.png"));
  }

  writeJson(path.join(out, ".mcp.json"), {
    mcpServers: {
      ctx: {
        command: "node",
        args: ["${CLAUDE_PLUGIN_ROOT}/scripts/ctxsync.mjs", "mcp"],
      },
    },
  });

  writeJson(path.join(out, "hooks", "hooks.json"), {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/on-session-start.mjs" --harness claude',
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
              command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/guard-generated.mjs" --harness claude',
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
              command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/on-source-change.mjs" --harness claude',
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
              command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/on-stop.mjs" --harness claude',
              timeout: 3,
            },
          ],
        },
      ],
    },
  });

  copyRecursive(path.join(PLUGIN_SRC, "skills"), path.join(out, "skills"));
  copyScripts(path.join(out, "scripts"), bundledCtxSyncPath);
  writeText(
    path.join(out, "README.md"),
    `# Code Agents Context Sync — Claude Code Plugin

Keep one plain-Markdown source of truth (\`.ctxsync_context/\`) for repository coding rules, Agent Skills, and project memory, and compile it deterministically into \`CLAUDE.md\`, \`.claude/rules/\`, \`AGENTS.md\`, \`.agents/\`, \`.cursor/rules/\`, \`.grok/\`, and \`.github/\` without drift.

## What Is Included

- **MCP server (\`ctx\`)**: Exposes 8 local stdio tools (\`context_status\`, \`context_sync\`, \`context_export\`, \`rules_add\`, \`rules_explain\`, \`memory_add_decision\`, \`memory_handoff\`, \`memory_search\`).
- **Skills / slash commands**: \`/handoff\`, \`/remember\`, \`/sync-context\`, and \`/export-context\`.
- **Lifecycle hooks**: \`SessionStart\` injects recent handoff notes, \`PreToolUse\` blocks accidental edits to generated files, \`PostToolUse\` auto-syncs targets when \`.ctxsync_context/\` changes, and optional \`Stop\` reminds you to update \`handoff.md\`.

## Setup & Usage

Requires Node.js >= 20 on \`PATH\`. Load directly with:

\`\`\`bash
claude --plugin-dir ~/.claude/plugins/code-agents-context-sync
\`\`\`

Or install automatically via \`npx ctxsync install claude\` (global) or \`npx ctxsync install claude --project\` (repo-local).
`,
  );
  return out;
}

function buildCodexPlugin(pkg, bundledCtxSyncPath) {
  const out = path.join(DIST, "codex-plugin");
  fs.rmSync(out, { recursive: true, force: true });

  writeJson(path.join(out, "plugin.json"), {
    name: "code-agents-context-sync",
    displayName: "Code Agents Context Sync",
    version: pkg.version,
    description:
      "One source (.ctxsync_context/) for rules, skills, and project memory synced to Codex, Antigravity, Claude Code, Cursor, Copilot, and Windsurf.",
    skills: "skills",
    mcpServers: "mcp.json",
    hooks: "hooks/hooks.json",
  });

  writeJson(path.join(out, "mcp.json"), {
    mcpServers: {
      ctx: {
        command: "node",
        args: ["./scripts/ctxsync.mjs", "mcp"],
      },
    },
  });

  writeText(
    path.join(out, "config.toml.snippet"),
    [
      "# Add to ~/.codex/config.toml (or run `ctxsync install codex`)",
      "[features]",
      "hooks = true",
      "",
      "[mcp_servers.ctx]",
      'command = "node"',
      'args = ["~/.codex/plugins/code-agents-context-sync/scripts/ctxsync.mjs", "mcp"]',
    ].join("\n"),
  );

  writeJson(path.join(out, "hooks", "hooks.json"), {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: "node ./scripts/on-session-start.mjs --harness codex",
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
              command: "node ./scripts/guard-generated.mjs --harness codex",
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
              command: "node ./scripts/on-source-change.mjs --harness codex",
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
              command: "node ./scripts/on-stop.mjs --harness codex",
              timeout: 3,
            },
          ],
        },
      ],
    },
  });

  copyRecursive(path.join(PLUGIN_SRC, "skills"), path.join(out, "skills"));
  copyScripts(path.join(out, "scripts"), bundledCtxSyncPath);
  writeText(
    path.join(out, "README.md"),
    `# Code Agents Context Sync — OpenAI Codex CLI Plugin\n\nInstall automatically via \`ctxsync install codex\` (global \`~/.codex/\`) or \`ctxsync install codex --project\`.\n`,
  );
  return out;
}

function buildGrokPlugin(pkg, bundledCtxSyncPath) {
  const out = path.join(DIST, "grok-plugin");
  fs.rmSync(out, { recursive: true, force: true });

  writeJson(path.join(out, "plugin.json"), {
    name: "code-agents-context-sync",
    displayName: "Code Agents Context Sync",
    version: pkg.version,
    description:
      "One source (.ctxsync_context/) for rules, skills, and project memory synced to Grok Build, Antigravity, Claude Code, Codex, Cursor, Copilot, and Windsurf.",
    skills: "skills",
    mcpServers: "mcp.json",
    hooks: "hooks/hooks.json",
  });

  writeJson(path.join(out, "mcp.json"), {
    mcpServers: {
      ctx: {
        command: "node",
        args: ["./scripts/ctxsync.mjs", "mcp"],
      },
    },
  });

  writeText(
    path.join(out, "config.toml.snippet"),
    [
      "# Add to ~/.grok/config.toml or .grok/config.toml (or run `ctxsync install grok`)",
      "[mcp_servers.ctx]",
      'command = "node"',
      'args = ["~/.grok/plugins/code-agents-context-sync/scripts/ctxsync.mjs", "mcp"]',
    ].join("\n"),
  );

  writeJson(path.join(out, "hooks", "hooks.json"), {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: "node ./scripts/on-session-start.mjs --harness grok",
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
              command: "node ./scripts/guard-generated.mjs --harness grok",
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
              command: "node ./scripts/on-source-change.mjs --harness grok",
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
              command: "node ./scripts/on-stop.mjs --harness grok",
              timeout: 3,
            },
          ],
        },
      ],
    },
  });

  copyRecursive(path.join(PLUGIN_SRC, "skills"), path.join(out, "skills"));
  copyScripts(path.join(out, "scripts"), bundledCtxSyncPath);
  writeText(
    path.join(out, "README.md"),
    `# Code Agents Context Sync — xAI Grok Build Plugin\n\nInstall automatically via \`ctxsync install grok\` (global \`~/.grok/\`) or \`ctxsync install grok --project\` (\`.grok/\`).\n`,
  );
  return out;
}

function buildCursorPlugin(pkg, bundledCtxSyncPath, skills, memoryRuleBody) {
  const out = path.join(DIST, "cursor-plugin");
  fs.rmSync(out, { recursive: true, force: true });

  writeJson(path.join(out, ".cursor-plugin", "plugin.json"), {
    name: "code-agents-context-sync",
    displayName: "Code Agents Context Sync",
    version: pkg.version,
    description:
      "One source (.ctxsync_context/) for rules, skills, and project memory synced to Cursor, Antigravity, Claude Code, Codex, Copilot, and Windsurf.",
    mcpServers: "mcp.json",
    hooks: "hooks/hooks.json",
    skills: "skills",
    commands: "commands",
  });

  writeJson(path.join(out, "mcp.json"), {
    mcpServers: {
      ctx: {
        command: "node",
        args: ["./scripts/ctxsync.mjs", "mcp"],
      },
    },
  });

  writeJson(path.join(out, "hooks", "hooks.json"), {
    version: 1,
    hooks: {
      sessionStart: [{ command: "node ./scripts/on-session-start.mjs --harness cursor" }],
      preToolUse: [{ command: "node ./scripts/guard-generated.mjs --harness cursor" }],
      afterFileEdit: [{ command: "node ./scripts/on-source-change.mjs --harness cursor" }],
      stop: [{ command: "node ./scripts/on-stop.mjs --harness cursor" }],
    },
  });

  copyRecursive(path.join(PLUGIN_SRC, "skills"), path.join(out, "skills"));
  for (const skill of skills) {
    writeText(
      path.join(out, "commands", `${skill.name}.md`),
      `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`,
    );
  }
  writeText(
    path.join(out, "rules", "project-memory.mdc"),
    `---\ndescription: Check project decisions before making architectural choices, modifying data models, or selecting new libraries.\nalwaysApply: false\n---\n\n${memoryRuleBody}\n`,
  );

  copyScripts(path.join(out, "scripts"), bundledCtxSyncPath);
  writeText(
    path.join(out, "README.md"),
    `# Code Agents Context Sync — Cursor Plugin\n\nInstall automatically via \`ctxsync install cursor\` (global \`~/.cursor/\`) or \`ctxsync install cursor --project\`.\n`,
  );
  return out;
}

function buildCopilotBundle(bundledCtxSyncPath, skills, memoryRuleBody) {
  const out = path.join(DIST, "copilot-bundle");
  fs.rmSync(out, { recursive: true, force: true });

  writeJson(path.join(out, ".vscode", "mcp.json"), {
    servers: {
      ctx: {
        type: "stdio",
        command: "node",
        args: ["${workspaceFolder}/.github/hooks/scripts/ctxsync.mjs", "mcp"],
      },
    },
  });

  writeJson(path.join(out, ".github", "hooks", "ctxsync.json"), {
    version: 1,
    hooks: {
      sessionStart: [
        {
          type: "command",
          bash: "node .github/hooks/scripts/on-session-start.mjs --harness copilot",
          timeoutSec: 5,
        },
      ],
      preToolUse: [
        {
          type: "command",
          bash: "node .github/hooks/scripts/guard-generated.mjs --harness copilot",
          timeoutSec: 3,
        },
      ],
      postToolUse: [
        {
          type: "command",
          bash: "node .github/hooks/scripts/on-source-change.mjs --harness copilot",
          timeoutSec: 5,
        },
      ],
    },
  });

  copyRecursive(path.join(PLUGIN_SRC, "skills"), path.join(out, ".github", "skills"));
  for (const skill of skills) {
    writeText(
      path.join(out, ".github", "prompts", `${skill.name}.prompt.md`),
      `---\nmode: agent\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`,
    );
  }
  writeText(
    path.join(out, ".github", "instructions", "project-memory.instructions.md"),
    `---\napplyTo: "**"\n---\n\n${memoryRuleBody}\n`,
  );

  copyScripts(path.join(out, ".github", "hooks", "scripts"), bundledCtxSyncPath);
  writeText(
    path.join(out, "README.md"),
    `# Code Agents Context Sync — GitHub Copilot / VS Code Bundle\n\nInstall into a repository via \`ctxsync install copilot\`.\n`,
  );
  return out;
}

function buildWindsurfBundle(bundledCtxSyncPath, skills, memoryRuleBody) {
  const out = path.join(DIST, "windsurf-bundle");
  fs.rmSync(out, { recursive: true, force: true });

  writeJson(path.join(out, "mcp_config.json"), {
    mcpServers: {
      ctx: {
        command: "node",
        args: ["./scripts/ctxsync.mjs", "mcp"],
      },
    },
  });

  writeJson(path.join(out, "hooks.json"), {
    hooks: {
      pre_write_code: [
        {
          command: "node ./scripts/guard-generated.mjs --harness windsurf",
          show_output: true,
        },
      ],
      post_write_code: [
        {
          command: "node ./scripts/on-source-change.mjs --harness windsurf",
          show_output: false,
        },
      ],
    },
  });

  for (const skill of skills) {
    writeText(
      path.join(out, "workflows", `${skill.name}.md`),
      `---\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`,
    );
  }
  writeText(
    path.join(out, "rules", "project-memory.md"),
    `---\ntrigger: model_decision\ndescription: Check project decisions before making architectural choices, modifying data models, or selecting new libraries.\n---\n\n${memoryRuleBody}\n`,
  );

  copyScripts(path.join(out, "scripts"), bundledCtxSyncPath);
  writeText(
    path.join(out, "README.md"),
    `# Code Agents Context Sync — Windsurf Cascade Bundle\n\nInstall automatically via \`ctxsync install windsurf\` (global) or \`ctxsync install windsurf --project\`.\n`,
  );
  return out;
}

async function build() {
  fs.mkdirSync(DIST, { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

  const commonEsbuild = {
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    sourcemap: false,
    legalComments: "none",
    charset: "utf8",
  };

  if (!pluginOnly) {
    // 1. npm package library bundle
    await esbuild.build({
      ...commonEsbuild,
      entryPoints: [path.join(ROOT, "src", "index.ts")],
      outfile: path.join(DIST, "index.mjs"),
    });

    // 2. npm CLI binary bundle
    await esbuild.build({
      ...commonEsbuild,
      entryPoints: [path.join(ROOT, "src", "cli-bin.ts")],
      outfile: path.join(DIST, "cli.mjs"),
      banner: { js: "#!/usr/bin/env node" },
    });
    fs.chmodSync(path.join(DIST, "cli.mjs"), 0o755);

    // 2b. TypeScript declaration files for npm consumers (invoke via process.execPath so Windows never needs .cmd shell)
    const tscJs = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
    if (fs.existsSync(tscJs)) {
      execFileSync(process.execPath, [tscJs, "--emitDeclarationOnly"], {
        cwd: ROOT,
        stdio: "inherit",
      });
    }
  }

  // 3. Native Antigravity plugin directory (dist/code-agents-context-sync/)
  fs.rmSync(PLUGIN_DIST, { recursive: true, force: true });
  copyRecursive(PLUGIN_SRC, PLUGIN_DIST);

  // Bundle engine + CLI + MCP as a single self-contained file inside plugin/scripts/ctxsync.mjs
  const bundledCtxSyncPath = path.join(PLUGIN_DIST, "scripts", "ctxsync.mjs");
  await esbuild.build({
    ...commonEsbuild,
    entryPoints: [path.join(ROOT, "src", "bundle-entry.ts")],
    outfile: bundledCtxSyncPath,
    banner: { js: "#!/usr/bin/env node" },
    minifySyntax: true,
  });
  fs.chmodSync(bundledCtxSyncPath, 0o755);

  // 4. Native plugin bundles for Claude Code, Codex, Cursor, Copilot, and Windsurf
  const skills = readSkillEntries();
  const memoryRuleBody = readProjectMemoryBody();
  const builtBundles = [
    PLUGIN_DIST,
    buildClaudeCodePlugin(pkg, bundledCtxSyncPath),
    buildCodexPlugin(pkg, bundledCtxSyncPath),
    buildGrokPlugin(pkg, bundledCtxSyncPath),
    buildCursorPlugin(pkg, bundledCtxSyncPath, skills, memoryRuleBody),
    buildCopilotBundle(bundledCtxSyncPath, skills, memoryRuleBody),
    buildWindsurfBundle(bundledCtxSyncPath, skills, memoryRuleBody),
  ];

  console.log(`Built ctxsync & ${builtBundles.length} harness plugin bundles:`);
  for (const b of builtBundles) {
    console.log(`  - ${b}`);
  }

  // 5. Optional release archives + SHA-256 checksums
  if (createArchive) {
    for (const bundleDir of builtBundles) {
      const dirName = path.basename(bundleDir);
      const tarName = `${dirName}-v${pkg.version}.tar.gz`;
      const tarPath = path.join(DIST, tarName);
      execFileSync("tar", ["-czf", tarPath, "-C", DIST, dirName]);
      const hash = crypto
        .createHash("sha256")
        .update(fs.readFileSync(tarPath))
        .digest("hex");
      const shaPath = `${tarPath}.sha256`;
      fs.writeFileSync(shaPath, `${hash}  ${tarName}\n`, "utf8");
      console.log(`Release archive -> ${tarPath} (${hash.slice(0, 12)}...)`);
    }
  }
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
