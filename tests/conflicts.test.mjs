import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  adoptGeneratedFile,
  checkPlanHasDrift,
  computeSyncPlan,
  loadContextModel,
  syncRepo,
} from "../dist/index.mjs";
import { createTempRepo, writeFiles } from "./helpers.mjs";

describe("Conflicts (all 5 Sync Plan decision rows) & adopt", () => {
  it("covers all 5 decision table rows + stale deletion + stale conflict", () => {
    const dir = createTempRepo();
    try {
      // Pre-existing unmanaged file (Row 5: foreign)
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\ndescription: API conventions\nfiles: ["src/api/**"]\n---\n\nOriginal API rule.\n',
        ".ctxsync_context/rules/temp.md":
          '---\nid: temp\nactivation: files\nfiles: ["src/tmp/**"]\n---\n\nTemporary rule.\n',
        ".cursor/rules/api.mdc": "---\nglobs: src/api/**\nalwaysApply: false\n---\n\nPre-existing cursor rule.\n",
      });

      // Row 1 (missing -> create) & Row 5 (foreign -> untouched without --yes)
      const plan1 = computeSyncPlan(loadContextModel(dir));
      assert.equal(
        plan1.items.find((i) => i.path === ".agents/rules/api.md")?.action,
        "create",
      );
      assert.equal(
        plan1.items.find((i) => i.path === ".cursor/rules/api.mdc")?.action,
        "foreign",
      );
      assert.equal(checkPlanHasDrift(plan1), true);

      const resNoYes = syncRepo(dir);
      assert.ok(resNoYes.skippedForeign.includes(".cursor/rules/api.mdc"));
      assert.ok(
        fs
          .readFileSync(path.join(dir, ".cursor/rules/api.mdc"), "utf8")
          .includes("Pre-existing cursor rule."),
      );

      // Confirm overwrite of foreign file with --yes
      const resYes = syncRepo(dir, { yes: true });
      assert.ok(resYes.written.includes(".cursor/rules/api.mdc"));

      // Row 2: Disk matches render -> unchanged, --check passes
      const plan2 = computeSyncPlan(loadContextModel(dir));
      assert.equal(checkPlanHasDrift(plan2), false);
      assert.equal(plan2.counts.unchanged, plan2.items.length);

      // Row 3: Source changed (disk == lock, render != lock) -> update
      writeFiles(dir, {
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\ndescription: API conventions\nfiles: ["src/api/**"]\n---\n\nUpdated API rule from source.\n',
      });
      const plan3 = computeSyncPlan(loadContextModel(dir));
      assert.equal(
        plan3.items.find((i) => i.path === ".cursor/rules/api.mdc")?.action,
        "update",
      );
      assert.equal(checkPlanHasDrift(plan3), true);
      syncRepo(dir);

      // Row 4: Manual edit in generated file (disk != lock && disk != render) -> conflict
      const cursorPath = path.join(dir, ".cursor/rules/api.mdc");
      fs.writeFileSync(
        cursorPath,
        fs.readFileSync(cursorPath, "utf8") + "\n- Hand-edited in Cursor!\n",
        "utf8",
      );
      const plan4 = computeSyncPlan(loadContextModel(dir));
      assert.equal(
        plan4.items.find((i) => i.path === ".cursor/rules/api.mdc")?.action,
        "conflict",
      );
      assert.equal(checkPlanHasDrift(plan4), true);

      // Default sync (even with --yes) must NOT overwrite conflict
      const resConflict = syncRepo(dir, { yes: true });
      assert.ok(resConflict.skippedConflicts.includes(".cursor/rules/api.mdc"));
      assert.ok(fs.readFileSync(cursorPath, "utf8").includes("Hand-edited in Cursor!"));

      // --force resolves conflict by overwriting from source
      const resForce = syncRepo(dir, { force: true });
      assert.ok(resForce.written.includes(".cursor/rules/api.mdc"));
      assert.ok(!fs.readFileSync(cursorPath, "utf8").includes("Hand-edited in Cursor!"));

      // Stale file deletion: remove temp.md source -> unmodified generated files deleted; modified stale file preserved as stale-conflict
      const staleModified = path.join(dir, ".cursor/rules/temp.mdc");
      fs.writeFileSync(
        staleModified,
        fs.readFileSync(staleModified, "utf8") + "\nManual edit on stale file.\n",
        "utf8",
      );
      fs.unlinkSync(path.join(dir, ".ctxsync_context/rules/temp.md"));

      const planStale = computeSyncPlan(loadContextModel(dir));
      assert.equal(
        planStale.items.find((i) => i.path === ".agents/rules/temp.md")?.action,
        "delete",
      );
      assert.equal(
        planStale.items.find((i) => i.path === ".cursor/rules/temp.mdc")?.action,
        "stale-conflict",
      );

      const resStale = syncRepo(dir);
      assert.ok(resStale.deleted.includes(".agents/rules/temp.md"));
      assert.ok(!fs.existsSync(path.join(dir, ".agents/rules/temp.md")));
      assert.ok(resStale.skippedConflicts.includes(".cursor/rules/temp.mdc"));
      assert.ok(fs.existsSync(staleModified));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adopt pulls manual edit back into .ctxsync_context/rules/<id>.md, saves unknown tool fields to overrides/, and re-syncs", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/rules/api.md":
          '---\nid: api\nactivation: files\ndescription: API conventions\nfiles: ["src/api/**"]\n---\n\nAlways return JSON.\n',
      });
      syncRepo(dir);

      // Manually edit .cursor/rules/api.mdc AND add a Cursor-only custom frontmatter field
      const cursorPath = path.join(dir, ".cursor/rules/api.mdc");
      fs.writeFileSync(
        cursorPath,
        [
          "---",
          "description: API conventions",
          "globs: src/api/**",
          "alwaysApply: false",
          "cursorPriority: high",
          "---",
          "<!-- ctxsync: generated from .ctxsync_context/rules/api.md — edit the source, then run `npx ctxsync sync` -->",
          "",
          "Always return JSON with RFC 7807 error objects.",
          "",
        ].join("\n"),
        "utf8",
      );

      const adopted = adoptGeneratedFile(dir, ".cursor/rules/api.mdc");
      assert.ok(adopted.updatedSources.includes(".ctxsync_context/rules/api.md"));
      assert.ok(adopted.updatedSources.includes(".ctxsync_context/overrides/cursor.md"));
      assert.equal(adopted.warnings.length, 1);
      assert.match(adopted.warnings[0], /cursorPriority/);

      // Source updated
      const srcContent = fs.readFileSync(path.join(dir, ".ctxsync_context/rules/api.md"), "utf8");
      assert.ok(srcContent.includes("RFC 7807 error objects"));

      // Propagated to Antigravity, Claude Code, and Copilot automatically
      assert.ok(
        fs
          .readFileSync(path.join(dir, ".agents/rules/api.md"), "utf8")
          .includes("RFC 7807 error objects"),
      );
      assert.ok(
        fs
          .readFileSync(path.join(dir, ".claude/rules/api.md"), "utf8")
          .includes("RFC 7807 error objects"),
      );
      assert.ok(
        fs
          .readFileSync(path.join(dir, ".github/instructions/api.instructions.md"), "utf8")
          .includes("RFC 7807 error objects"),
      );
      // Drift is now zero
      assert.equal(checkPlanHasDrift(computeSyncPlan(loadContextModel(dir))), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
