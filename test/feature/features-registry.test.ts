import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FEATURE_REGISTRY, resolveFeatures, listFeatures } from "../../src/config/features.ts";
import type { FeatureToggle, DetectionFacts } from "../../src/config/features.ts";

test("S16: merge_queue and auto_merge resolve with the correct value/source/note across default, config.yml, config.local.yml and auto-detected", () => {
  const defaults = resolveFeatures(FEATURE_REGISTRY, {}, {}, {});
  assert.deepEqual(defaults.find((f) => f.name === "merge_queue"), { name: "merge_queue", value: true, source: "default" });
  assert.deepEqual(defaults.find((f) => f.name === "auto_merge"), { name: "auto_merge", value: true, source: "default" });

  const fromConfigYml = resolveFeatures(FEATURE_REGISTRY, { merge_queue: false }, {}, {});
  const mqConfig = fromConfigYml.find((f) => f.name === "merge_queue");
  assert.equal(mqConfig?.value, false);
  assert.equal(mqConfig?.source, "config.yml");

  const fromLocal = resolveFeatures(FEATURE_REGISTRY, { merge_queue: false }, { merge_queue: true }, {});
  const mqLocal = fromLocal.find((f) => f.name === "merge_queue");
  assert.equal(mqLocal?.value, true);
  assert.equal(mqLocal?.source, "config.local.yml");

  const detected: DetectionFacts = { merge_queue: { value: false, note: "auto: GitHub merge queue detected on main" } };
  const autoDetected = resolveFeatures(FEATURE_REGISTRY, {}, {}, detected);
  const mqAuto = autoDetected.find((f) => f.name === "merge_queue");
  assert.equal(mqAuto?.value, false);
  assert.equal(mqAuto?.source, "auto-detected");
  assert.equal(mqAuto?.note, "auto: GitHub merge queue detected on main");

  // Precedence: default < auto-detected < config.yml < config.local.yml.
  const configBeatsAuto = resolveFeatures(FEATURE_REGISTRY, { merge_queue: true }, {}, detected);
  const mqOverride = configBeatsAuto.find((f) => f.name === "merge_queue");
  assert.equal(mqOverride?.value, true);
  assert.equal(mqOverride?.source, "config.yml");
});

test("S17: a dummy toggle registered only in a test registry is listed by the production listFeatures function, with no per-toggle branch in the listing code", () => {
  const dummy: FeatureToggle = { name: "dummy_toggle", default: true, description: "test-only toggle" };
  const registry = [...FEATURE_REGISTRY, dummy];
  const resolutions = resolveFeatures(registry, {}, {}, {});
  const listed = listFeatures(resolutions);
  assert.deepEqual(listed.find((f) => f.name === "dummy_toggle"), { name: "dummy_toggle", value: true, source: "default" });

  const source = readFileSync(new URL("../../src/config/features.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /dummy_toggle/);
});
