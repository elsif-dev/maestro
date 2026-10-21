import { test } from "node:test";
import assert from "node:assert/strict";
import { expand, parseEntry } from "../../src/config/candidates.ts";

const tiers = [
  { name: "free-cloud", models: ["opencode/big-pickle", "opencode/nemotron-3-ultra-free"] },
  { name: "luna", models: ["gpt-6-luna"] },
];

test("parseEntry: bare tier", () => {
  assert.deepEqual(parseEntry("free-cloud", tiers), { tier: "free-cloud" });
});

test("parseEntry: tier/model where the model itself contains a slash", () => {
  assert.deepEqual(parseEntry("free-cloud/opencode/nemotron-3-ultra-free", tiers), {
    tier: "free-cloud",
    model: "opencode/nemotron-3-ultra-free",
  });
});

test("parseEntry: a model-looking entry with no known tier prefix is an unknown tier", () => {
  assert.deepEqual(parseEntry("opencode/big-pickle", tiers), { error: "unknown tier opencode/big-pickle" });
});

test("parseEntry: unknown model on a known tier", () => {
  assert.deepEqual(parseEntry("luna/gpt-9", tiers), { error: "unknown model gpt-9 on tier luna" });
});

test("expand: bare tier gives all its models in tier order; entries keep their order", () => {
  assert.deepEqual(expand(["luna", "free-cloud"], tiers), [
    { tier: "luna", model: "gpt-6-luna" },
    { tier: "free-cloud", model: "opencode/big-pickle" },
    { tier: "free-cloud", model: "opencode/nemotron-3-ultra-free" },
  ]);
});
