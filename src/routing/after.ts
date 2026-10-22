import type { Config, Role, Tier } from "../config/schema.ts";
import type { ErrorKind } from "../runtimes/runtime.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Probe } from "./probe.ts";
import { type Adapters, type Placement, skipReason } from "./settle.ts";

/**
 * The next placement after a failed attempt, or null when the run ends in error
 * (an `other` error, or nothing usable above). Unusable rungs are skipped.
 */
export async function after(
  cfg: Config,
  role: Role,
  prev: { tier: Tier; model: string; errorKind: ErrorKind; tried?: { tier: string; model: string }[] },
  briefChars: number,
  probe: Probe,
  adapters: Adapters = runtimeFor,
): Promise<Placement | null> {
  if (prev.errorKind === "other") return null;
  const at = cfg.tiers.findIndex((t) => t.name === prev.tier.name);
  if (at < 0) return null;
  const current = cfg.tiers[at]!;
  const reason = prev.errorKind === "model_unavailable" ? "model_unavailable" : prev.errorKind === "rate_limited" || prev.errorKind === "provider_error" ? prev.errorKind : "context";
  const tried = new Set((prev.tried ?? []).map((c) => `${c.tier}\0${c.model}`));

  if (prev.errorKind === "rate_limited" || prev.errorKind === "provider_error") {
    const next = current.models.slice(current.models.indexOf(prev.model) + 1).find((model) => !tried.has(`${current.name}\0${model}`));
    if (next !== undefined) return { tier: current, model: next, fellBack: true, reason };
    if (role.candidates !== undefined) {
      for (const candidate of role.candidates) {
        if (tried.has(`${candidate.tier}\0${candidate.model}`)) continue;
        const tier = cfg.tiers.find((t) => t.name === candidate.tier);
        if (tier && (await skipReason(role, tier, briefChars, probe, adapters)) === null) {
          return { tier, model: candidate.model, fellBack: true, reason };
        }
      }
    }
  }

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
      const model = prev.errorKind === "rate_limited" || prev.errorKind === "provider_error" ? t.models.find((m) => !tried.has(`${t.name}\0${m}`)) : t.models[0];
      if (model !== undefined) return { tier: t, model, fellBack: true, reason };
    }
  }
  return null;
}
