import { MERGE_QUEUE_ROLE, type Config, type Role, type Tier } from "../config/schema.ts";
import type { ErrorKind } from "../runtimes/runtime.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Probe } from "./probe.ts";
import { type Adapters, type Placement, skipReason } from "./settle.ts";

/** A fallback placement; `note` says when a review had to come back to the runtime it reviews. */
export type After = Placement & { note?: string };

/**
 * The next placement after a failed attempt, or null when the run ends in error
 * (an `other` error, or nothing usable above). Unusable rungs are skipped.
 * A review (`reviewsRuntime`) takes the first option on another runtime among the
 * role's own options, then the ladder's, and only comes back to the reviewed runtime
 * when that group has no other runtime left.
 */
export async function after(
  cfg: Config,
  role: Role,
  prev: { tier: Tier; model: string; errorKind: ErrorKind; tried?: { tier: string; model: string }[]; reviewsRuntime?: string },
  briefChars: number,
  probe: Probe,
  adapters: Adapters = runtimeFor,
): Promise<After | null> {
  if (prev.errorKind === "other") return null;
  const at = cfg.tiers.findIndex((t) => t.name === prev.tier.name);
  if (at < 0) return null;
  const current = cfg.tiers[at]!;
  const reason = prev.errorKind === "model_unavailable" ? "model_unavailable" : prev.errorKind === "rate_limited" || prev.errorKind === "provider_error" ? prev.errorKind : "context";
  const tried = new Set((prev.tried ?? []).map((c) => `${c.tier}\0${c.model}`));
  const retryable = prev.errorKind === "rate_limited" || prev.errorKind === "provider_error" || prev.errorKind === "model_unavailable";
  // Never let the general ladder climb past this role's own allowlist onto an
  // intervening non-candidate tier such as sol, even transiently.
  const queueTiers = role.name === MERGE_QUEUE_ROLE ? new Set((role.candidates ?? []).map((c) => c.tier)) : null;

  /** Takes the first option on another runtime than the reviewed one, else the first one with a note. */
  async function choose(options: AsyncIterable<{ tier: Tier; model: string }>): Promise<After | null> {
    let same: { tier: Tier; model: string } | undefined;
    for await (const o of options) {
      if (prev.reviewsRuntime === undefined || o.tier.runtime !== prev.reviewsRuntime) return { ...o, fellBack: true, reason };
      same ??= o;
    }
    if (same === undefined) return null;
    return { ...same, fellBack: true, reason, note: `fell back to ${same.tier.name} ${same.model} on the reviewed runtime ${prev.reviewsRuntime}: no other runtime was usable` };
  }

  /** The tier's next models, then the role's own candidates. */
  async function* own(): AsyncGenerator<{ tier: Tier; model: string }> {
    if (!retryable) return;
    for (const model of current.models.slice(current.models.indexOf(prev.model) + 1)) {
      if (!tried.has(`${current.name}\0${model}`)) yield { tier: current, model };
    }
    for (const candidate of role.candidates ?? []) {
      if (tried.has(`${candidate.tier}\0${candidate.model}`)) continue;
      const tier = cfg.tiers.find((t) => t.name === candidate.tier);
      if (tier && (await skipReason(role, tier, briefChars, probe, adapters)) === null) yield { tier, model: candidate.model };
    }
  }

  /** Higher rungs of the general ladder. */
  async function* ladder(): AsyncGenerator<{ tier: Tier; model: string }> {
    for (let j = at + 1; j < cfg.tiers.length; j++) {
      const t = cfg.tiers[j]!;
      if (queueTiers && !queueTiers.has(t.name)) continue;
      // A rung with no more context would exceed it the same way.
      if (prev.errorKind === "context_exceeded" && t.context <= current.context) continue;
      if ((await skipReason(role, t, briefChars, probe, adapters)) === null) {
        const model = retryable ? t.models.find((m) => !tried.has(`${t.name}\0${m}`)) : t.models[0];
        if (model !== undefined) yield { tier: t, model };
      }
    }
  }

  // The role's own options come before the general ladder, even for a review.
  return (await choose(own())) ?? choose(ladder());
}
