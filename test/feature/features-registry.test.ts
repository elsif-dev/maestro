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

  // auto_merge varies the same way as merge_queue, independently of it (it has no auto-detection).
  const amFromConfigYml = resolveFeatures(FEATURE_REGISTRY, { auto_merge: false }, {}, {});
  const amConfig = amFromConfigYml.find((f) => f.name === "auto_merge");
  assert.equal(amConfig?.value, false);
  assert.equal(amConfig?.source, "config.yml");

  const amFromLocal = resolveFeatures(FEATURE_REGISTRY, { auto_merge: false }, { auto_merge: true }, {});
  const amLocal = amFromLocal.find((f) => f.name === "auto_merge");
  assert.equal(amLocal?.value, true);
  assert.equal(amLocal?.source, "config.local.yml");

  // Both keys set independently, in config.yml and config.local.yml together.
  const both = resolveFeatures(FEATURE_REGISTRY, { merge_queue: false, auto_merge: false }, { auto_merge: true }, {});
  assert.deepEqual(both.find((f) => f.name === "merge_queue"), { name: "merge_queue", value: false, source: "config.yml" });
  assert.deepEqual(both.find((f) => f.name === "auto_merge"), { name: "auto_merge", value: true, source: "config.local.yml" });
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
