import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findContextRoot, parseContextConfig } from "./ctxsync.mjs";

const reply = (obj) => {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
};

function getStateFilePath() {
  return (
    process.env.CTXSYNC_STOP_STATE ||
    path.join(os.tmpdir(), "ag-context-sync-stop-reminded.json")
  );
}

function readRemindedSet(statePath) {
  try {
    if (!existsSync(statePath)) return [];
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function markReminded(statePath, conversationId) {
  try {
    const prev = readRemindedSet(statePath);
    if (!prev.includes(conversationId)) {
      prev.push(conversationId);
    }
    // Keep bounded list of recent conversation IDs
    const trimmed = prev.slice(-200);
    writeFileSync(statePath, JSON.stringify(trimmed), "utf8");
  } catch {
    // Best-effort persistence
  }
}

function detectSessionEditsAndHandoff(root, transcriptPath) {
  // Primary: inspect session transcript if available
  if (typeof transcriptPath === "string" && existsSync(transcriptPath)) {
    try {
      const text = readFileSync(transcriptPath, "utf8");
      let editedAnyFile = false;
      let updatedHandoff = false;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let step;
        try {
          step = JSON.parse(line);
        } catch {
          continue;
        }
        const calls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
        for (const tc of calls) {
          const name = String(tc?.name ?? "");
          if (name.includes("memory_handoff")) {
            updatedHandoff = true;
          }
          if (
            name === "write_to_file" ||
            name === "replace_file_content" ||
            name === "multi_replace_file_content"
          ) {
            const target = String(tc?.args?.TargetFile ?? "");
            if (target.endsWith(".context/memory/handoff.md")) {
              updatedHandoff = true;
            } else {
              editedAnyFile = true;
            }
          }
        }
      }
      return { editedAnyFile, updatedHandoff };
    } catch {
      // Fall through to git status check
    }
  }

  // Fallback: check git working tree changes (fixed binary + fixed args, no shell)
  try {
    const output = execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      return { editedAnyFile: false, updatedHandoff: false };
    }
    const updatedHandoff = lines.some((l) => l.includes(".context/memory/handoff.md"));
    const editedAnyFile = lines.some(
      (l) => !l.includes(".context/memory/handoff.md") && !l.includes(".context/.sync-lock.json"),
    );
    return { editedAnyFile, updatedHandoff };
  } catch {
    return { editedAnyFile: false, updatedHandoff: false };
  }
}

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) reply({});

  const ev = JSON.parse(raw);
  if (ev?.fullyIdle !== true) reply({});

  const conversationId =
    typeof ev?.conversationId === "string" && ev.conversationId.trim()
      ? ev.conversationId.trim()
      : "";
  if (!conversationId) reply({});

  const root = findContextRoot(ev?.workspacePaths);
  if (!root) reply({});

  const cfgPath = path.join(root, ".context", "context.json");
  if (!existsSync(cfgPath)) reply({});
  const cfg = parseContextConfig(readFileSync(cfgPath, "utf8"));
  if (!cfg.memory.stopReminder) reply({});

  const statePath = getStateFilePath();
  const reminded = readRemindedSet(statePath);
  if (reminded.includes(conversationId)) {
    reply({});
  }

  const { editedAnyFile, updatedHandoff } = detectSessionEditsAndHandoff(
    root,
    ev?.transcriptPath,
  );
  if (!editedAnyFile || updatedHandoff) {
    reply({});
  }

  markReminded(statePath, conversationId);
  reply({
    decision: "continue",
    reason: "Update the project handoff with memory_handoff (5–10 lines), then stop.",
  });
} catch {
  reply({});
}
