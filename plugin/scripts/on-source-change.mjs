import { readFileSync } from "node:fs";
import {
  findContextRoot,
  isSourceNewerThanLock,
  syncRepo,
  toRepoPath,
} from "./ctxsync.mjs";

const reply = (obj) => {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
};

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) reply({});

  const ev = JSON.parse(raw);
  if (ev?.error) reply({});

  const args = ev?.toolCall?.args ?? {};
  const target =
    typeof args.TargetFile === "string"
      ? args.TargetFile
      : typeof args.targetFile === "string"
        ? args.targetFile
        : "";

  const root =
    findContextRoot(ev?.workspacePaths) ??
    (target ? findContextRoot(target) : null);
  if (!root) reply({});

  let shouldSync = false;
  if (target) {
    const repoPath = toRepoPath(root, target);
    if (
      repoPath &&
      repoPath.startsWith(".context/") &&
      repoPath !== ".context/.sync-lock.json"
    ) {
      shouldSync = true;
    }
  } else if (isSourceNewerThanLock(root)) {
    // Fallback when PostToolUse payload omits toolCall.args.TargetFile
    shouldSync = true;
  }

  if (shouldSync) {
    try {
      syncRepo(root);
    } catch {
      // Never fail PostToolUse hook (N3)
    }
  }

  reply({});
} catch {
  reply({});
}
