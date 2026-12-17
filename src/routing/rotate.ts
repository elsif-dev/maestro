import { ageLabel, STALE_MAX_AGE_MS, sustainableRate } from "../budget/effective.ts";
import type { BudgetSnapshot } from "../budget/source.ts";
import type { Tier } from "../config/schema.ts";
import type { ModelUsage } from "../store/store.ts";

export type Ranked = { tier: Tier; model: string; cls: "prepaid" | "api" };
export type Ranking = { order: Ranked[]; why: string };

/** Runtimes whose billing entry has mode subscription. Never throws on malformed billing. */
export function subscriptions(billing: unknown): Set<string> {
  const subs = new Set<string>();
  if (typeof billing !== "object" || billing === null) return subs;
  for (const [runtime, entry] of Object.entries(billing as Record<string, unknown>)) {
    if (typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).mode === "subscription") {
      subs.add(runtime);
    }
  }
  return subs;
}

export function isFree(t: Tier): boolean {
  if (t.price === undefined) return false;
  return Object.values(t.price).every((v) => v === 0);
}

function budgetSuffix(
  prepaid: { tier: Tier; model: string }[], subs: Set<string>,
  budgets: { snapshots: Map<string, BudgetSnapshot>; overrides: Map<string, number>; now: number }, usage: ModelUsage[],
): string {
  const runtimes = [...new Set(prepaid.filter((c) => subs.has(c.tier.runtime) && !isFree(c.tier)).map((c) => c.tier.runtime))];
  if (!runtimes.length) return "";
  const parts = runtimes.map((runtime) => {
    const snapshot = budgets.snapshots.get(runtime);
    const rate = sustainableRate(runtime, snapshot, budgets.overrides.get(runtime) ?? 1, usage, budgets.now);
    if (rate?.source === "rate_limited") return `${runtime} rate-limited`;
    if (rate?.binding) {
      const perDay = rate.ratePerHour * 24 * 100;
      return `${runtime} ${perDay.toFixed(1)}%/day (${rate.binding.name}, ${ageLabel(budgets.now - snapshot!.at)} old)`;
    }
    if (snapshot && budgets.now - snapshot.at >= STALE_MAX_AGE_MS) return `${runtime} stale (${ageLabel(budgets.now - snapshot.at)})`;
    if (snapshot && snapshot.windows.length > 0 && snapshot.windows.every((w) => w.resetsAt !== null && w.resetsAt <= budgets.now)) return `${runtime} reset`;
    return `${runtime} no data`;
  });
  return `; budget R: ${parts.join(", ")}`;
}

