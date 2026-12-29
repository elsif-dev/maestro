import assert from "node:assert/strict";
import test from "node:test";
import { stackRunning } from "../../src/multirepo/health.ts";
import type { StackRecipe } from "../../src/multirepo/schema.ts";

const serviceDir = "/tmp/fixture-service";
const recipe: StackRecipe = { start: "npm start", health: "true", ports: [], width: 1, rss_bytes: 536870912 };

test("S11 successful fake health exec alone reports running", () => {
  const calls: Array<[string, string]> = [];
  const status = stackRunning(recipe, serviceDir, (command, cwd) => { calls.push([command, cwd]); return { ok: true }; });
  assert.equal(status, "running");
  assert.deepEqual(calls, [["true", serviceDir]]);
});

test("S11 failed fake health exec reports not-running", () => {
  const calls: Array<[string, string]> = [];
  const status = stackRunning(recipe, serviceDir, (command, cwd) => { calls.push([command, cwd]); return { ok: false }; });
  assert.equal(status, "not-running");
  assert.deepEqual(calls, [["true", serviceDir]]);
});

test("S11 missing health is unknown and never invokes exec", () => {
  const { health: _health, ...withoutHealth } = recipe;
  assert.equal(stackRunning(withoutHealth, serviceDir, () => { throw new Error("exec must not run"); }), "unknown");
});
