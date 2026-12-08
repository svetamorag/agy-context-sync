import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import {
  antigravityAdapter,
  claudeAdapter,
  copilotAdapter,
  cursorAdapter,
  loadContextModel,
  syncRepo,
  windsurfAdapter,
} from "../dist/index.mjs";
import { createTempRepo, writeFiles } from "./helpers.mjs";

describe("Round-trip: import(render(x)) == x", () => {
  const adapters = [
    { adapter: antigravityAdapter, losslessAutoManual: true },
    { adapter: cursorAdapter, losslessAutoManual: true },
    { adapter: claudeAdapter, losslessAutoManual: false },
    { adapter: copilotAdapter, losslessAutoManual: false },
    { adapter: windsurfAdapter, losslessAutoManual: true },
  ];

  for (const { adapter, losslessAutoManual } of adapters) {
    it(`${adapter.id}: lossless round-trip for always and files`, () => {
      const dir = createTempRepo();
      try {
        writeFiles(dir, {
          ".ctxsync_context/context.json": JSON.stringify({
            targets: [adapter.id],
            inlineAlwaysRules: false,
          }),
          ".ctxsync_context/rules/core.md":
            "---\nid: core\nactivation: always\ndescription: Core coding convention\n---\n\nAlways validate inputs at system boundaries.\n",
          ".ctxsync_context/rules/sql.md":
            '---\nid: sql\nactivation: files\ndescription: SQL migration hygiene\nfiles:\n  - "migrations/**/*.sql"\n  - "prisma/**/*.prisma"\n---\n\nEvery migration must have a down.sql rollback.\n',
        });

        syncRepo(dir);
        const parsed = adapter.parse(dir).filter((r) => !r.isRootInstructions);
        const byId = new Map(parsed.map((r) => [r.id, r]));

        const core = byId.get("core");
        assert.ok(core, `${adapter.id} failed to round-trip 'core'`);
        assert.equal(core.activation, "always");
        assert.equal(core.body, "Always validate inputs at system boundaries.");

        const sql = byId.get("sql");
        assert.ok(sql, `${adapter.id} failed to round-trip 'sql'`);
        assert.equal(sql.activation, "files");
        assert.deepEqual(sql.files, ["migrations/**/*.sql", "prisma/**/*.prisma"]);
        assert.equal(sql.body, "Every migration must have a down.sql rollback.");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it(`${adapter.id}: auto & manual round-trip or explicit degradation`, () => {
      const dir = createTempRepo();
      try {
        writeFiles(dir, {
          ".ctxsync_context/context.json": JSON.stringify({
            targets: [adapter.id],
            inlineAlwaysRules: false,
          }),
          ".ctxsync_context/rules/perf.md":
            "---\nid: perf\nactivation: auto\ndescription: When optimizing hot loops or latency\n---\n\nBenchmark before and after optimizing.\n",
          ".ctxsync_context/rules/release.md":
            "---\nid: release\nactivation: manual\ndescription: Release checklist\n---\n\nVerify changelog and tag version.\n",
        });

        const model = loadContextModel(dir);
        const rendered = adapter.render(model);
        const syncRes = syncRepo(dir);

        if (losslessAutoManual) {
          assert.equal(syncRes.plan.degraded.length, 0);
          const parsed = adapter.parse(dir).filter((r) => !r.isRootInstructions);
          const byId = new Map(parsed.map((r) => [r.id, r]));
          assert.equal(byId.get("perf")?.activation, "auto");
          assert.equal(
            byId.get("perf")?.description,
            "When optimizing hot loops or latency",
          );
          assert.equal(byId.get("perf")?.body, "Benchmark before and after optimizing.");
          assert.equal(byId.get("release")?.activation, "manual");
          assert.equal(byId.get("release")?.body, "Verify changelog and tag version.");
        } else {
          // Claude & Copilot MUST explicitly mark auto & manual as degraded
          const degradedIds = rendered.filter((f) => f.degraded).map((f) => f.path);
          assert.equal(degradedIds.length, 2);
          // Even degraded files still parse back cleanly via pointer/context inspection
          const parsed = adapter.parse(dir).filter((r) => !r.isRootInstructions);
          const byId = new Map(parsed.map((r) => [r.id, r]));
          assert.equal(byId.get("perf")?.activation, "auto");
          assert.equal(byId.get("release")?.activation, "manual");
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
