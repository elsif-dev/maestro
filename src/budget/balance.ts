import type { Config } from "../config/schema.ts";
import { UsageError } from "../dispatch/launch.ts";
import type { Store } from "../store/store.ts";
import { sustainableRate } from "./effective.ts";
import { budgetSourceFor } from "./registry.ts";
import type { BudgetSnapshot } from "./source.ts";

export type BalanceRow = {
  runtime: string;
  source: "cli" | "configured" | "rate_limited" | "none";
  window?: string;
  usedPct?: number;
  resetsAt?: number | null;
  ratePerDay?: number;
  weight: number;
  currentShare: number;
  newShare: number | null;
};

type Billing = Record<string, { mode?: string }>;

export async function balance(
  cfg: Config, store: Store,
  o: { dryRun?: boolean; set?: Record<string, number>; clear?: string[]; now: number },
): Promise<{ runtimes: BalanceRow[]; excluded: string[] }> {
  const billing = (cfg.billing ?? {}) as Billing;
  const subs = Object.entries(billing).filter(([, b]) => b.mode === "subscription").map(([runtime]) => runtime);
  if (subs.length === 0) throw new UsageError("no subscription runtimes configured; set billing.<runtime>.mode: subscription");
  for (const [runtime, weight] of Object.entries(o.set ?? {})) {
    if (!subs.includes(runtime)) throw new UsageError(`--set requires a subscription runtime: ${runtime}`);
    if (!Number.isFinite(weight) || weight <= 0) throw new UsageError(`bad --set ${runtime}=${weight}; use a positive number`);
  }
  for (const runtime of o.clear ?? []) {
    if (!subs.includes(runtime)) throw new UsageError(`--clear requires a subscription runtime: ${runtime}`);
  }

  const snapshots = new Map(store.budget.snapshots().map((s) => [s.runtime, s]));
  const overrides = store.budget.overrides();
  for (const runtime of o.clear ?? []) overrides.delete(runtime);
  for (const [runtime, weight] of Object.entries(o.set ?? {})) overrides.set(runtime, weight);

  for (const runtime of subs) {
    let snapshot: BudgetSnapshot | null = null;
    try { snapshot = await budgetSourceFor(runtime, cfg.billing).capture(store, {}, cfg.codexHome, o.now); }
    catch { /* A failed refresh affects this runtime's row only. */ }
    if (snapshot === null) snapshots.delete(runtime);
    else {
      snapshots.set(runtime, snapshot);
      if (!o.dryRun) store.budget.setSnapshot(snapshot);
    }
  }
  if (!o.dryRun) {
    for (const runtime of o.clear ?? []) store.budget.clearOverride(runtime);
    for (const [runtime, weight] of Object.entries(o.set ?? {})) store.budget.setOverride(runtime, weight, o.now);
  }

  const picks = store.budget.recentPicks(subs, 20);
  const counts = new Map<string, number>();
  for (const runtime of picks) counts.set(runtime, (counts.get(runtime) ?? 0) + 1);
  const usage = store.modelUsage(o.now - 24 * 60 * 60 * 1000);
  const rates: number[] = [];
  const runtimes = subs.map((runtime): BalanceRow => {
    const weight = overrides.get(runtime) ?? 1;
    const rate = sustainableRate(runtime, snapshots.get(runtime), weight, usage, o.now);
    const currentShare = picks.length === 0 ? 1 / subs.length : (counts.get(runtime) ?? 0) / picks.length;
    if (rate === null) return { runtime, source: "none", weight, currentShare, newShare: null };
    rates.push(rate.ratePerHour);
    return {
      runtime, source: rate.source,
      ...(rate.binding ? { window: rate.binding.name, usedPct: rate.binding.usedPct, resetsAt: rate.binding.resetsAt } : {}),
      ratePerDay: rate.ratePerHour * 24, weight, currentShare, newShare: 0,
    };
  });
  const total = rates.reduce((sum, rate) => sum + rate, 0);
  for (const row of runtimes) {
    if (row.newShare !== null) row.newShare = total === 0 ? 1 / rates.length : row.ratePerDay! / (total * 24);
  }
  const excluded = new Set([
    ...Object.entries(billing).filter(([, b]) => b.mode !== "subscription").map(([runtime]) => runtime),
    ...cfg.tiers.map((tier) => tier.runtime).filter((runtime) => !subs.includes(runtime)),
  ]);
  return { runtimes, excluded: [...excluded] };
}
