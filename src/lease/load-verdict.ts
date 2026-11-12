export type LoadObservation = { at: number; valid: boolean; load1?: number; threshold?: number };
export type LoadVerdict = { attributable: boolean; reason: "above_threshold" | "below_threshold" | "no_eligible_reading" | "invalid_reading" | "ineligible_outcome"; failureAt: number | null; matchingReading?: { at: number; load1: number; threshold: number } };

export const LOAD_LOOKBACK_MS = 60_000;

export function resolveLoadVerdict(eligible: boolean, failureAt: number | null, trail: LoadObservation[], instant: LoadObservation | null): LoadVerdict {
  if (!eligible) return { attributable: false, reason: "ineligible_outcome", failureAt: null };
  const candidates = [...trail, ...(instant ? [instant] : [])].filter((observation) =>
    failureAt !== null && observation.at >= failureAt - LOAD_LOOKBACK_MS && observation.at <= failureAt);
  if (candidates.length === 0) return { attributable: false, reason: "no_eligible_reading", failureAt };
  const valid = candidates.filter((observation): observation is LoadObservation & { load1: number; threshold: number } =>
    observation.valid && Number.isFinite(observation.load1) && observation.load1! >= 0 && Number.isFinite(observation.threshold) && observation.threshold! > 0);
  if (valid.length === 0) return { attributable: false, reason: "invalid_reading", failureAt };
  const matching = valid.filter((observation) => observation.load1 > observation.threshold).sort((a, b) => b.load1 - a.load1)[0];
  if (matching) return { attributable: true, reason: "above_threshold", failureAt, matchingReading: { at: matching.at, load1: matching.load1, threshold: matching.threshold } };
  return { attributable: false, reason: "below_threshold", failureAt };
}
