import type { BudgetSource } from "../source.ts";

function budgetFor(billing: unknown, runtime: string): { tokens: number; window: "5h" | "7d" } | undefined {
  if (typeof billing !== "object" || billing === null) return undefined;
  const entry = (billing as Record<string, unknown>)[runtime];
  if (typeof entry !== "object" || entry === null) return undefined;
  const budget = (entry as Record<string, unknown>).budget;
  if (typeof budget !== "object" || budget === null) return undefined;
  const b = budget as Record<string, unknown>;
  if (typeof b.tokens !== "number" || !Number.isFinite(b.tokens) || b.tokens <= 0) return undefined;
  if (b.window !== "5h" && b.window !== "7d") return undefined;
  return { tokens: b.tokens, window: b.window };
}

/** The generic configured-budget source: a rolling token window anchored to "now", with no fixed reset instant. */
export function configured(runtime: string, billing: unknown): BudgetSource {
  return {
    runtime,
    async capture(store, _env, _codexHome, now) {
      const budget = budgetFor(billing, runtime);
      if (budget === undefined) return null;
      const windowMs = (budget.window === "5h" ? 5 : 7 * 24) * 60 * 60 * 1000;
      const tokens = store.modelUsage(now - windowMs)
        .filter((u) => u.runtime === runtime)
        .reduce((sum, u) => sum + u.tokens, 0);
      const usedPct = Math.min(Math.max(tokens / budget.tokens, 0), 1);
      return { runtime, source: "configured", at: now, windows: [{ name: budget.window, usedPct, resetsAt: null }] };
    },
  };
}
