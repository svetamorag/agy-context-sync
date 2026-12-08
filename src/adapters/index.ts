import type { Adapter } from "../types.js";
import { agentsMdAdapter } from "./agents-md.js";
import { antigravityAdapter } from "./antigravity.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { copilotAdapter } from "./copilot.js";
import { cursorAdapter } from "./cursor.js";
import { grokAdapter } from "./grok.js";
import { windsurfAdapter } from "./windsurf.js";

const registry = new Map<string, Adapter>([
  [antigravityAdapter.id, antigravityAdapter],
  [cursorAdapter.id, cursorAdapter],
  [claudeAdapter.id, claudeAdapter],
  [copilotAdapter.id, copilotAdapter],
  [agentsMdAdapter.id, agentsMdAdapter],
  [windsurfAdapter.id, windsurfAdapter],
  [codexAdapter.id, codexAdapter],
  [grokAdapter.id, grokAdapter],
]);

/**
 * Register a custom community adapter (N6: open modular adapter interface).
 */
export function registerAdapter(adapter: Adapter): void {
  registry.set(adapter.id, adapter);
}

export function getAdapter(id: string): Adapter | undefined {
  return registry.get(id);
}

export function listAdapters(): Adapter[] {
  return Array.from(registry.values());
}

export function resolveAdapters(targetIds: string[]): Adapter[] {
  const result: Adapter[] = [];
  for (const id of targetIds) {
    const adapter = registry.get(id);
    if (!adapter) {
      const available = Array.from(registry.keys()).join(", ");
      throw new Error(`Unknown target adapter "${id}". Available adapters: ${available}`);
    }
    result.push(adapter);
  }
  return result;
}

export function findOwningAdapter(repoRelPath: string, candidateIds?: string[]): Adapter | undefined {
  const adapters = candidateIds ? resolveAdapters(candidateIds) : listAdapters();
  for (const adapter of adapters) {
    if (adapter.owns(repoRelPath)) {
      return adapter;
    }
  }
  return undefined;
}

export {
  antigravityAdapter,
  cursorAdapter,
  claudeAdapter,
  copilotAdapter,
  agentsMdAdapter,
  windsurfAdapter,
  codexAdapter,
  grokAdapter,
};
