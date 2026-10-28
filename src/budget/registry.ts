import type { BudgetSource } from "./source.ts";
import { claude } from "./sources/claude.ts";
import { codex } from "./sources/codex.ts";
import { configured } from "./sources/configured.ts";
import { grok, type SpawnLines } from "./sources/grok.ts";

export function budgetSourceFor(
  runtime: string, billing: unknown,
  deps?: { spawn?: SpawnLines; binary?: string },
): BudgetSource {
  if (runtime === "claude") return claude;
  if (runtime === "codex") return codex;
  if (runtime === "grok") return grok(billing, deps);
  return configured(runtime, billing);
}
