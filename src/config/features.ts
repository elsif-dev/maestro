export type FeatureSource = "default" | "config.yml" | "config.local.yml" | "auto-detected";
export type DetectionFacts = Record<string, { value: boolean; note: string } | undefined>;
export type FeatureToggle = {
  name: string;
  default: boolean;
  description: string;
  /** Pure: maps already-gathered facts to an auto-detected value+note, or undefined for no opinion. */
  detect?: (facts: DetectionFacts) => { value: boolean; note: string } | undefined;
};
export type FeatureResolution = { name: string; value: boolean; source: FeatureSource; note?: string };

export const FEATURE_REGISTRY: FeatureToggle[] = [
  {
    name: "merge_queue",
    default: true,
    description: "Maestro's own merge queue (dispatch, batching and the driver). Disable to hand merges to a human or another automation entirely.",
    detect: (facts) => facts.merge_queue,
  },
  {
    name: "auto_merge",
    default: true,
    description: "Let pr_merge/pr merge complete without a human present. Disable to require a human-initiated merge (pr merge --user-requested).",
  },
];

/** Applies `default < auto-detected < config.yml < config.local.yml` exactly once; the only place that does. */
export function resolveFeatures(
  registry: FeatureToggle[],
  committed: Partial<Record<string, boolean>>,
  local: Partial<Record<string, boolean>>,
  facts: DetectionFacts,
): FeatureResolution[] {
  return registry.map((toggle) => {
    let value = toggle.default;
    let source: FeatureSource = "default";
    let note: string | undefined;

    const detected = toggle.detect?.(facts);
    if (detected !== undefined) {
      value = detected.value;
      source = "auto-detected";
      note = detected.note;
    }
    if (committed[toggle.name] !== undefined) {
      value = committed[toggle.name]!;
      source = "config.yml";
      note = undefined;
    }
    if (local[toggle.name] !== undefined) {
      value = local[toggle.name]!;
      source = "config.local.yml";
      note = undefined;
    }

    const resolution: FeatureResolution = { name: toggle.name, value, source };
    if (note !== undefined) resolution.note = note;
    return resolution;
  });
}

export function listFeatures(resolutions: FeatureResolution[]): FeatureResolution[] {
  return resolutions;
}
