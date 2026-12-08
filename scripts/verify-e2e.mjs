#!/usr/bin/env node
/**
 * Config-driven End-to-End Verification for all 7 harnesses:
 *   Antigravity, Claude Code, Codex, Grok Build, Cursor, GitHub Copilot, Windsurf.
 *
 * Installs all harnesses into an isolated sandbox HOME + sample git repo,
 * reads every installed MCP and hook config file, and actually spawns the exact
 * commands recorded in those configs to verify real JSON-RPC MCP handshakes
 * and real hook guard/auto-sync behavior.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_BIN = path.join(REPO_ROOT, "dist", "cli.mjs");

function runCmd(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 15000,
    ...opts,
  });
}

function runShell(command, opts = {}) {
  return spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    timeout: 15000,
    ...opts,
  });
}

function testMcpServer(label, command, args, repoDir) {
  const requests = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "context_status", arguments: { workspacePath: repoDir } },
    }),
  ].join("\n") + "\n";

  const res = runCmd(command, args, { input: requests, cwd: repoDir });
  assert.equal(res.status, 0, `[${label}] MCP exited ${res.status}: ${res.stderr}`);
  const lines = res.stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 3, `[${label}] Expected 3 JSON-RPC responses, got ${lines.length}`);
  const tools = lines[1].result.tools;
  assert.equal(tools.length, 8, `[${label}] Expected 8 MCP tools, got ${tools.length}`);
  const statusText = lines[2].result.content[0].text;
  const statusJson = JSON.parse(statusText);
  assert.equal(statusJson.contextFound, true, `[${label}] context_status should find .ctxsync_context/`);
}

function parseTomlMcp(tomlPath) {
  const text = fs.readFileSync(tomlPath, "utf8");
  const idx = text.indexOf("[mcp_servers.ctx]");
  assert.notEqual(idx, -1, `Missing [mcp_servers.ctx] in ${tomlPath}`);
  const slice = text.slice(idx);
  const cmdMatch = slice.match(/command\s*=\s*"([^"]+)"/);
  const argsMatch = slice.match(/args\s*=\s*(\[[^\]]+\])/);
  assert.ok(cmdMatch && argsMatch, `Could not parse command/args in ${tomlPath}`);
  return { command: cmdMatch[1], args: JSON.parse(argsMatch[1]) };
}

function main() {
  if (!fs.existsSync(CLI_BIN)) {
    console.error("dist/cli.mjs not found. Run `npm run build` first.");
    process.exit(1);
  }

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ctxsync-e2e-"));
  const home = path.join(sandbox, "home");
  const repo = path.join(sandbox, "repo");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const results = [];
  const record = (harness, check, ok, detail = "") => {
    results.push({ harness, check, ok, detail });
    const icon = ok ? "✔" : "✖";
    console.log(`  ${icon} [${harness.padEnd(11)}] ${check}${detail ? ` — ${detail}` : ""}`);
  };

  try {
    // 1. Create sample repo with .ctxsync_context/ targeting ALL 7 harnesses
    runCmd("git", ["init", "-q"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".ctxsync_context", "rules"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".ctxsync_context", "skills", "deploy-staging"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".ctxsync_context", "memory"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".ctxsync_context", "overrides"), { recursive: true });

    fs.writeFileSync(
      path.join(repo, ".ctxsync_context", "context.json"),
      JSON.stringify(
        {
          targets: [
            "antigravity",
            "cursor",
            "claude",
            "copilot",
            "agents-md",
            "windsurf",
            "codex",
            "grok",
          ],
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(repo, ".ctxsync_context", "AGENTS.md"),
      "# E2E Test Repo\n\nAlways run tests before committing.\n",
    );
    fs.writeFileSync(
      path.join(repo, ".ctxsync_context", "rules", "api.md"),
      '---\nid: api\nactivation: files\nfiles: ["src/api/**"]\n---\n\nValidate all inputs (v1).\n',
    );
    fs.writeFileSync(
      path.join(repo, ".ctxsync_context", "skills", "deploy-staging", "SKILL.md"),
      "---\nname: deploy-staging\ndescription: Deploy to staging safely\n---\n\nRun staging deploy.\n",
    );
    fs.writeFileSync(
      path.join(repo, ".ctxsync_context", "memory", "handoff.md"),
      "# Handoff\n\n## Goal\nVerify all 7 harnesses E2E.\n",
    );
    fs.writeFileSync(
      path.join(repo, ".ctxsync_context", "overrides", "grok.md"),
      "Use `grok inspect` to verify loaded context.\n",
    );

    const syncRes = runCmd(process.execPath, [CLI_BIN, "sync", "--yes", "--cwd", repo]);
    assert.equal(syncRes.status, 0, `sync failed: ${syncRes.stderr}`);

    // 2. Install ALL 7 harnesses into sandbox home + repo
    const instRes = runCmd(process.execPath, [
      CLI_BIN,
      "install",
      "all",
      "--cwd",
      repo,
      "--home",
      home,
    ]);
    assert.equal(instRes.status, 0, `install all failed: ${instRes.stderr}`);

    console.log("Running config-driven E2E verification across all 7 harnesses:\n");

    // --- ANTIGRAVITY ---
    {
      const root = path.join(home, ".gemini", "config", "plugins", "code-agents-context-sync");
      const mcp = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8")).mcpServers.ctx;
      const args = mcp.args.map((a) => a.replace("${PLUGIN_ROOT}", root));
      testMcpServer("antigravity", mcp.command, args, repo);
      record("antigravity", "MCP server handshake + 8 tools", true);

      const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks.json"), "utf8"))["context-sync"];
      const guardCmd = hooks.PreToolUse[0].hooks[0].command;
      const deny = runShell(guardCmd, {
        cwd: root,
        input: JSON.stringify({
          workspacePaths: [repo],
          toolCall: { args: { TargetFile: path.join(repo, "CLAUDE.md") } },
        }),
      });
      assert.equal(JSON.parse(deny.stdout).decision, "deny");
      record("antigravity", "PreToolUse guard blocks generated file", true);
    }

    // --- CLAUDE CODE ---
    {
      const root = path.join(home, ".claude", "plugins", "code-agents-context-sync");
      const mcp = JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8")).mcpServers.ctx;
      const args = mcp.args.map((a) => a.replace("${CLAUDE_PLUGIN_ROOT}", root));
      testMcpServer("claude", mcp.command, args, repo);
      record("claude", "MCP server handshake + 8 tools", true);

      const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks", "hooks.json"), "utf8")).hooks;
      const guardCmd = hooks.PreToolUse[0].hooks[0].command.replace("${CLAUDE_PLUGIN_ROOT}", root);
      const deny = runShell(guardCmd, {
        cwd: repo,
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_input: { file_path: path.join(repo, "CLAUDE.md") },
        }),
      });
      assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
      record("claude", "PreToolUse guard blocks generated file", true);
    }

    // --- CODEX ---
    {
      const mcp = parseTomlMcp(path.join(home, ".codex", "config.toml"));
      testMcpServer("codex", mcp.command, mcp.args, repo);
      record("codex", "MCP server handshake (config.toml) + 8 tools", true);

      const hooks = JSON.parse(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8")).hooks;
      const guardCmd = hooks.PreToolUse[0].hooks[0].command;
      const deny = runShell(guardCmd, {
        cwd: repo,
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_input: { file_path: path.join(repo, "AGENTS.override.md") },
        }),
      });
      assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
      record("codex", "PreToolUse guard blocks generated file", true);
    }

    // --- GROK BUILD ---
    {
      const mcp = parseTomlMcp(path.join(home, ".grok", "config.toml"));
      testMcpServer("grok", mcp.command, mcp.args, repo);
      record("grok", "MCP server handshake (config.toml) + 8 tools", true);

      const hooks = JSON.parse(fs.readFileSync(path.join(home, ".grok", "hooks", "hooks.json"), "utf8")).hooks;
      const guardCmd = hooks.PreToolUse[0].hooks[0].command;
      const deny = runShell(guardCmd, {
        cwd: repo,
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_input: { file_path: path.join(repo, ".grok/rules/ctx-grok.md") },
        }),
      });
      assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
      record("grok", "PreToolUse guard blocks generated .grok/rules/ctx-grok.md", true);
    }

    // --- CURSOR ---
    {
      const mcp = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.ctx;
      testMcpServer("cursor", mcp.command, mcp.args, repo);
      record("cursor", "MCP server handshake + 8 tools", true);

      const hooks = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "hooks.json"), "utf8")).hooks;
      const guardCmd = hooks.preToolUse[0].command;
      const deny = runShell(guardCmd, {
        cwd: repo,
        input: JSON.stringify({
          workspace_roots: [repo],
          file_path: path.join(repo, ".cursor/rules/api.mdc"),
        }),
      });
      assert.equal(JSON.parse(deny.stdout).decision, "deny");
      record("cursor", "preToolUse guard blocks generated .cursor/rules/api.mdc", true);
    }

    // --- GITHUB COPILOT / VS CODE ---
    {
      const mcp = JSON.parse(fs.readFileSync(path.join(repo, ".vscode", "mcp.json"), "utf8")).servers.ctx;
      const args = mcp.args.map((a) => a.replace("${workspaceFolder}", repo));
      testMcpServer("copilot", mcp.command, args, repo);
      record("copilot", "MCP server handshake (.vscode/mcp.json) + 8 tools", true);

      const hooks = JSON.parse(
        fs.readFileSync(path.join(repo, ".github", "hooks", "ctxsync.json"), "utf8"),
      ).hooks;
      const guardCmd = hooks.preToolUse[0].bash;
      const deny = runShell(guardCmd, {
        cwd: repo,
        input: JSON.stringify({
          cwd: repo,
          file_path: path.join(repo, ".github/instructions/api.instructions.md"),
        }),
      });
      assert.equal(JSON.parse(deny.stdout).decision, "deny");
      record("copilot", "preToolUse guard blocks generated instruction file", true);
    }

    // --- WINDSURF ---
    {
      const base = path.join(home, ".codeium", "windsurf");
      const mcp = JSON.parse(fs.readFileSync(path.join(base, "mcp_config.json"), "utf8")).mcpServers.ctx;
      testMcpServer("windsurf", mcp.command, mcp.args, repo);
      record("windsurf", "MCP server handshake + 8 tools", true);

      const hooks = JSON.parse(fs.readFileSync(path.join(base, "hooks.json"), "utf8")).hooks;
      const guardCmd = hooks.pre_write_code[0].command;
      const deny = runShell(guardCmd, {
        cwd: repo,
        input: JSON.stringify({
          agent_action_name: "pre_write_code",
          tool_info: { file_path: path.join(repo, ".windsurf/rules/api.md") },
        }),
      });
      assert.equal(deny.status, 2, `Windsurf guard should exit 2, got ${deny.status}`);
      record("windsurf", "pre_write_code guard exits 2 on generated file", true);
    }

    // --- AUTO-SYNC ROUNDTRIP VIA POST-EDIT HOOK FOR EVERY HARNESS ---
    const postHookTests = [
      {
        harness: "antigravity",
        cmd: JSON.parse(
          fs.readFileSync(
            path.join(home, ".gemini", "config", "plugins", "code-agents-context-sync", "hooks.json"),
            "utf8",
          ),
        )["context-sync"].PostToolUse[0].hooks[0].command,
        cwd: path.join(home, ".gemini", "config", "plugins", "code-agents-context-sync"),
        payload: { workspacePaths: [repo], toolCall: { args: { Path: path.join(repo, ".ctxsync_context/rules/api.md") } } },
      },
      {
        harness: "claude",
        cmd: JSON.parse(
          fs.readFileSync(
            path.join(home, ".claude", "plugins", "code-agents-context-sync", "hooks", "hooks.json"),
            "utf8",
          ),
        ).hooks.PostToolUse[0].hooks[0].command.replace(
          "${CLAUDE_PLUGIN_ROOT}",
          path.join(home, ".claude", "plugins", "code-agents-context-sync"),
        ),
        cwd: repo,
        payload: { hook_event_name: "PostToolUse", cwd: repo, tool_input: { file_path: path.join(repo, ".ctxsync_context/rules/api.md") } },
      },
      {
        harness: "codex",
        cmd: JSON.parse(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8")).hooks.PostToolUse[0].hooks[0].command,
        cwd: repo,
        payload: { hook_event_name: "PostToolUse", cwd: repo, tool_input: { file_path: path.join(repo, ".ctxsync_context/rules/api.md") } },
      },
      {
        harness: "grok",
        cmd: JSON.parse(fs.readFileSync(path.join(home, ".grok", "hooks", "hooks.json"), "utf8")).hooks.PostToolUse[0].hooks[0].command,
        cwd: repo,
        payload: { hook_event_name: "PostToolUse", cwd: repo, tool_input: { file_path: path.join(repo, ".ctxsync_context/rules/api.md") } },
      },
      {
        harness: "cursor",
        cmd: JSON.parse(fs.readFileSync(path.join(home, ".cursor", "hooks.json"), "utf8")).hooks.afterFileEdit[0].command,
        cwd: repo,
        payload: { workspace_roots: [repo], file_path: path.join(repo, ".ctxsync_context/rules/api.md") },
      },
      {
        harness: "copilot",
        cmd: JSON.parse(fs.readFileSync(path.join(repo, ".github", "hooks", "ctxsync.json"), "utf8")).hooks.postToolUse[0].bash,
        cwd: repo,
        payload: { cwd: repo, file_path: path.join(repo, ".ctxsync_context/rules/api.md") },
      },
      {
        harness: "windsurf",
        cmd: JSON.parse(fs.readFileSync(path.join(home, ".codeium", "windsurf", "hooks.json"), "utf8")).hooks.post_write_code[0].command,
        cwd: repo,
        payload: { agent_action_name: "post_write_code", tool_info: { file_path: path.join(repo, ".ctxsync_context/rules/api.md") } },
      },
    ];

    let version = 2;
    for (const t of postHookTests) {
      const marker = `(v${version++})`;
      fs.writeFileSync(
        path.join(repo, ".ctxsync_context", "rules", "api.md"),
        `---\nid: api\nactivation: files\nfiles: ["src/api/**"]\n---\n\nValidate all inputs ${marker}.\n`,
      );
      const postRes = runShell(t.cmd, { cwd: t.cwd, input: JSON.stringify(t.payload) });
      assert.equal(postRes.status, 0, `[${t.harness}] post-edit hook exited ${postRes.status}`);
      assert.ok(
        fs.readFileSync(path.join(repo, ".cursor/rules/api.mdc"), "utf8").includes(marker),
        `[${t.harness}] post-edit hook should propagate ${marker} to .cursor/rules/api.mdc`,
      );
      assert.ok(
        fs.readFileSync(path.join(repo, ".grok/context/api.md"), "utf8").includes(marker),
        `[${t.harness}] post-edit hook should propagate ${marker} to .grok/context/api.md`,
      );
      record(t.harness, `post-edit hook auto-syncs .ctxsync_context/ edits (${marker})`, true);
    }

    console.log(`\nAll ${results.length} config-driven E2E checks passed across all 7 harnesses!`);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

main();
