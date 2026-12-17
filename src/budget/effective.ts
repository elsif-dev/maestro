import type { ModelUsage } from "../store/store.ts";
import { windowHours } from "./source.ts";
import type { BudgetSnapshot, BudgetWindow } from "./source.ts";

export const RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
export const STALE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export function withinCooldown(usage: ModelUsage[], runtime: string, now: number): boolean {
  return usage.some((u) => u.runtime === runtime && u.rateLimitedAt !== undefined && now - u.rateLimitedAt < RATE_LIMIT_COOLDOWN_MS);
}

/** Formats an age in ms as "12s", "3m", "7h", or "2d". */
export function ageLabel(ms: number): string {
  const sec = ms / 1000;
  if (sec < 60) return `${Math.floor(sec)}s`;
  const min = sec / 60;
  if (min < 60) return `${Math.floor(min)}m`;
  const hr = min / 60;
  if (hr < 48) return `${Math.floor(hr)}h`;
  return `${Math.floor(hr / 24)}d`;
}

/** Hours a window counts as at least being from its reset: a day, or the window's
 * full length if shorter. Without it R grows without bound as a reset nears and the
 * runtime closest to reset takes every pick (#514). An invalid name falls back to 15 minutes. */
export const RESET_FLOOR_MAX_HOURS = 24;
function resetFloorHours(name: string): number {
  try {
    return Math.min(RESET_FLOOR_MAX_HOURS, windowHours(name));
  } catch {
    return 0.25;
  }
}

export function sustainableRate(
  runtime: string, snapshot: BudgetSnapshot | undefined, overrideWeight: number,
  usage: ModelUsage[], now: number,
): { ratePerHour: number; source: "cli" | "configured" | "rate_limited"; binding?: BudgetWindow } | null {
  if (withinCooldown(usage, runtime, now)) return { ratePerHour: 0, source: "rate_limited" };
  if (snapshot === undefined) return null;
  if (now - snapshot.at >= STALE_MAX_AGE_MS) return null;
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
      ttr = Math.max((w.resetsAt - now) / 3_600_000, resetFloorHours(w.name));
    }
    const remaining = 1 - w.usedPct;
    const rate = remaining / ttr;
    if (!Number.isFinite(rate)) continue;
    if (best === undefined || rate < best.rate) best = { rate, window: w };
  }
  if (best === undefined) return null;
  return { ratePerHour: best.rate * overrideWeight, source: snapshot.source, binding: best.window };
}
