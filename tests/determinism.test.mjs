import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadContextModel, renderAllAdapters, syncRepo } from "../dist/index.mjs";
import { createTempRepo, writeFiles } from "./helpers.mjs";

describe("Determinism (N1)", () => {
  it("CRLF sources produce LF-only outputs with a single trailing newline", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/AGENTS.md": "# Title\r\n\r\nLine 1\r\nLine 2\r\n\r\n",
        ".ctxsync_context/rules/z-last.md":
          "---\r\nid: z-last\r\nactivation: always\r\n---\r\n\r\nRule Z\r\n",
        ".ctxsync_context/rules/a-first.md":
          "---\r\nid: a-first\r\nactivation: always\r\n---\r\n\r\nRule A\r\n",
      });

      const rendered = renderAllAdapters(loadContextModel(dir));
      for (const file of rendered) {
        if (typeof file.content === "string") {
          assert.ok(!file.content.includes("\r"), `${file.path} contains CR`);
          assert.ok(file.content.endsWith("\n"), `${file.path} missing trailing LF`);
          assert.ok(!file.content.endsWith("\n\n"), `${file.path} has double trailing LF`);
        }
      }

      // Verify deterministic ASCII ordering in AGENTS.md (a-first before z-last)
      const agentsMd = rendered.find((f) => f.path === "AGENTS.md").content;
      assert.ok(agentsMd.indexOf("Rule A") < agentsMd.indexOf("Rule Z"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("running sync twice in a row performs zero writes on the second run", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/AGENTS.md": "# Project\n",
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\nfiles: ["src/api/**"]\n---\n\nUse strict JSON responses.\n',
        ".ctxsync_context/rules/auto-rule.md":
          "---\nid: auto-rule\nactivation: auto\ndescription: When adding endpoints\n---\n\nDocument OpenAPI schemas.\n",
      });

      const first = syncRepo(dir);
      assert.ok(first.written.length > 0);

      const lockBefore = fs.readFileSync(
        path.join(dir, ".ctxsync_context/.sync-lock.json"),
        "utf8",
      );

      const second = syncRepo(dir);
      assert.equal(second.written.length, 0);
      assert.equal(second.deleted.length, 0);
      assert.equal(second.skippedConflicts.length, 0);
      assert.equal(second.skippedForeign.length, 0);

      const lockAfter = fs.readFileSync(
        path.join(dir, ".ctxsync_context/.sync-lock.json"),
        "utf8",
      );
      assert.equal(lockAfter, lockBefore);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("identical source produces identical bytes regardless of insertion order and contains no dates", () => {
    const dir1 = createTempRepo();
    const dir2 = createTempRepo();
    try {
      const cfg = JSON.stringify({
        targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
      });
      const rA = "---\nid: alpha\nactivation: files\nfiles: ['src/a/**']\n---\n\nAlpha\n";
      const rB = "---\nid: beta\nactivation: auto\ndescription: Beta work\n---\n\nBeta\n";

      writeFiles(dir1, {
        ".ctxsync_context/context.json": cfg,
        ".ctxsync_context/rules/alpha.md": rA,
        ".ctxsync_context/rules/beta.md": rB,
      });
      writeFiles(dir2, {
        ".ctxsync_context/context.json": cfg,
        ".ctxsync_context/rules/beta.md": rB,
        ".ctxsync_context/rules/alpha.md": rA,
      });

      const out1 = renderAllAdapters(loadContextModel(dir1));
      const out2 = renderAllAdapters(loadContextModel(dir2));
      assert.deepEqual(out1, out2);

      // No embedded current timestamp in rendered rule outputs
      const year = String(new Date().getUTCFullYear());
      for (const f of out1) {
        assert.ok(!String(f.content).includes(`${year}-`));
      }
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });
});
