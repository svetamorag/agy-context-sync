import { existsSync, readFileSync } from "node:fs";
import {
  buildSessionStartHandoffMessage,
  findContextRoot,
  isSourceNewerThanLock,
  syncRepo,
} from "./ctxsync.mjs";

const reply = (obj) => {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
};

function extractFirstUserMessage(ev) {
  if (typeof ev.userMessage === "string" && ev.userMessage.trim()) {
    return ev.userMessage;
  }
  if (typeof ev.initialPrompt === "string" && ev.initialPrompt.trim()) {
    return ev.initialPrompt;
  }
  if (typeof ev.prompt === "string" && ev.prompt.trim()) {
    return ev.prompt;
  }
  if (typeof ev.transcriptPath === "string" && existsSync(ev.transcriptPath)) {
    try {
      const content = readFileSync(ev.transcriptPath, "utf8");
      const lines = content.split("\n").slice(0, 30);
      for (const line of lines) {
        if (!line.trim()) continue;
        const step = JSON.parse(line);
        if (step?.type === "USER_INPUT" && typeof step?.content === "string") {
          return step.content;
        }
      }
    } catch {
      // Ignore unreadable transcript
    }
  }
  return undefined;
}

try {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) reply({});

  const ev = JSON.parse(raw);
  const root = findContextRoot(ev?.workspacePaths);
  if (!root) reply({});

  // Rebuild generated files if source in .context/ is newer than .sync-lock.json
  if (isSourceNewerThanLock(root)) {
    try {
      syncRepo(root);
    } catch {
      // Never fail SessionStart on sync errors (e.g. validation error or conflict)
    }
  }

  const firstUserMessage = extractFirstUserMessage(ev);
  const handoffMsg = buildSessionStartHandoffMessage(root, { firstUserMessage });
  if (handoffMsg) {
    reply({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: handoffMsg,
          },
        },
      ],
    });
  }

  reply({});
} catch {
  reply({});
}
