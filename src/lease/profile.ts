export const PROFILE_MIN_SAMPLES = 3;
export const PROFILE_SAMPLE_CAP = 10;
export const PROFILE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export type ProfileSample = { atMs: number; cores: number; rssBytes: number; durationMs: number };
export type Profile = {
  count: number;
  medianCores: number;
  p90Cores: number;
  medianRssBytes: number;
  p90RssBytes: number;
  medianDurationMs: number;
  p90DurationMs: number;
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

// Nearest-rank percentile: the smallest value whose rank covers 90% of the sample.
function p90(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.9) - 1]!;
}

export function buildProfile(samples: ProfileSample[], nowMs: number): Profile | undefined {
  const recent = samples
    .filter(sample => sample.atMs >= nowMs - PROFILE_WINDOW_MS)
    .sort((a, b) => b.atMs - a.atMs)
    .slice(0, PROFILE_SAMPLE_CAP);
  if (recent.length < PROFILE_MIN_SAMPLES) return undefined;
  return {
    count: recent.length,
    medianCores: median(recent.map(sample => sample.cores)),
    p90Cores: p90(recent.map(sample => sample.cores)),
    medianRssBytes: median(recent.map(sample => sample.rssBytes)),
    p90RssBytes: p90(recent.map(sample => sample.rssBytes)),
    medianDurationMs: median(recent.map(sample => sample.durationMs)),
    p90DurationMs: p90(recent.map(sample => sample.durationMs)),
  };
}
