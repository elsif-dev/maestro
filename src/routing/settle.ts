import type { Config, Role, Runtime, Tier } from "../config/schema.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { RuntimeAdapter } from "../runtimes/runtime.ts";
import type { Probe } from "./probe.ts";
import { RoutingError } from "./resolve.ts";

export type Reason = "unreachable" | "grants" | "context" | "model_unavailable" | "rate_limited" | "provider_error";
export type Placement = { tier: Tier; model: string; fellBack: boolean; reason: null | Reason };
export type Adapters = (name: Runtime) => Pick<RuntimeAdapter, "canProvide" | "promptCountsTowardContext">;

export const HEALTH_TIMEOUT_MS = 2000;

/** A brief of `chars` characters at 4 characters per token fits in 75% of the context. Exactly 75% fits. */
export function fits(chars: number, tier: Tier): boolean {
  return chars / 4 <= 0.75 * tier.context;
}

/** Why `tier` cannot take the run, or null when it can. Checked in order: unreachable, grants, context. */
export async function skipReason(
  role: Role,
  tier: Tier,
  briefChars: number,
  probe: Probe,
  adapters: Adapters,
): Promise<"unreachable" | "grants" | "context" | null> {
  if (!probe.onPath(tier.runtime)) return "unreachable";
  if (tier.health !== undefined && !(await probe.healthy(tier.health, HEALTH_TIMEOUT_MS))) return "unreachable";
  const adapter = adapters(tier.runtime);
  if (!adapter.canProvide(role.access, role.grants)) return "grants";
  const chars = briefChars + (adapter.promptCountsTowardContext ? role.prompt.length : 0);
  if (!fits(chars, tier)) return "context";
  return null;
}

/** Move up the ladder from `tier` while it is unreachable, cannot provide the grants or cannot fit the brief. */
export async function settle(
  cfg: Config,
  role: Role,
  tier: Tier,
  briefChars: number,
  probe: Probe,
  adapters: Adapters = runtimeFor,
): Promise<Placement> {
  const start = cfg.tiers.findIndex((t) => t.name === tier.name);
  if (start < 0) throw new RoutingError(`unknown tier ${tier.name}`);
  let reason: Placement["reason"] = null;
  for (let i = start; i < cfg.tiers.length; i++) {
    const t = cfg.tiers[i]!;
    const why = await skipReason(role, t, briefChars, probe, adapters);
    if (why === null) return { tier: t, model: t.models[0]!, fellBack: i !== start, reason };
    reason = why;
  }
  throw new RoutingError(`${reason}: no tier at or above ${tier.name} can take this run`);
}
