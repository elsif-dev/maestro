import type { Config, Role, Tier } from "../config/schema.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Probe } from "./probe.ts";
import { RoutingError, resolve } from "./resolve.ts";
import { settle, skipReason, type Adapters, type Placement } from "./settle.ts";

export type PickOpts = {
  requested?: string;
  reviewsRuntime?: string;
  reviewsMissing?: string;
  usage: Map<string, number>;
  briefChars: number;
  probe: Probe;
  adapters?: Adapters;
};
export type Pick = Placement & { requested: string; why: string };

export const USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;

function poolWhy(weight: string, chosen: Tier, candidates: Tier[], usage: Map<string, number>): string {
  if (candidates.length === 1) return `pool ${weight}: ${chosen.name} (only candidate)`;
  const chosenUsage = usage.get(chosen.name) ?? 0;
  const others = candidates
    .filter((t) => t.name !== chosen.name)
    .map((t) => `${t.name} ${usage.get(t.name) ?? 0}`)
    .join(", ");
  return `pool ${weight}: ${chosen.name} least used (${chosenUsage} vs ${others} in 24h)`;
}

function skipNote(skipped: { name: string; reason: string }[], chosenName: string): string {
  const others = skipped.filter((s) => s.name !== chosenName);
  if (others.length === 0) return "";
  return `; skipped ${others.map((s) => `${s.name} (${s.reason})`).join(", ")}`;
}

/** Pick a tier for `role`: an explicit tier, then the role default, then the least-used usable member of its pool. */
export async function pick(cfg: Config, role: Role, o: PickOpts): Promise<Pick> {
  const missingNote = o.reviewsMissing !== undefined ? `; review target ${o.reviewsMissing} not found` : "";
  const adapters = o.adapters ?? runtimeFor;

  if (o.requested !== undefined || role.default_tier !== undefined) {
    const tier = resolve(cfg, role, o.requested);
    const p = await settle(cfg, role, tier, o.briefChars, o.probe, o.adapters);
    const why = (o.requested !== undefined ? "requested" : "role default") + missingNote;
    return { ...p, requested: tier.name, why };
  }

  if (role.pool === undefined) {
    throw new RoutingError(`${role.name}: no tier given and no default; pass --tier`);
  }

  const order = new Map(cfg.tiers.map((t, i) => [t.name, i]));
  if (role.floor !== undefined && !order.has(role.floor)) {
    throw new RoutingError(`unknown tier ${role.floor}`);
  }
  const floorRank = role.floor !== undefined ? order.get(role.floor) : undefined;
  const poolTiers = role.pool
    .map((n) => cfg.tiers.find((t) => t.name === n))
    .filter((t): t is Tier => t !== undefined);

  let candidates = floorRank === undefined ? poolTiers : poolTiers.filter((t) => order.get(t.name)! >= floorRank);
  if (candidates.length === 0) {
    const floorTier = cfg.tiers.find((t) => t.name === role.floor)!;
    candidates = [floorTier];
  }

  const skipCache = new Map<string, Promise<"unreachable" | "grants" | "context" | null>>();
  const check = (t: Tier) => {
    let p = skipCache.get(t.name);
    if (p === undefined) {
      p = skipReason(role, t, o.briefChars, o.probe, adapters);
      skipCache.set(t.name, p);
    }
    return p;
  };

  let reviewNote = "";
  if (o.reviewsRuntime !== undefined) {
    const others = candidates.filter((t) => t.runtime !== o.reviewsRuntime);
    let anyOtherUsable = false;
    for (const t of others) {
      if ((await check(t)) === null) {
        anyOtherUsable = true;
        break;
      }
    }
    if (anyOtherUsable) {
      candidates = others;
      reviewNote = `; other runtime than ${o.reviewsRuntime}`;
    }
  }

  const sorted = [...candidates].sort((a, b) => {
    const ua = o.usage.get(a.name) ?? 0;
    const ub = o.usage.get(b.name) ?? 0;
    return ua !== ub ? ua - ub : order.get(a.name)! - order.get(b.name)!;
  });

  const weight = role.weight ?? "pool";
  const skipped: { name: string; reason: string }[] = [];

  for (const t of sorted) {
    const reason = await check(t);
    if (reason === null) {
      const why = poolWhy(weight, t, sorted, o.usage) + skipNote(skipped, t.name) + reviewNote + missingNote;
      return { tier: t, model: t.models[0]!, fellBack: false, reason: null, requested: t.name, why };
    }
    skipped.push({ name: t.name, reason });
  }

  const start = sorted[0]!;
  const p = await settle(cfg, role, start, o.briefChars, o.probe, o.adapters);
  const why = poolWhy(weight, start, sorted, o.usage) + skipNote(skipped, start.name) + reviewNote + missingNote;
  return { ...p, requested: start.name, why };
}
