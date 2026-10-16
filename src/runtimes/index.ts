import { claude } from "./claude.ts";
import type { RuntimeAdapter } from "./runtime.ts";

export type * from "./runtime.ts";
export { toolLine, usageLine } from "./view.ts";

// codex and opencode are registered in Task 7.
const adapters: Record<string, RuntimeAdapter> = { claude };

export function runtimeFor(name: string): RuntimeAdapter {
  const adapter = Object.hasOwn(adapters, name) ? adapters[name] : undefined;
  if (!adapter) throw new Error(`Unknown runtime: ${name}`);
  return adapter;
}
