import type { Config } from "../config/schema.ts";
import type { Store } from "../store/store.ts";
import { UsageError } from "../dispatch/launch.ts";
import { WATCH_PRICE, WATCH_TIER } from "../runtimes/watch.ts";
import { cost, type Price, type Tokens } from "./price.ts";

export type CostRow = {
  group: string;
  tier: string;
  model: string;
  runs: number;
  /** Percentage of distinct filtered runs represented by this runtime. */
  share?: number;
  tokens: Tokens;
  /** null when the price is unknown. */
  cost: number | null;
  /** The reference tier's price for the same tokens, minus `cost`; null when either is unknown. */
  saving: number | null;
};

export type CostBy = "tier" | "model" | "runtime" | `tag:${string}`;

const KINDS = ["input", "output", "cache_read", "cache_write"] as const;
const zero = (): Tokens => ({ input: 0, output: 0, cache_read: 0, cache_write: 0 });

type Acc = {
  group: string;
  tiers: Set<string>;
  models: Set<string>;
  runs: Set<string>;
  tokens: Tokens;
  price: (number | null)[];
  ref: (number | null)[];
};

/** The configured tier's price, or the built-in watch tier's (zero) when `tier` is it. */
function priceOf(cfg: Config, tier: string): Price | undefined {
  return tier === WATCH_TIER ? WATCH_PRICE : cfg.tiers.find((t) => t.name === tier)?.price;
}

/**
 * Cost rows over every attempt of the matching runs (failed ones count). By
 * "tier" there is a row per tier and model; by "model" or a tag, one per
 * value, with the tiers and models seen joined by ",".
 */
export function costRows(
  cfg: Config,
  store: Store,
  o: { since?: string; tags?: Record<string, string>; by: CostBy },
): CostRow[] {
  let since: number | undefined;
  if (o.since !== undefined) {
    since = Date.parse(o.since);
    if (Number.isNaN(since)) throw new UsageError(`bad --since ${o.since}; use a date such as 2026-10-01`);
  }
  const ref = cfg.reference_tier === undefined ? undefined : cfg.tiers.find((t) => t.name === cfg.reference_tier)?.price;
  const groups = new Map<string, Acc>();
  const runs = store.listRuns({ since, tags: o.tags });
  const totalRuns = new Set(runs.map((run) => run.id)).size;
  for (const run of runs) {
    for (const a of store.attempts(run.id)) {
      const key = o.by === "tier" ? `${a.tier}\0${a.model}`
        : o.by === "model" ? a.model
        : o.by === "runtime" ? a.runtime
        : (run.tags[o.by.slice(4)] ?? "(none)");
      let g = groups.get(key);
      if (!g) {
        const label = o.by === "tier" ? a.tier : key;
        g = { group: label, tiers: new Set(), models: new Set(), runs: new Set(), tokens: zero(), price: [], ref: [] };
        groups.set(key, g);
      }
      g.tiers.add(a.tier);
      g.models.add(a.model);
      g.runs.add(run.id);
      if (a.tokens === undefined) continue; // produced nothing: costs nothing
      for (const k of KINDS) g.tokens[k] += a.tokens[k] ?? 0;
      g.price.push(cost(a.tokens, priceOf(cfg, a.tier)));
      g.ref.push(ref ? cost(a.tokens, ref) : null);
    }
  }
  const sum = (xs: (number | null)[]): number | null =>
    xs.some((x) => x === null) ? null : xs.reduce<number>((s, x) => s + (x as number), 0);
  const rank = (t: string) => {
    const i = cfg.tiers.findIndex((x) => x.name === t);
    return i < 0 ? Infinity : i;
  };
  return [...groups.values()]
    .map((g): CostRow => {
      const c = sum(g.price);
      const r = ref ? sum(g.ref) : null;
      return {
        group: g.group,
        tier: [...g.tiers].join(","),
        model: [...g.models].join(","),
        runs: g.runs.size,
        ...(o.by === "runtime" ? { share: totalRuns === 0 ? 0 : Math.round((g.runs.size / totalRuns) * 1000) / 10 } : {}),
        tokens: g.tokens,
        cost: c,
        saving: c === null || r === null ? null : r - c,
      };
    })
    .sort((a, b) => o.by === "runtime"
      ? b.runs - a.runs || a.group.localeCompare(b.group)
      : rank(a.tier.split(",")[0]!) - rank(b.tier.split(",")[0]!) || a.group.localeCompare(b.group) || a.model.localeCompare(b.model));
}

const money = (n: number | null): string => (n === null ? "unknown" : "$" + n.toFixed(6));

type BillingEntry = { mode?: string; plan?: string; fee?: number; as_of?: unknown };

function footer(billing: unknown): string[] {
  if (!billing || typeof billing !== "object") return [];
  const lines: string[] = [];
  for (const [provider, rec] of Object.entries(billing as Record<string, BillingEntry>)) {
    if (rec?.mode !== "subscription") continue;
    const fee = rec.fee === undefined ? "" : " ($" + rec.fee + "/month)";
    const asOf = rec.as_of === undefined ? "" : ", as of " + (rec.as_of instanceof Date ? rec.as_of.toISOString().slice(0, 10) : String(rec.as_of));
    lines.push(provider + ": " + (rec.plan ?? "subscription") + fee + asOf);
  }
  return lines;
}

/** A fixed-width table of rows; the billing footer appears only when `billing` has subscriptions. */
export function costTable(rows: CostRow[], billing?: unknown): string {
  const f = (s: string, w: number) => s.padEnd(w);
  const n = (v: number, w: number) => String(v).padStart(w);
  const hasShare = rows.some((r) => r.share !== undefined);
  const lines = [
    `  ${f("group", 15)} ${f("tier", 15)} ${f("model", 22)} ${"runs".padStart(6)}${hasShare ? ` ${"share".padStart(7)}` : ""} ${"input".padStart(10)} ${"output".padStart(10)} ${"cached".padStart(10)} ${"cost".padStart(12)} ${"saving".padStart(12)}`,
    ...rows.map((r) =>
      `  ${f(r.group, 15)} ${f(r.tier, 15)} ${f(r.model, 22)} ${n(r.runs, 6)}${hasShare ? ` ${(r.share ?? 0).toFixed(1).padStart(6)}%` : ""} ${n(r.tokens.input, 10)} ${n(r.tokens.output, 10)} ${n(r.tokens.cache_read + r.tokens.cache_write, 10)} ${money(r.cost).padStart(12)} ${(r.saving === null ? "" : money(r.saving)).padStart(12)}`),
  ];
  const foot = footer(billing);
  if (foot.length) lines.push("", ...foot);
  return lines.join("\n");
}
