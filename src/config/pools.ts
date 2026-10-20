import type { Weight } from "./schema.ts";

const WEIGHT_NAMES = ["light", "standard", "heavy"] as const;

/** A `weights.<w>` value as written in YAML: one tier name, or a list of them. */
export function asPool(v: string | string[]): string[] {
  return Array.isArray(v) ? v : [v];
}

/** Normalise raw `weights` (each key a name or a list) to lists, deriving the default when the key is wholly absent. */
export function normalizeWeights(
  w: Partial<Record<Weight, string | string[]>> | undefined,
  tierNames: string[],
): Partial<Record<Weight, string[]>> {
  if (w === undefined) return derivePools(tierNames);
  const out: Partial<Record<Weight, string[]>> = {};
  for (const weight of WEIGHT_NAMES) {
    const v = w[weight];
    if (v !== undefined) out[weight] = asPool(v);
  }
  return out;
}

/**
 * Derive the three pools from the tier ladder (cheapest first) when a
 * project's config has no `weights` key at all. See the tier pools spec,
 * "Derived default".
 */
export function derivePools(tierNames: string[]): Record<Weight, string[]> {
  const ladder = tierNames.length >= 3 ? tierNames.slice(0, -1) : tierNames.slice();
  const n = ladder.length;
  const w = Math.ceil(n / 3);
  return {
    light: ladder.slice(0, w),
    heavy: ladder.slice(n - w, n),
    standard: ladder.slice(w - 1, n - w + 1),
  };
}
