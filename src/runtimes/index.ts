import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { opencode } from "./opencode.ts";
import type { RuntimeAdapter } from "./runtime.ts";

export type * from "./runtime.ts";
export { toolLine, usageLine } from "./view.ts";
export { workerEnv } from "./env.ts";
export { opencode };

const adapters: Record<string, RuntimeAdapter> = { claude, codex, opencode };

export function runtimeFor(name: string): RuntimeAdapter {
  const adapter = Object.hasOwn(adapters, name) ? adapters[name] : undefined;
  if (!adapter) throw new Error(`Unknown runtime: ${name}`);
  return adapter;
}
