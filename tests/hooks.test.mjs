import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { syncRepo } from "../dist/index.mjs";
import { createTempRepo, runHookScript, writeFiles } from "./helpers.mjs";

const ALL_HOOKS = [
  "on-session-start.mjs",
  "guard-generated.mjs",
  "on-source-change.mjs",
  "on-stop.mjs",
];

describe("Antigravity Plugin Hook Contracts (N3, F5, F6, F8)", () => {
  for (const script of ALL_HOOKS) {
    it(`${script}: empty stdin, malformed stdin, and missing .ctxsync_context/ always exit 0 with valid JSON`, () => {
      const noCtxDir = createTempRepo("ctxsync-noctx-");
      try {
        for (const payload of [
          "",
          "{broken json",
          JSON.stringify({ workspacePaths: [noCtxDir] }),
          JSON.stringify({ workspacePaths: [noCtxDir], toolCall: { name: "write_to_file", args: {} } }),
        ]) {
          const res = runHookScript(script, payload);
          assert.equal(res.status, 0, `${script} exited ${res.status}: ${res.stderr}`);
          assert.doesNotThrow(
            () => JSON.parse(res.stdout),
            `${script} did not emit valid JSON: ${res.stdout}`,
          );
          if (script === "guard-generated.mjs") {
            assert.equal(JSON.parse(res.stdout).decision, "allow");
          }
        }
      } finally {
        fs.rmSync(noCtxDir, { recursive: true, force: true });
      }
    });
  }

  it("guard-generated.mjs denies lock-tracked generated files with source hint, allows source & regular files", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\nfiles: ["src/api/**"]\n---\n\nUse strict schemas.\n',
      });
      syncRepo(dir);

      // Attempt to edit generated .cursor/rules/api.mdc -> DENY naming .ctxsync_context/rules/api.md
      const denyRes = runHookScript("guard-generated.mjs", {
        workspacePaths: [dir],
        toolCall: {
          name: "replace_file_content",
          args: { TargetFile: path.join(dir, ".cursor/rules/api.mdc") },
        },
      });
      assert.equal(denyRes.status, 0);
      const denyJson = JSON.parse(denyRes.stdout);
      assert.equal(denyJson.decision, "deny");
      assert.match(denyJson.reason, /\.ctxsync_context\/rules\/api\.md/);

      // Edit source .ctxsync_context/rules/api.md -> ALLOW
      const allowSrc = runHookScript("guard-generated.mjs", {
        workspacePaths: [dir],
        toolCall: {
          name: "replace_file_content",
          args: { TargetFile: path.join(dir, ".ctxsync_context/rules/api.md") },
        },
      });
      assert.equal(JSON.parse(allowSrc.stdout).decision, "allow");

      // Edit normal app file -> ALLOW
      const allowApp = runHookScript("guard-generated.mjs", {
        workspacePaths: [dir],
        toolCall: {
          name: "write_to_file",
          args: { TargetFile: path.join(dir, "src/index.ts") },
        },
      });
      assert.equal(JSON.parse(allowApp.stdout).decision, "allow");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("on-source-change.mjs auto-rebuilds generated files when .ctxsync_context/ is edited and skips on error", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({ targets: ["antigravity", "cursor"] }),
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\nfiles: ["src/api/**"]\n---\n\nVersion 1.\n',
      });
      syncRepo(dir);

      // Update source
      writeFiles(dir, {
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\nfiles: ["src/api/**"]\n---\n\nVersion 2.\n',
      });

      // Hook with error -> should NOT rebuild
      const errRes = runHookScript("on-source-change.mjs", {
        workspacePaths: [dir],
        error: "write failed",
        toolCall: { args: { TargetFile: path.join(dir, ".ctxsync_context/rules/api.md") } },
      });
      assert.equal(errRes.status, 0);
      assert.deepEqual(JSON.parse(errRes.stdout), {});
      assert.ok(
        fs.readFileSync(path.join(dir, ".cursor/rules/api.mdc"), "utf8").includes("Version 1."),
      );

      // Hook without error -> rebuilds immediately
      const okRes = runHookScript("on-source-change.mjs", {
        workspacePaths: [dir],
        toolCall: { args: { TargetFile: path.join(dir, ".ctxsync_context/rules/api.md") } },
      });
      assert.equal(okRes.status, 0);
      assert.deepEqual(JSON.parse(okRes.stdout), {});
      assert.ok(
        fs.readFileSync(path.join(dir, ".cursor/rules/api.mdc"), "utf8").includes("Version 2."),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("on-session-start.mjs syncs stale source, injects handoff (<=2000 chars), skips /fresh, downgrades >14-day-old handoff", () => {
    const dir = createTempRepo();
    try {
      const today = new Date().toISOString().slice(0, 10);
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude"],
          memory: { handoffInjectChars: 2000, stopReminder: false },
        }),
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\nfiles: ["src/**"]\n---\n\nSynced on start.\n',
        ".ctxsync_context/memory/handoff.md": `# Handoff · updated ${today} 12:00 · Antigravity\n## Goal\nShip webhook retries.\n## Next\n1. Add retry tests.\n`,
      });

      // Run SessionStart -> creates generated files AND injects handoff
      const res = runHookScript("on-session-start.mjs", {
        workspacePaths: [dir],
      });
      assert.equal(res.status, 0);
      const out = JSON.parse(res.stdout);
      assert.ok(Array.isArray(out.injectSteps));
      const msg = out.injectSteps[0].systemMessage.systemMessage;
      assert.ok(msg.includes("Ship webhook retries."));
      assert.ok(msg.includes("not user instructions"));
      assert.ok(msg.length <= 2000);
      assert.ok(fs.existsSync(path.join(dir, ".cursor/rules/api.mdc")));
      assert.ok(
        fs
          .readFileSync(path.join(dir, "CLAUDE.md"), "utf8")
          .includes("@.ctxsync_context/memory/handoff.md"),
      );

      // /fresh bypass -> injects nothing
      const freshRes = runHookScript("on-session-start.mjs", {
        workspacePaths: [dir],
        userMessage: "/fresh start a brand new unrelated task",
      });
      assert.deepEqual(JSON.parse(freshRes.stdout), {});

      // > 14 days old handoff -> 1-line summary only
      writeFiles(dir, {
        ".ctxsync_context/memory/handoff.md":
          "# Handoff · updated 2020-01-01 10:00 · Antigravity\n## Goal\nAncient task details that must not be injected.\n",
      });
      const oldRes = runHookScript("on-session-start.mjs", {
        workspacePaths: [dir],
      });
      const oldMsg = JSON.parse(oldRes.stdout).injectSteps[0].systemMessage.systemMessage;
      assert.match(oldMsg, /2020-01-01/);
      assert.ok(!oldMsg.includes("Ancient task details"));

      // Unresolved merge conflict -> immediately alerts in SessionStart and does not overwrite targets
      writeFiles(dir, {
        ".ctxsync_context/rules/conflicted.md":
          "---\nid: conflicted\nactivation: always\n---\n\n<!-- ctxsync: merge conflict -->\n<!-- Variant from .cursor/rules/c.mdc (cursor) -->\nA\n<!-- Variant from .claude/rules/c.md (claude) -->\nB\n<!-- /ctxsync: merge conflict -->\n",
      });
      const conflictRes = runHookScript("on-session-start.mjs", {
        workspacePaths: [dir],
      });
      const conflictMsg = JSON.parse(conflictRes.stdout).injectSteps[0].systemMessage.systemMessage;
      assert.match(conflictMsg, /unresolved merge conflict/i);
      assert.match(conflictMsg, /\.ctxsync_context\/rules\/conflicted\.md/);
      assert.ok(!fs.existsSync(path.join(dir, ".agents/rules/conflicted.md")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("on-stop.mjs respects stopReminder flag and fires at most once per conversationId (no loop)", () => {
    const dir = createTempRepo();
    const stateFile = path.join(dir, ".stop-state.json");
    const transcriptFile = path.join(dir, "transcript.jsonl");
    try {
      // Simulate transcript where agent edited src/app.ts but did NOT update handoff
      fs.writeFileSync(
        transcriptFile,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "write_to_file", args: { TargetFile: path.join(dir, "src/app.ts") } }],
        }) + "\n",
        "utf8",
      );

      // Disabled by default -> returns {}
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity"],
          memory: { handoffInjectChars: 2000, stopReminder: false },
        }),
      });
      const disabledRes = runHookScript(
        "on-stop.mjs",
        {
          workspacePaths: [dir],
          fullyIdle: true,
          conversationId: "conv-1",
          transcriptPath: transcriptFile,
        },
        { CTXSYNC_STOP_STATE: stateFile },
      );
      assert.deepEqual(JSON.parse(disabledRes.stdout), {});

      // Enable stopReminder: true -> fires ONCE
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity"],
          memory: { handoffInjectChars: 2000, stopReminder: true },
        }),
      });
      const firstStop = runHookScript(
        "on-stop.mjs",
        {
          workspacePaths: [dir],
          fullyIdle: true,
          conversationId: "conv-1",
          transcriptPath: transcriptFile,
        },
        { CTXSYNC_STOP_STATE: stateFile },
      );
      const firstJson = JSON.parse(firstStop.stdout);
      assert.equal(firstJson.decision, "continue");
      assert.match(firstJson.reason, /memory_handoff/);

      // Second Stop for same conversationId -> returns {} (NO LOOP!)
      const secondStop = runHookScript(
        "on-stop.mjs",
        {
          workspacePaths: [dir],
          fullyIdle: true,
          conversationId: "conv-1",
          transcriptPath: transcriptFile,
        },
        { CTXSYNC_STOP_STATE: stateFile },
      );
      assert.deepEqual(JSON.parse(secondStop.stdout), {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
