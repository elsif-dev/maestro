import type { Config } from "../config/schema.ts";
import { UsageError } from "../dispatch/launch.ts";
import type { Store } from "../store/store.ts";
import { STALE_MAX_AGE_MS, sustainableRate } from "./effective.ts";
import type { BudgetRefresher } from "./refresh.ts";
import { configured } from "./sources/configured.ts";
import type { BudgetSnapshot, BudgetWindow } from "./source.ts";

export type TuneRow = {
  runtime: string;
  source: "cli" | "configured" | "rate_limited" | "stale" | "none";
  window?: string;
  usedPct?: number;
  resetsAt?: number | null;
  ratePerDay?: number;
  weight: number;
  currentShare: number;
  newShare: number | null;
};

type Billing = Record<string, { mode?: string }>;

export async function tune(
  cfg: Config, store: Store, refresh: BudgetRefresher,
  o: { dryRun?: boolean; set?: Record<string, number>; clear?: string[]; now: number; grok?: "probe" | "skip" },
): Promise<{ runtimes: TuneRow[]; excluded: string[] }> {
  const billing = (cfg.billing ?? {}) as Billing;
  const subs = Object.entries(billing).filter(([, b]) => b.mode === "subscription").map(([runtime]) => runtime);
  if (!subs.length) throw new UsageError("no subscription runtimes configured; set billing.<runtime>.mode: subscription");
  for (const [runtime, weight] of Object.entries(o.set ?? {})) {
    if (!subs.includes(runtime)) throw new UsageError(`--set requires a subscription runtime: ${runtime}`);
    if (!Number.isFinite(weight) || weight <= 0) throw new UsageError(`bad --set ${runtime}=${weight}; use a positive number`);
  }
  for (const runtime of o.clear ?? []) if (!subs.includes(runtime)) throw new UsageError(`--clear requires a subscription runtime: ${runtime}`);

  const captured = await refresh.refresh(subs, o.now, { grok: o.grok ?? "probe", persist: !o.dryRun });
  const snapshots = new Map(store.budget.snapshots().map((s) => [s.runtime, s]));
  for (const [runtime, snapshot] of captured) snapshots.set(runtime, snapshot);
  // CLI tune deliberately skips Grok's live probe but still presents its configured fallback.
  if (o.grok === "skip" && !snapshots.has("grok")) {
    const fallback = await configured("grok", cfg.billing).capture(store, {}, cfg.codexHome, o.now);
    if (fallback) snapshots.set("grok", fallback);
  }

  const overrides = store.budget.overrides();
  for (const runtime of o.clear ?? []) overrides.delete(runtime);
  for (const [runtime, weight] of Object.entries(o.set ?? {})) overrides.set(runtime, weight);
  if (!o.dryRun) {
    for (const runtime of o.clear ?? []) store.budget.clearOverride(runtime);
    for (const [runtime, weight] of Object.entries(o.set ?? {})) store.budget.setOverride(runtime, weight, o.now);
  }

  const picks = store.budget.recentPicks(subs, 20);
  const counts = new Map<string, number>();
  for (const runtime of picks) counts.set(runtime, (counts.get(runtime) ?? 0) + 1);
  const usage = store.modelUsage(o.now - 24 * 60 * 60 * 1000);
  const rows = subs.map((runtime): TuneRow => {
    const snapshot = snapshots.get(runtime);
    const weight = overrides.get(runtime) ?? 1;
    const currentShare = picks.length ? (counts.get(runtime) ?? 0) / picks.length : 1 / subs.length;
    const rate = sustainableRate(runtime, snapshot, weight, usage, o.now);
    if (rate) {
      return { runtime, source: rate.source, ...(rate.binding ? bindingFields(rate.binding) : {}), ratePerDay: rate.ratePerHour * 24, weight, currentShare, newShare: 0 };
    }
    if (snapshot && o.now - snapshot.at >= STALE_MAX_AGE_MS) {
      const binding = staleBinding(snapshot);
      return { runtime, source: "stale", ...(binding ? bindingFields(binding) : {}), weight, currentShare, newShare: null };
    }
    return { runtime, source: "none", weight, currentShare, newShare: null };
  });
  const total = rows.reduce((sum, row) => sum + (row.ratePerDay ?? 0), 0);
  for (const row of rows) if (row.newShare !== null) row.newShare = total === 0 ? 1 / rows.filter((r) => r.newShare !== null).length : row.ratePerDay! / total;
  const excluded = new Set([
    ...Object.entries(billing).filter(([, b]) => b.mode !== "subscription").map(([runtime]) => runtime),
    ...cfg.tiers.map((tier) => tier.runtime).filter((runtime) => !subs.includes(runtime)),
  ]);
  return { runtimes: rows, excluded: [...excluded] };
}

function bindingFields(window: BudgetWindow) {
  return { window: window.name, usedPct: window.usedPct, resetsAt: window.resetsAt };
}

function staleBinding(snapshot: BudgetSnapshot): BudgetWindow | undefined {
  return snapshot.windows.filter((w) => w.resetsAt === null || w.resetsAt > snapshot.at)
    .sort((a, b) => (1 - a.usedPct) / durationHours(a) - (1 - b.usedPct) / durationHours(b))[0] ?? snapshot.windows[0];
}

function durationHours(window: BudgetWindow): number {
  const match = /^(\d+)([hdm])$/.exec(window.name);
  if (!match) return Infinity;
  const amount = Number(match[1]);
  return match[2] === "h" ? amount : match[2] === "d" ? amount * 24 : amount / 60;
}

