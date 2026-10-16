import type { Config, Role, Tier } from "../config/schema.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Probe } from "./probe.ts";
import { type Adapters, type Placement, skipReason } from "./settle.ts";

export type ErrorKind = "model_unavailable" | "context_exceeded" | "other";

/**
 * The next placement after a failed attempt, or null when the run ends in error
 * (an `other` error, or nothing usable above). Unusable rungs are skipped.
 */
export async function after(
  cfg: Config,
  role: Role,
  prev: { tier: Tier; model: string; errorKind: ErrorKind },
  briefChars: number,
  probe: Probe,
  adapters: Adapters = runtimeFor,
): Promise<Placement | null> {
  if (prev.errorKind === "other") return null;
  const at = cfg.tiers.findIndex((t) => t.name === prev.tier.name);
  if (at < 0) return null;
  const current = cfg.tiers[at]!;
  const reason = prev.errorKind === "model_unavailable" ? "model_unavailable" : "context";

  if (prev.errorKind === "model_unavailable") {
    const i = current.models.indexOf(prev.model);
    const next = i >= 0 ? current.models[i + 1] : undefined;
    if (next !== undefined) return { tier: current, model: next, fellBack: true, reason };
  }
  for (let j = at + 1; j < cfg.tiers.length; j++) {
    const t = cfg.tiers[j]!;
    // A rung with no more context would exceed it the same way.
    if (prev.errorKind === "context_exceeded" && t.context <= current.context) continue;
    if ((await skipReason(role, t, briefChars, probe, adapters)) === null) {
      return { tier: t, model: t.models[0]!, fellBack: true, reason };
    }
  }
  return null;
}