function fmt(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

function findUsage(usage: ModelUsage[], tier: Tier, model: string): ModelUsage | undefined {
  return usage.find((u) => u.runtime === tier.runtime && u.tier === tier.name && u.model === model);
}

function classOf(tier: Tier, subs: Set<string>): "prepaid" | "api" {
  return isFree(tier) || subs.has(tier.runtime) ? "prepaid" : "api";
}

/** Order usable candidates best first and explain the head. `cands` are already filtered for usability and review runtime. */
export function rotate(
  cands: { tier: Tier; model: string }[],
  usage: ModelUsage[],
  subs: Set<string>,
  tiers: Tier[],
  label: string,
  budgets?: { snapshots: Map<string, BudgetSnapshot>; overrides: Map<string, number>; now: number },
): Ranking {
  const ladderIndex = new Map(tiers.map((t, i) => [t.name, i]));
  const modelIndex = (tier: Tier, model: string) => tier.models.indexOf(model);

  if (cands.length === 1) {
    const c = cands[0]!;
    const cls = subs.size === 0 ? "prepaid" : classOf(c.tier, subs);
    const suffix = budgets !== undefined && cls === "prepaid" ? budgetSuffix([c], subs, budgets, usage) : "";
    return { order: [{ ...c, cls }], why: `${label}: ${c.tier.name} ${c.model} (only candidate)${suffix}` };
  }

  if (subs.size === 0) {
    const ranked = cands
      .map((c) => ({ ...c, cls: "prepaid" as const, n: findUsage(usage, c.tier, c.model)?.attempts ?? 0 }))
      .sort((a, b) => {
        if (a.n !== b.n) return a.n - b.n;
        const la = ladderIndex.get(a.tier.name)!;
        const lb = ladderIndex.get(b.tier.name)!;
        if (la !== lb) return la - lb;
        return modelIndex(a.tier, a.model) - modelIndex(b.tier, b.model);
      });
    const parts = ranked.map((r) => `${r.tier.name} ${r.model} ${r.n}`);
    const why = `${label} (24h runs): ${parts[0]} vs ${parts.slice(1).join(", ")}`;
    return { order: ranked.map(({ tier, model, cls }) => ({ tier, model, cls })), why };
  }

  const totals = new Map<string, { tokens: number; counted: number }>();
  let allTokens = 0;
  let allCounted = 0;
  for (const u of usage) {
    const t = totals.get(u.runtime) ?? { tokens: 0, counted: 0 };
    t.tokens += u.tokens;
    t.counted += u.counted;
    totals.set(u.runtime, t);
    allTokens += u.tokens;
    allCounted += u.counted;
  }
  const est = (runtime: string): number => {
    const t = totals.get(runtime);
    if (t !== undefined && t.counted > 0) return t.tokens / t.counted;
    if (allCounted > 0) return allTokens / allCounted;
    return 0;
  };

  const runtimeLoad = new Map<string, number>();
  for (const u of usage) {
    const load = u.tokens + (u.attempts - u.counted) * est(u.runtime);
    runtimeLoad.set(u.runtime, (runtimeLoad.get(u.runtime) ?? 0) + load);
  }
  const loadOf = (runtime: string) => runtimeLoad.get(runtime) ?? 0;

  const classed = cands.map((c) => {
    const cls = classOf(c.tier, subs);
    const u = findUsage(usage, c.tier, c.model);
    const modelLoad = u !== undefined ? u.tokens + (u.attempts - u.counted) * est(c.tier.runtime) : 0;
    return { tier: c.tier, model: c.model, cls, modelLoad, runtimeLoad: loadOf(c.tier.runtime) };
  });

  const sortFn = (a: (typeof classed)[number], b: (typeof classed)[number]) => {
    if (a.runtimeLoad !== b.runtimeLoad) return a.runtimeLoad - b.runtimeLoad;
    if (a.modelLoad !== b.modelLoad) return a.modelLoad - b.modelLoad;
    const la = ladderIndex.get(a.tier.name)!;
    const lb = ladderIndex.get(b.tier.name)!;
    if (la !== lb) return la - lb;
    return modelIndex(a.tier, a.model) - modelIndex(b.tier, b.model);
  };

  const prepaid = classed.filter((c) => c.cls === "prepaid").sort(sortFn);
  const api = classed.filter((c) => c.cls === "api").sort(sortFn);

  let budgetWhy = "";
  if (budgets !== undefined) {
    const measured = prepaid
      .map((c, idx) => ({
        idx,
        rate: subs.has(c.tier.runtime) && !isFree(c.tier)
          ? sustainableRate(c.tier.runtime, budgets.snapshots.get(c.tier.runtime), budgets.overrides.get(c.tier.runtime) ?? 1, usage, budgets.now)
          : null,
      }))
      .filter((m): m is { idx: number; rate: NonNullable<(typeof m)["rate"]> } => m.rate !== null);
    if (measured.length > 1) {
      // Share in proportion to budget rate (#514): order by 24h runtime load per unit of
      // rate, so each runtime's load settles at its share of the combined rate. A
      // zero rate (rate-limited or exhausted) sorts last. Ties prefer the higher rate,
      // then keep the load order (model load, ladder, model index).
      const share = (m: (typeof measured)[number]) => {
        // tune rejects non-positive and non-finite overrides; still never let a bad stored
        // weight sort first or yield NaN.
        if (!(Number.isFinite(m.rate.ratePerHour) && m.rate.ratePerHour > 0)) return Number.POSITIVE_INFINITY;
        const s = prepaid[m.idx]!.runtimeLoad / m.rate.ratePerHour;
        return Number.isNaN(s) ? Number.POSITIVE_INFINITY : s;
      };
      const sorted = [...measured].sort((a, b) => {
        const sa = share(a);
        const sb = share(b);
        if (sa !== sb) return sa - sb;
        if (a.rate.ratePerHour !== b.rate.ratePerHour) return b.rate.ratePerHour - a.rate.ratePerHour;
        return a.idx - b.idx;
      });
      const after = sorted.map((m) => prepaid[m.idx]!);
      measured.forEach((m, k) => { prepaid[m.idx] = after[k]!; });
    }
    budgetWhy = budgetSuffix(prepaid, subs, budgets, usage);
  }

  const ordered = [...prepaid, ...api];
  const head = ordered[0]!;
  const headClass = head.cls === "prepaid" ? prepaid : api;

  const seenRuntimes = new Set<string>();
  const runtimeParts: string[] = [];
  for (const c of headClass) {
    if (seenRuntimes.has(c.tier.runtime)) continue;
    seenRuntimes.add(c.tier.runtime);
    runtimeParts.push(`${c.tier.runtime} ${fmt(loadOf(c.tier.runtime))}`);
  }
  const runtimeWhy = runtimeParts.length > 1
    ? `${runtimeParts[0]} vs ${runtimeParts.slice(1).join(", ")}`
    : runtimeParts[0]!;
  const heldBack = api.length > 0 && head.cls === "prepaid"
    ? `; api held back: ${[...new Set(api.map((c) => c.tier.name))].join(", ")}`
    : "";
  const why = `${label} (subscription, 24h tokens): ${head.tier.name} ${head.model}; ${runtimeWhy}${heldBack}${budgetWhy}`;

  return { order: ordered.map(({ tier, model, cls }) => ({ tier, model, cls })), why };
}
