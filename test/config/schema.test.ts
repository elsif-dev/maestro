import { test } from "node:test";
import assert from "node:assert/strict";
import { RUNTIMES } from "../../src/config/schema.ts";
import { loadConfig } from "../../src/config/load.ts";
import { BASE, makeRepo } from "./helpers.ts";

test("RUNTIMES includes grok and config accepts a grok tier", () => {
  assert.ok(RUNTIMES.includes("grok" as typeof RUNTIMES[number]));
  const root = makeRepo({ "config.yml": BASE.replace("roles:\n", `  - name: grok
    runtime: grok
    models: [grok-4.7]
    context: 256000
    price: {input: 3, output: 15, cache_read: 0.75, cache_write: 3}
roles:
`) });
  assert.equal(loadConfig(root).tiers.find((t) => t.name === "grok")?.runtime, "grok");
});

test("role config accepts the signoff worker grant", () => {
  const root = makeRepo({ "config.yml": BASE.replace("roles:\n", "roles:\n  qa:\n    description: QA\n    access: write\n    default_tier: sonnet\n    prompt: Verify\n    grants: {signoff: true}\n") });
  assert.equal(loadConfig(root).roles.qa?.grants.signoff, true);
});
