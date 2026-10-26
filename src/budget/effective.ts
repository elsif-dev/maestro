import { RATE_LIMIT_COOLDOWN_MS } from "../routing/pick.ts";
import type { ModelUsage } from "../store/store.ts";
import { windowHours } from "./source.ts";
import type { BudgetSnapshot, BudgetWindow } from "./source.ts";

export function withinCooldown(usage: ModelUsage[], runtime: string, now: number): boolean {
  return usage.some((u) => u.runtime === runtime && u.rateLimitedAt !== undefined && now - u.rateLimitedAt < RATE_LIMIT_COOLDOWN_MS);
}

export function sustainableRate(
  runtime: string, snapshot: BudgetSnapshot | undefined, overrideWeight: number,
  usage: ModelUsage[], now: number,
): { ratePerHour: number; source: "cli" | "configured" | "rate_limited"; binding?: BudgetWindow } | null {
  if (withinCooldown(usage, runtime, now)) return { ratePerHour: 0, source: "rate_limited" };
  if (snapshot === undefined) return null;
  const fresh = snapshot.windows.filter((w) => w.resetsAt === null || w.resetsAt > now);
  if (fresh.length === 0) return null;
  let best: { rate: number; window: BudgetWindow } | undefined;
  for (const w of fresh) {
    let ttr: number;
    if (w.resetsAt === null) {
      try {
        ttr = windowHours(w.name);
      } catch {
        continue;
      }
    } else {
      ttr = Math.max((w.resetsAt - now) / 3_600_000, 0.25);
    }
    const remaining = 1 - w.usedPct;
    const rate = remaining / ttr;
    if (!Number.isFinite(rate)) continue;
    if (best === undefined || rate < best.rate) best = { rate, window: w };
  }
  if (best === undefined) return null;
  return { ratePerHour: best.rate * overrideWeight, source: snapshot.source, binding: best.window };
}
