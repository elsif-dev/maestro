export type FeatureSource = "default" | "config.yml" | "config.local.yml" | "auto-detected";
export type DetectionFacts = Record<string, { value: boolean; note: string } | undefined>;
export type FeatureToggle = {
  name: string;
  default: boolean;
  description: string;
  detect?: (facts: DetectionFacts) => { value: boolean; note: string } | undefined;
};
export type FeatureResolution = { name: string; value: boolean; source: FeatureSource; note?: string };

export const FEATURE_REGISTRY: FeatureToggle[] = [];

export function resolveFeatures(
  _registry: FeatureToggle[],
  _committed: Partial<Record<string, boolean>>,
  _local: Partial<Record<string, boolean>>,
  _facts: DetectionFacts,
): FeatureResolution[] {
  throw new Error("resolveFeatures not implemented");
}

export function listFeatures(_resolutions: FeatureResolution[]): FeatureResolution[] {
  throw new Error("listFeatures not implemented");
}
