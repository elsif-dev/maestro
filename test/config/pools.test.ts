import { test } from "node:test";
import assert from "node:assert/strict";
import { asPool, derivePools } from "../../src/config/pools.ts";

test("derivePools: a single tier is every pool", () => {
  assert.deepEqual(derivePools(["a"]), { light: ["a"], standard: ["a"], heavy: ["a"] });
});

test("derivePools: two tiers split light/heavy, standard spans both", () => {
  assert.deepEqual(derivePools(["a", "b"]), { light: ["a"], standard: ["a", "b"], heavy: ["b"] });
});

test("derivePools: three tiers drop the most expensive, then behave like two", () => {
  assert.deepEqual(derivePools(["a", "b", "c"]), { light: ["a"], standard: ["a", "b"], heavy: ["b"] });
});

test("derivePools: four tiers", () => {
  assert.deepEqual(derivePools(["a", "b", "c", "d"]), { light: ["a"], standard: ["a", "b", "c"], heavy: ["c"] });
});

test("derivePools: five tiers", () => {
  assert.deepEqual(derivePools(["a", "b", "c", "d", "e"]), { light: ["a", "b"], standard: ["b", "c"], heavy: ["c", "d"] });
});

test("derivePools: seven tiers", () => {
  assert.deepEqual(derivePools(["a", "b", "c", "d", "e", "f", "g"]), {
    light: ["a", "b"],
    standard: ["b", "c", "d", "e"],
    heavy: ["e", "f"],
  });
});

test("derivePools: this repo's six-tier ladder", () => {
  assert.deepEqual(derivePools(["free-local", "free-cloud", "luna", "sonnet", "sol", "opus"]), {
    light: ["free-local", "free-cloud"],
    standard: ["free-cloud", "luna", "sonnet"],
    heavy: ["sonnet", "sol"],
  });
});

test("asPool: wraps a single name, passes a list through", () => {
  assert.deepEqual(asPool("sol"), ["sol"]);
  assert.deepEqual(asPool(["a", "b"]), ["a", "b"]);
});
