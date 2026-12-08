import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseContextConfig } from "./ctxsync.mjs";
import {
  detectHarness,
  extractSessionId,
  extractTranscriptPath,
  replyJson,
  replyStopReminder,
  resolveContextRoot,
} from "./hook-common.mjs";

function getStateFilePath() {
  return (
    process.env.CTXSYNC_STOP_STATE ||
    path.join(os.tmpdir(), "code-agents-context-sync-stop-reminded.json")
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

const WRITE_TOOLS = new Set([
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "Write",
  "Edit",
  "MultiEdit",
  "write_file",
  "edit_file",
]);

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
          if (WRITE_TOOLS.has(name)) {
            const target = String(
              tc?.args?.TargetFile ?? tc?.args?.file_path ?? tc?.input?.file_path ?? "",
            );
            if (target.endsWith(".ctxsync_context/memory/handoff.md")) {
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
    const updatedHandoff = lines.some((l) => l.includes(".ctxsync_context/memory/handoff.md"));
    const editedAnyFile = lines.some(
      (l) => !l.includes(".ctxsync_context/memory/handoff.md") && !l.includes(".ctxsync_context/.sync-lock.json"),
    );
    return { editedAnyFile, updatedHandoff };
  } catch {
    return { editedAnyFile: false, updatedHandoff: false };
  }
}

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) replyJson({});

  const ev = JSON.parse(raw);
  const harness = detectHarness(process.argv.slice(2), ev);

  // Antigravity sends fullyIdle; Claude/Codex send stop_hook_active to prevent loops
  if (harness === "antigravity" && ev?.fullyIdle !== true) replyJson({});
  if (ev?.stop_hook_active === true) replyJson({});

  const conversationId = extractSessionId(ev);
  if (!conversationId) replyJson({});

  const root = resolveContextRoot(ev, "");
  if (!root) replyJson({});

  const cfgPath = path.join(root, ".ctxsync_context", "context.json");
  if (!existsSync(cfgPath)) replyJson({});
  const cfg = parseContextConfig(readFileSync(cfgPath, "utf8"));
  if (!cfg.memory.stopReminder) replyJson({});

  const statePath = getStateFilePath();
  const reminded = readRemindedSet(statePath);
  if (reminded.includes(conversationId)) {
    replyJson({});
  }

  const { editedAnyFile, updatedHandoff } = detectSessionEditsAndHandoff(
    root,
    extractTranscriptPath(ev),
  );
  if (!editedAnyFile || updatedHandoff) {
    replyJson({});
  }

  markReminded(statePath, conversationId);
  replyStopReminder(
    harness,
    "Update the project handoff with memory_handoff (5–10 lines), then stop.",
  );
} catch {
  replyJson({});
}
