import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { ConfigSchema, RUNTIMES } from "../../src/config/schema.ts";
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

test("serve_tab defaults on and accepts false", () => {
  assert.equal(ConfigSchema.parse(parse(BASE)).serve_tab, true);
  assert.equal(ConfigSchema.parse(parse(`${BASE}\nserve_tab: false\n`)).serve_tab, false);
});

test("role config accepts the signoff worker grant", () => {
  const root = makeRepo({ "config.yml": BASE.replace("roles:\n", "roles:\n  qa:\n    description: QA\n    access: write\n    default_tier: sonnet\n    prompt: Verify\n    grants: {signoff: true}\n") });
  assert.equal(loadConfig(root).roles.qa?.grants.signoff, true);
});

test("F4 S7 other roles may still configure prepare", () => {
  const root = makeRepo({ "config.yml": BASE.replace("    access: read\n", "    access: write\n").replace("    prompt: You explore.\n", "    prompt: You explore.\n    prepare: [npm test]\n") });
  assert.deepEqual(loadConfig(root).roles.explorer?.prepare, ["npm test"]);
});

test("S1: features block is optional and accepts explicit booleans for merge_queue and auto_merge", () => {
  assert.equal(ConfigSchema.parse(parse(BASE)).features, undefined);
  const parsed = ConfigSchema.parse(parse(`${BASE}\nfeatures: {merge_queue: false, auto_merge: true}\n`));
  assert.deepEqual(parsed.features, { merge_queue: false, auto_merge: true });
  const partial = ConfigSchema.parse(parse(`${BASE}\nfeatures: {merge_queue: false}\n`));
  assert.deepEqual(partial.features, { merge_queue: false });
});

test("S2: features rejects a non-boolean value and an unknown key", () => {
  const nonBoolean = ConfigSchema.safeParse(parse(`${BASE}\nfeatures: {merge_queue: "nope"}\n`));
  assert.equal(nonBoolean.success, false);
  assert.ok(nonBoolean.success === false && nonBoolean.error.issues.some((i) => i.path.join(".") === "features.merge_queue"));

  const nonBooleanAutoMerge = ConfigSchema.safeParse(parse(`${BASE}\nfeatures: {auto_merge: "nope"}\n`));
  assert.equal(nonBooleanAutoMerge.success, false);
  assert.ok(nonBooleanAutoMerge.success === false && nonBooleanAutoMerge.error.issues.some((i) => i.path.join(".") === "features.auto_merge"));

  const unknownKey = ConfigSchema.safeParse(parse(`${BASE}\nfeatures: {bogus: true}\n`));
  assert.equal(unknownKey.success, false);
  assert.ok(unknownKey.success === false && unknownKey.error.issues.some((i) => i.path.join(".") === "features" || i.path.join(".") === "features.bogus"));
});

test("F4 S7 merge-queue prepare rejected", () => {
  const committed = BASE.replace("roles:\n", "roles:\n  merge-queue:\n    description: Queue\n    access: write\n    default_tier: sonnet\n    prompt: Drain\n    prepare: [npm test]\n");
  for (const [file, root] of [
    ["config.yml", makeRepo({ "config.yml": committed })],
    ["config.local.yml", makeRepo({ "config.yml": BASE, "config.local.yml": "roles:\n  merge-queue:\n    prepare: [npm test]\n" })],
  ] as const) assert.throws(() => loadConfig(root), (error: Error) => {
    assert.match(error.message, new RegExp(`${file}: roles\\.merge-queue\\.prepare: the merge-queue session is never leased`));
    return true;
  });
  const valid = makeRepo({ "config.yml": committed.replace("    prepare: [npm test]\n", "    prepare: []\n") });
  assert.ok(loadConfig(valid).roles["merge-queue"]);
});
