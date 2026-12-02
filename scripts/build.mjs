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
const PLUGIN_DIST = path.join(DIST, "ag-context-sync");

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

async function build() {
  fs.mkdirSync(DIST, { recursive: true });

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

    // 2b. TypeScript declaration files for npm consumers
    const tscBin = path.join(
      ROOT,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );
    if (fs.existsSync(tscBin)) {
      execFileSync(tscBin, ["--emitDeclarationOnly"], {
        cwd: ROOT,
        stdio: "inherit",
      });
    }
  }

  // 3. Native Antigravity plugin directory (dist/ag-context-sync/)
  fs.rmSync(PLUGIN_DIST, { recursive: true, force: true });
  copyRecursive(PLUGIN_SRC, PLUGIN_DIST);

  // Bundle engine + CLI + MCP as a single self-contained file inside plugin/scripts/ctxsync.mjs
  await esbuild.build({
    ...commonEsbuild,
    entryPoints: [path.join(ROOT, "src", "bundle-entry.ts")],
    outfile: path.join(PLUGIN_DIST, "scripts", "ctxsync.mjs"),
    banner: { js: "#!/usr/bin/env node" },
    minifySyntax: true,
  });
  fs.chmodSync(path.join(PLUGIN_DIST, "scripts", "ctxsync.mjs"), 0o755);

  console.log(`Built ctxsync & plugin -> ${PLUGIN_DIST}`);

  // 4. Optional release archive + SHA-256 checksum
  if (createArchive) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const tarName = `ag-context-sync-v${pkg.version}.tar.gz`;
    const tarPath = path.join(DIST, tarName);
    execFileSync("tar", ["-czf", tarPath, "-C", DIST, "ag-context-sync"]);
    const hash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(tarPath))
      .digest("hex");
    const shaPath = `${tarPath}.sha256`;
    fs.writeFileSync(shaPath, `${hash}  ${tarName}\n`, "utf8");
    console.log(`Release archive -> ${tarPath}`);
    console.log(`SHA-256         -> ${hash}`);
  }
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
