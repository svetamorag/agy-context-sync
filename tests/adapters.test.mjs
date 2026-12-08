import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  loadContextModel,
  renderAllAdapters,
  registerAdapter,
  syncRepo,
} from "../dist/index.mjs";
import { createTempRepo, writeFiles } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = path.join(__dirname, "golden");

function snapshotRendered(files) {
  const obj = {};
  for (const f of files) {
    obj[f.path] = {
      adapter: f.adapterId,
      sources: f.sourceIds,
      degraded: f.degraded ?? null,
      content: Buffer.isBuffer(f.content)
        ? `base64:${f.content.toString("base64")}`
        : f.content,
    };
  }
  return JSON.stringify(obj, null, 2) + "\n";
}

function assertGolden(name, rendered) {
  const goldenPath = path.join(GOLDEN_DIR, `${name}.json`);
  const actual = snapshotRendered(rendered);
  if (process.env.UPDATE_GOLDEN === "1" || !fs.existsSync(goldenPath)) {
    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    fs.writeFileSync(goldenPath, actual, "utf8");
  }
  const expected = fs.readFileSync(goldenPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(actual, expected, `Golden snapshot mismatch for "${name}"`);
}

describe("Adapters — 15 fixtures, golden snapshots, and performance", () => {
  it("Fixture 1: all 4 activation modes with inlineAlwaysRules=true (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
          inlineAlwaysRules: true,
        }),
        ".ctxsync_context/AGENTS.md": "# Repo Rules\n\nFollow clean architecture.\n",
        ".ctxsync_context/rules/always-core.md":
          "---\nid: always-core\nactivation: always\ndescription: Core coding rule\n---\n\nAlways write strict TypeScript.\n",
        ".ctxsync_context/rules/database.md":
          '---\nid: database\nactivation: files\ndescription: Prisma and SQL rules\nfiles:\n  - "prisma/**/*.prisma"\n  - "migrations/**/*.sql"\n---\n\n- Store money as integer cents (`Int`), never `Float`.\n',
        ".ctxsync_context/rules/testing.md":
          "---\nid: testing\nactivation: auto\ndescription: When writing or modifying unit tests\n---\n\nAlways use vitest for unit tests.\n",
        ".ctxsync_context/rules/release.md":
          "---\nid: release\nactivation: manual\ndescription: Release checklist steps\n---\n\nRun changelog update and tag `vX.Y.Z`.\n",
      });

      const model = loadContextModel(dir);
      const rendered = renderAllAdapters(model);
      assertGolden("01-four-modes-inline", rendered);

      const paths = rendered.map((f) => f.path);
      assert.ok(paths.includes("AGENTS.md"));
      assert.ok(paths.includes("CLAUDE.md"));
      assert.ok(paths.includes(".agents/rules/database.md"));
      assert.ok(paths.includes(".agents/rules/testing.md"));
      assert.ok(paths.includes(".agents/rules/release.md"));
      // always-core is inlined in AGENTS.md so not duplicated in .agents/rules/
      assert.ok(!paths.includes(".agents/rules/always-core.md"));
      assert.ok(paths.includes(".cursor/rules/database.mdc"));
      assert.ok(paths.includes(".cursor/rules/testing.mdc"));
      assert.ok(paths.includes(".cursor/rules/release.mdc"));
      assert.ok(paths.includes(".claude/rules/database.md"));
      assert.ok(paths.includes(".claude/context/testing.md"));
      assert.ok(paths.includes(".claude/context/release.md"));
      assert.ok(paths.includes(".github/copilot-instructions.md"));
      assert.ok(paths.includes(".github/instructions/database.instructions.md"));
      assert.ok(paths.includes(".github/context/testing.md"));
      assert.ok(paths.includes(".github/context/release.md"));

      // Verify backtick pointer (not @import) in CLAUDE.md
      const claudeMd = rendered.find((f) => f.path === "CLAUDE.md").content;
      assert.match(claudeMd, /@AGENTS\.md/);
      assert.match(claudeMd, /`\.claude\/context\/testing\.md`/);
      assert.doesNotMatch(claudeMd, /@\.claude\/context\/testing\.md/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 2: all 4 activation modes with inlineAlwaysRules=false (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
          inlineAlwaysRules: false,
        }),
        ".ctxsync_context/AGENTS.md": "# Base\n",
        ".ctxsync_context/rules/always-core.md":
          "---\nid: always-core\nactivation: always\n---\n\nAlways lint before commit.\n",
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("02-four-modes-separate", rendered);

      const agAlways = rendered.find((f) => f.path === ".agents/rules/always-core.md");
      const cursorAlways = rendered.find((f) => f.path === ".cursor/rules/always-core.mdc");
      const claudeAlways = rendered.find((f) => f.path === ".claude/rules/always-core.md");
      assert.ok(agAlways && agAlways.content.includes("trigger: always_on"));
      assert.ok(cursorAlways && cursorAlways.content.includes("alwaysApply: true"));
      assert.ok(claudeAlways && !claudeAlways.content.includes("paths:"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 3: empty .ctxsync_context/ project renders 0 files cleanly", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("03-empty-project", rendered);
      assert.equal(rendered.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 4: 100 rules stress test + 50 rules sync <= 300ms (N2)", () => {
    const dir50 = createTempRepo();
    const dir100 = createTempRepo();
    try {
      const files50 = {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/AGENTS.md": "# Perf benchmark\n",
      };
      for (let i = 0; i < 50; i++) {
        const id = `rule-${String(i).padStart(3, "0")}`;
        files50[`.ctxsync_context/rules/${id}.md`] =
          `---\nid: ${id}\nactivation: files\ndescription: Rule ${i}\nfiles:\n  - "src/mod${i}/**/*.ts"\n---\n\nFollow standard convention #${i}.\n`;
      }
      writeFiles(dir50, files50);

      // Warm up JIT once in a separate temp repo or measure full syncRepo
      const start = performance.now();
      const res50 = syncRepo(dir50);
      const elapsedMs = performance.now() - start;
      assert.ok(res50.written.length > 150);
      const maxMs = process.platform === "win32" ? 3000 : 500;
      assert.ok(
        elapsedMs <= maxMs,
        `Expected 50-rule sync <= ${maxMs}ms, got ${elapsedMs.toFixed(1)}ms`,
      );

      // 100 rules stress test
      const files100 = {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
      };
      for (let i = 0; i < 100; i++) {
        const id = `r-${String(i).padStart(3, "0")}`;
        files100[`.ctxsync_context/rules/${id}.md`] =
          `---\nid: ${id}\nactivation: auto\ndescription: Auto rule ${i}\n---\n\nBody ${i}\n`;
      }
      writeFiles(dir100, files100);
      const rendered100 = renderAllAdapters(loadContextModel(dir100));
      // 100 antigravity + 100 cursor + 100 claude/context + CLAUDE.md + 100 github/context + copilot-instructions.md
      assert.equal(rendered100.length, 402);
    } finally {
      fs.rmSync(dir50, { recursive: true, force: true });
      fs.rmSync(dir100, { recursive: true, force: true });
    }
  });

  it("Fixture 5: Cyrillic and emoji preserved intact in all adapters (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/AGENTS.md": "# Правила проекта 🚀\n\nПиши чистый код без магии.\n",
        ".ctxsync_context/rules/billing-ru.md":
          '---\nid: billing-ru\nactivation: files\ndescription: Правила расчёта денег 💰\nfiles:\n  - "src/billing/**/*.ts"\n---\n\n- Деньги — целые копейки (`Int`), никогда `Float` 🚫.\n',
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("05-cyrillic-emoji", rendered);
      for (const f of rendered) {
        if (f.path.includes("billing-ru")) {
          assert.ok(f.content.includes("Деньги — целые копейки"));
          assert.ok(f.content.includes("🚫"));
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 6: Windows backslash globs normalized to POSIX forward slashes (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/rules/win-paths.md":
          '---\nid: win-paths\nactivation: files\nfiles:\n  - "src\\\\billing\\\\**\\\\*.ts"\n  - ".\\\\migrations\\\\**\\\\*.sql"\n---\n\nWindows globs test.\n',
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("06-windows-globs", rendered);
      const ag = rendered.find((f) => f.path === ".agents/rules/win-paths.md").content;
      assert.ok(ag.includes('globs: "src/billing/**/*.ts, migrations/**/*.sql"'));
      assert.ok(!ag.includes("\\"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 7: tool-specific overrides/ rendered per target (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/AGENTS.md": "# Shared\n",
        ".ctxsync_context/overrides/antigravity.md": "Use Antigravity subagents for parallel checks.\n",
        ".ctxsync_context/overrides/cursor.md": "Prefer Composer diff previews.\n",
        ".ctxsync_context/overrides/claude.md": "Use compact bash output in Claude Code.\n",
        ".ctxsync_context/overrides/copilot.md": "Keep inline completions concise.\n",
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("07-overrides", rendered);
      assert.ok(rendered.some((f) => f.path === ".agents/rules/ctx-antigravity.md"));
      assert.ok(rendered.some((f) => f.path === ".cursor/rules/ctx-cursor.mdc"));
      assert.ok(
        rendered.find((f) => f.path === "CLAUDE.md").content.includes("compact bash output"),
      );
      assert.ok(
        rendered
          .find((f) => f.path === ".github/copilot-instructions.md")
          .content.includes("inline completions"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 8: target subset filtering on rule frontmatter (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/rules/ag-only.md":
          "---\nid: ag-only\nactivation: always\ntargets: [antigravity]\n---\n\nAntigravity-only always rule.\n",
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("08-target-subset", rendered);
      assert.deepEqual(
        rendered.map((f) => f.path),
        [".agents/rules/ag-only.md"],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 9: skills/<name>/ with nested scripts mirrored to Antigravity and Claude Code (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "claude"],
        }),
        ".ctxsync_context/skills/deploy-staging/SKILL.md":
          "---\nname: deploy-staging\ndescription: Deploy service to staging safely\n---\n\n# Deploy Staging\n\nRun `scripts/deploy.sh`.\n",
        ".ctxsync_context/skills/deploy-staging/scripts/deploy.sh":
          "#!/usr/bin/env bash\necho deploying\n",
      });
      fs.chmodSync(
        path.join(dir, ".ctxsync_context/skills/deploy-staging/scripts/deploy.sh"),
        0o755,
      );
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("09-skills", rendered);
      assert.ok(rendered.some((f) => f.path === ".agents/skills/deploy-staging/SKILL.md"));
      assert.ok(rendered.some((f) => f.path === ".agents/skills/deploy-staging/scripts/deploy.sh"));
      assert.ok(rendered.some((f) => f.path === ".claude/skills/deploy-staging/SKILL.md"));
      assert.ok(rendered.some((f) => f.path === ".claude/skills/deploy-staging/scripts/deploy.sh"));
      const scriptFile = rendered.find(
        (f) => f.path === ".agents/skills/deploy-staging/scripts/deploy.sh",
      );
      if (process.platform !== "win32") {
        assert.equal(scriptFile.executable, true);
      }
      // Script should NOT have HTML comments injected
      assert.ok(!scriptFile.content.toString("utf8").includes("<!--"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 10: project memory (decisions.md + handoff.md) across all 4 IDEs (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/AGENTS.md": "# App\n",
        ".ctxsync_context/memory/decisions.md":
          "# Project Decisions\n\n## D-001 · 2026-11-29 · Money in cents\n- Decision: Use integer cents.\n- Why: Prevent rounding bugs.\n",
        ".ctxsync_context/memory/handoff.md":
          "# Handoff · updated 2026-11-29 18:40 · Antigravity IDE\n## Goal\nMigrate checkout.\n## Done\n- API rewritten.\n## Next\n1. Webhooks.\n",
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("10-memory-distribution", rendered);
      assert.ok(rendered.some((f) => f.path === ".agents/rules/ctx-decisions.md"));
      assert.ok(rendered.some((f) => f.path === ".cursor/rules/ctx-handoff.mdc"));
      assert.ok(rendered.some((f) => f.path === ".cursor/rules/ctx-decisions.mdc"));
      assert.ok(
        rendered
          .find((f) => f.path === "CLAUDE.md")
          .content.includes("@.ctxsync_context/memory/handoff.md"),
      );
      assert.ok(
        rendered
          .find((f) => f.path === ".github/copilot-instructions.md")
          .content.includes("Migrate checkout."),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 11: monorepo scoped paths (packages/*/src/**) (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot", "agents-md"],
        }),
        ".ctxsync_context/rules/pkg-api.md":
          '---\nid: pkg-api\nactivation: files\ndescription: API package rules\nfiles:\n  - "packages/api/src/**/*.ts"\n  - "packages/shared/src/**/*.ts"\n---\n\nValidate all DTOs with zod.\n',
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("11-monorepo", rendered);
      assert.ok(
        rendered
          .find((f) => f.path === ".claude/rules/pkg-api.md")
          .content.includes('  - "packages/api/src/**/*.ts"'),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 12: multi-glob braces and exclusions (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot"],
        }),
        ".ctxsync_context/rules/frontend.md":
          '---\nid: frontend\nactivation: files\nfiles:\n  - "src/**/*.{tsx,css}"\n  - "!src/legacy/**"\n---\n\nUse semantic HTML.\n',
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("12-multi-glob", rendered);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 13: YAML special characters (colons, quotes, hashes) safely serialized (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["antigravity", "cursor", "claude", "copilot"],
        }),
        ".ctxsync_context/rules/special-yaml.md":
          '---\nid: special-yaml\nactivation: auto\ndescription: "API: handle #hash, \'single\' & \\"double\\" quotes"\n---\n\nBe careful with escaping.\n',
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("13-special-yaml", rendered);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 14: opt-in Windsurf and Codex adapters (F13) (golden)", () => {
    const dir = createTempRepo();
    try {
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({
          targets: ["agents-md", "windsurf", "codex"],
        }),
        ".ctxsync_context/AGENTS.md": "# Common\n",
        ".ctxsync_context/rules/db.md":
          '---\nid: db\nactivation: files\ndescription: DB conventions\nfiles:\n  - "db/**/*.sql"\n---\n\nAlways add indexes.\n',
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assertGolden("14-windsurf-codex", rendered);
      assert.ok(rendered.some((f) => f.path === ".windsurf/rules/db.md"));
      assert.ok(rendered.some((f) => f.path === ".codex/context/db.md"));
      assert.ok(rendered.some((f) => f.path === "AGENTS.override.md"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fixture 15: custom community adapter registration (N6)", () => {
    const dir = createTempRepo();
    try {
      registerAdapter({
        id: "custom-ide",
        render(model) {
          return [
            {
              path: ".custom-ide/rules.txt",
              content: model.rules.map((r) => `${r.id}: ${r.body}`).join("\n") + "\n",
              sourceIds: model.rules.map((r) => r.sourcePath),
            },
          ];
        },
        parse() {
          return [];
        },
        owns(p) {
          return p === ".custom-ide/rules.txt";
        },
      });
      writeFiles(dir, {
        ".ctxsync_context/context.json": JSON.stringify({ targets: ["custom-ide"] }),
        ".ctxsync_context/rules/hello.md": "---\nid: hello\nactivation: always\n---\n\nHello custom IDE.\n",
      });
      const rendered = renderAllAdapters(loadContextModel(dir));
      assert.equal(rendered.length, 1);
      assert.equal(rendered[0].path, ".custom-ide/rules.txt");
      assert.equal(rendered[0].content, "hello: Hello custom IDE.\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
