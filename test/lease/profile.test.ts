import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildProfile, PROFILE_MIN_SAMPLES, PROFILE_SAMPLE_CAP, PROFILE_WINDOW_MS, type ProfileSample,
} from "../../src/lease/profile.ts";

const nowMs = 10_000_000;

function samples(count: number, spacingMs = 1_000): ProfileSample[] {
  return Array.from({ length: count }, (_, index) => ({
    atMs: nowMs - (count - index) * spacingMs,
    cores: index + 1,
    rssBytes: (index + 1) * 1_000,
    durationMs: (index + 1) * 100,
  }));
}

test("S4 profile bounds are the fixed median/p90/window constants", () => {
  assert.equal(PROFILE_MIN_SAMPLES, 3);
  assert.equal(PROFILE_SAMPLE_CAP, 10);
  assert.equal(PROFILE_WINDOW_MS, 14 * 24 * 60 * 60 * 1000);
});

test("S4 a profile needs PROFILE_MIN_SAMPLES samples", () => {
  for (const count of [0, 1, 2]) {
    assert.equal(buildProfile(samples(count), nowMs), undefined, `${count} samples`);
  }
});

test("S4 median and p90 are computed for cores, RSS, and duration", () => {
  const profile = buildProfile(samples(PROFILE_MIN_SAMPLES), nowMs);
  assert.ok(profile);
  assert.deepEqual(
    [profile.count, profile.medianCores, profile.p90Cores, profile.medianRssBytes, profile.p90RssBytes, profile.medianDurationMs, profile.p90DurationMs],
    [3, 2, 3, 2_000, 3_000, 200, 300],
  );
});

test("S4 only the newest PROFILE_SAMPLE_CAP samples feed the profile", () => {
  const all = samples(PROFILE_SAMPLE_CAP + 5);
  const profile = buildProfile(all, nowMs);
  assert.ok(profile);
  // The ten retained samples carry cores 6..15, RSS 6000..15000, durations 600..1500.
  assert.deepEqual(
    [profile.count, profile.medianCores, profile.p90Cores, profile.medianRssBytes, profile.p90RssBytes, profile.medianDurationMs, profile.p90DurationMs],
    [10, 10.5, 14, 10_500, 14_000, 1_050, 1_400],
  );
});

test("S5 samples older than PROFILE_WINDOW_MS are excluded even when the count cap would keep them", () => {
  const stale = samples(PROFILE_MIN_SAMPLES, PROFILE_WINDOW_MS + 10_000).map((sample) => ({
    ...sample, cores: 100, rssBytes: 999_999, durationMs: 999_999,
  }));
  const fresh = samples(PROFILE_MIN_SAMPLES);
  const profile = buildProfile([...stale, ...fresh], nowMs);
  assert.ok(profile);
  assert.deepEqual(
    [profile.count, profile.medianCores, profile.p90Cores, profile.medianRssBytes, profile.p90RssBytes, profile.medianDurationMs, profile.p90DurationMs],
    [3, 2, 3, 2_000, 3_000, 200, 300],
  );
});
