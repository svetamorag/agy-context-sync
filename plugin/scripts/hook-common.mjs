import { findContextRoot } from "./ctxsync.mjs";

const VALID_HARNESSES = new Set([
  "antigravity",
  "claude",
  "codex",
  "grok",
  "cursor",
  "copilot",
  "windsurf",
]);

/**
 * Parse `--harness <name>` from CLI argv or auto-detect from the stdin hook payload.
 * Defaults to "antigravity" for full backward compatibility.
 */
export function detectHarness(argv, ev) {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--harness" && typeof argv[i + 1] === "string") {
      const val = argv[i + 1].toLowerCase();
      if (VALID_HARNESSES.has(val)) return val;
    } else if (token.startsWith("--harness=")) {
      const val = token.slice("--harness=".length).toLowerCase();
      if (VALID_HARNESSES.has(val)) return val;
    }
  }

  if (ev && typeof ev === "object") {
    if (typeof ev.agent_action_name === "string" || ev.tool_info) {
      return "windsurf";
    }
    if (typeof ev.hook_event_name === "string" || ev.tool_input) {
      return "claude";
    }
    if (Array.isArray(ev.workspace_roots)) {
      return "cursor";
    }
  }

  return "antigravity";
}

/**
 * Extract the target file path from any supported harness hook payload.
 */
export function extractTargetFile(ev) {
  if (!ev || typeof ev !== "object") return "";
  const candidates = [
    ev?.toolCall?.args?.TargetFile,
    ev?.toolCall?.args?.targetFile,
    ev?.toolCall?.args?.Path,
    ev?.toolCall?.args?.path,
    ev?.tool_input?.file_path,
    ev?.tool_input?.Path,
    ev?.tool_input?.path,
    ev?.tool_input?.target_file,
    ev?.tool_info?.file_path,
    ev?.file_path,
    ev?.path,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return "";
}

/**
 * Resolve the `.ctxsync_context/` repository root from any supported harness payload.
 */
export function resolveContextRoot(ev, target) {
  if (ev && typeof ev === "object") {
    if (Array.isArray(ev.workspacePaths) && ev.workspacePaths.length > 0) {
      const r = findContextRoot(ev.workspacePaths);
      if (r) return r;
    }
    if (Array.isArray(ev.workspace_roots) && ev.workspace_roots.length > 0) {
      const r = findContextRoot(ev.workspace_roots);
      if (r) return r;
    }
    if (typeof ev.cwd === "string" && ev.cwd.trim()) {
      const r = findContextRoot(ev.cwd);
      if (r) return r;
    }
  }
  if (typeof target === "string" && target.trim()) {
    const r = findContextRoot(target);
    if (r) return r;
  }
  return null;
}

export function extractSessionId(ev) {
  const candidates = [ev?.conversationId, ev?.session_id, ev?.trajectory_id];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return "";
}

export function extractTranscriptPath(ev) {
  const candidates = [ev?.transcriptPath, ev?.transcript_path];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return undefined;
}

export function replyJson(obj, exitCode = 0) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(exitCode);
}

export function replyGuardAllow(harness) {
  if (harness === "windsurf") {
    process.exit(0);
  }
  if (harness === "claude" || harness === "codex" || harness === "grok") {
    replyJson({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });
  }
  if (harness === "cursor" || harness === "copilot") {
    replyJson({ decision: "allow", permissionDecision: "allow" });
  }
  replyJson({ decision: "allow" });
}

export function replyGuardDeny(harness, reason) {
  if (harness === "windsurf") {
    process.stderr.write(`${reason}\n`);
    process.exit(2);
  }
  if (harness === "claude" || harness === "codex" || harness === "grok") {
    replyJson({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });
  }
  if (harness === "cursor" || harness === "copilot") {
    replyJson({
      decision: "deny",
      reason,
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    });
  }
  replyJson({ decision: "deny", reason });
}

export function replySessionStart(harness, message) {
  if (!message) {
    replyJson({});
  }
  if (harness === "claude" || harness === "codex" || harness === "grok") {
    replyJson({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: message,
      },
    });
  }
  if (harness === "cursor" || harness === "copilot") {
    replyJson({ additionalContext: message });
  }
  if (harness === "windsurf") {
    replyJson({});
  }
  replyJson({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  });
}

export function replyStopReminder(harness, reason) {
  if (
    harness === "claude" ||
    harness === "codex" ||
    harness === "grok" ||
    harness === "cursor" ||
    harness === "copilot"
  ) {
    replyJson({ decision: "block", reason });
  }
  if (harness === "windsurf") {
    replyJson({});
  }
  replyJson({ decision: "continue", reason });
}
