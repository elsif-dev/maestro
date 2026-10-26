import { MERGE_QUEUE_ROLE, type Config, type Role, type Tier } from "../config/schema.ts";
import { RATE_LIMIT_COOLDOWN_MS } from "../budget/effective.ts";
import type { BudgetSnapshot } from "../budget/source.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Probe } from "./probe.ts";
import { RoutingError, resolve } from "./resolve.ts";
import { rotate, subscriptions } from "./rotate.ts";
import { settle, skipReason, type Adapters, type Placement } from "./settle.ts";
import type { ModelUsage } from "../store/store.ts";

export type PickOpts = {
  requested?: string;
  reviewsRuntime?: string;
  reviewsMissing?: string;
  usage: ModelUsage[];
  now?: number;
  briefChars: number;
  probe: Probe;
  adapters?: Adapters;
  budgets?: { snapshots: Map<string, BudgetSnapshot>; overrides: Map<string, number> };
};
export type Pick = Placement & { requested: string; why: string };

export const USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;
export { RATE_LIMIT_COOLDOWN_MS };

function skipNote(skipped: { name: string; reason: string }[], chosenName: string): string {
  const others = skipped.filter((s) => s.name !== chosenName);
  if (others.length === 0) return "";
  return `; skipped ${others.map((s) => `${s.name} (${s.reason})`).join(", ")}`;
}

/** Pick a tier and model for `role`: an explicit tier, then the role default, then rotation over its candidates. */
export async function pick(cfg: Config, role: Role, o: PickOpts): Promise<Pick> {
  const missingNote = o.reviewsMissing !== undefined ? `; review target ${o.reviewsMissing} not found` : "";
  const adapters = o.adapters ?? runtimeFor;

  // The merge-queue role picks only sonnet then eligible opus: one candidate per tier,
  // never a per-model duplicate that could let the fallback selector wander off that allowlist.
  let candidates = role.candidates;
  if (role.name === MERGE_QUEUE_ROLE && candidates !== undefined) {
    const seen = new Set<string>();
    candidates = candidates.filter((c) => (seen.has(c.tier) ? false : (seen.add(c.tier), true)));
  }

  // An explicit --tier would otherwise bypass the candidate allowlist entirely (resolve()
  // accepts any configured tier name), so the queue role rejects anything off its ladder.
  if (role.name === MERGE_QUEUE_ROLE && o.requested !== undefined) {
    const allowed = new Set((candidates ?? []).map((c) => c.tier));
    if (!allowed.has(o.requested)) {
      throw new RoutingError(`${role.name}: ${o.requested} is not one of its candidate tiers (${[...allowed].join(", ")})`);
    }
  }

  if (o.requested !== undefined || role.default_tier !== undefined) {
    const tier = resolve(cfg, role, o.requested);
    const p = await settle(cfg, role, tier, o.briefChars, o.probe, o.adapters);
    const why = (o.requested !== undefined ? "requested" : "role default") + missingNote;
    return { ...p, requested: tier.name, why };
  }

  if (candidates === undefined || candidates.length === 0) {
    throw new RoutingError(`${role.name}: no tier given and no default; pass --tier`);
  }

  const tierByName = new Map(cfg.tiers.map((t) => [t.name, t]));
  const allCandidates = candidates
    .map((c) => ({ tier: tierByName.get(c.tier), model: c.model }))
    .filter((c): c is { tier: Tier; model: string } => c.tier !== undefined);

  const skipCache = new Map<string, Promise<"unreachable" | "grants" | "context" | null>>();
  const check = (t: Tier) => {
    let p = skipCache.get(t.name);
    if (p === undefined) {
      p = skipReason(role, t, o.briefChars, o.probe, adapters);
      skipCache.set(t.name, p);
    }
    return p;
  };

  const skipped: { name: string; reason: string }[] = [];
  const usable: { tier: Tier; model: string }[] = [];
  for (const c of allCandidates) {
    const reason = await check(c.tier);
    if (reason === null) usable.push(c);
    else if (!skipped.some((s) => s.name === c.tier.name)) skipped.push({ name: c.tier.name, reason });
  }

  let reviewNote = "";
  let scored = usable;
  if (o.reviewsRuntime !== undefined) {
    const others = usable.filter((c) => c.tier.runtime !== o.reviewsRuntime);
    if (others.length > 0) {
      scored = others;
      reviewNote = `; other runtime than ${o.reviewsRuntime}`;
    }
  }

  const label = role.models ? "rotation" : `rotation ${role.weight ?? "pool"}`;
  const subs = subscriptions(cfg.billing);

  const budgets = o.budgets !== undefined && o.now !== undefined
    ? { snapshots: o.budgets.snapshots, overrides: o.budgets.overrides, now: o.now }
    : undefined;

  if (scored.length > 0) {
    const ranking = rotate(scored, o.usage, subs, cfg.tiers, label, budgets);
    const cooled = (c: { tier: Tier; model: string }) => o.now !== undefined && (o.usage.find((u) => u.runtime === c.tier.runtime && u.tier === c.tier.name && u.model === c.model)?.rateLimitedAt ?? -Infinity) > o.now - RATE_LIMIT_COOLDOWN_MS;
    const cooledCandidates = scored.filter(cooled);
    const uncooledCandidates = scored.filter((c) => !cooled(c));
    const ordered = uncooledCandidates.length > 0
      ? [...ranking.order.filter((c) => !cooled(c)), ...ranking.order.filter(cooled)]
      : ranking.order;
    const head = ordered[0]!;
    const cooldownNote = cooledCandidates.length > 0
      ? `; cooling down: ${cooledCandidates.map((c) => `${c.tier.name} ${c.model} (rate limited)`).join(", ")}`
      : "";
    const why = ranking.why + cooldownNote + skipNote(skipped, head.tier.name) + reviewNote + missingNote;
    return { tier: head.tier, model: head.model, fellBack: false, reason: null, requested: head.tier.name, why };
  }

  const ranking = rotate(allCandidates, o.usage, subs, cfg.tiers, label, budgets);
  const start = ranking.order[0]!;
  const p = await settle(cfg, role, start.tier, o.briefChars, o.probe, o.adapters);
  const why = ranking.why + skipNote(skipped, start.tier.name) + reviewNote + missingNote;
  return { ...p, requested: start.tier.name, why };
}
