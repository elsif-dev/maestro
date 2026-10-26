import type { BudgetSource } from "./source.ts";
import { claude } from "./sources/claude.ts";
import { codex } from "./sources/codex.ts";
import { configured } from "./sources/configured.ts";

export function budgetSourceFor(runtime: string, billing: unknown): BudgetSource {
  if (runtime === "claude") return claude;
  if (runtime === "codex") return codex;
  return configured(runtime, billing);
}
