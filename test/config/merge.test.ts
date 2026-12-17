import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeConfig } from "../../src/config/merge.ts";
import { loadConfig } from "../../src/config/load.ts";
import { BASE, repoWith } from "./helpers.ts";

const base = () => ({
  version: 1,
  tiers: [
    { name: "a", runtime: "claude", models: ["m"], context: 1 },
    { name: "b", runtime: "claude", models: ["m"], context: 2, price: { input: 1, output: 1, cache_read: 1, cache_write: 1 } },
  ],
  roles: { r: { description: "d", access: "read", grants: { network: true }, prompt_file: "p.md" } },
});
const names = (m: any) => m.tiers.map((t: any) => t.name);
const NEW = { runtime: "codex", models: ["x"], context: 5 };

test("S6: existing tier fields replace; price replaced whole", () => {
  const r = mergeConfig(base(), { tiers: [{ name: "b", context: 9, price: { input: 5, output: 5, cache_read: 5, cache_write: 5 } }] });
  assert.deepEqual(r.errors, []);
  const b = (r.merged as any).tiers[1];
  assert.equal(b.context, 9);
  assert.deepEqual(b.models, ["m"]);
  assert.equal(b.price.input, 5);
});

test("S7: after, before, default end (most expensive), replace", () => {
  assert.deepEqual(names(mergeConfig(base(), { tiers: [{ name: "n", after: "a", ...NEW }] }).merged), ["a", "n", "b"]);
  assert.deepEqual(names(mergeConfig(base(), { tiers: [{ name: "n", before: "b", ...NEW }] }).merged), ["a", "n", "b"]);
  assert.deepEqual(names(mergeConfig(base(), { tiers: [{ name: "n", after: "b", ...NEW }] }).merged), ["a", "b", "n"]);
  assert.deepEqual(names(mergeConfig(base(), { tiers: [{ name: "n", ...NEW }] }).merged), ["a", "b", "n"]);
  const keep = mergeConfig(base(), { tiers: [{ name: "a", context: 7 }] });
  assert.deepEqual(names(keep.merged), ["a", "b"]);
  assert.equal((keep.merged as any).tiers[0].context, 7);
});

test("S7: error cases", () => {
  assert.deepEqual(
    mergeConfig(base(), { tiers: [{ name: "n", after: "zz", ...NEW }] }).errors,
    ["config.local.yml: tiers.n: after: unknown tier zz"],
  );
  assert.deepEqual(
    mergeConfig(base(), { tiers: [{ name: "n", before: "zz", ...NEW }] }).errors,
    ["config.local.yml: tiers.n: before: unknown tier zz"],
  );
  assert.deepEqual(
    mergeConfig(base(), { tiers: [{ name: "a", after: "b" }] }).errors,
    ["config.local.yml: tiers.a: after/before can't move a tier config.yml already places; remove it to override fields"],
  );
  assert.deepEqual(
    mergeConfig(base(), { tiers: [{ name: "n", after: "a", before: "b", ...NEW }] }).errors,
    ["config.local.yml: tiers.n: give after or before, not both"],
  );
  assert.deepEqual(
    mergeConfig(base(), { tiers: [{ name: "n", runtime: "codex" }] }).errors,
    ["config.local.yml: tiers.n: a new tier needs runtime, models and context"],
  );
});

test("S1: local features overrides merge_queue and/or auto_merge independently", () => {
  const withFeatures = { ...base(), features: { merge_queue: true, auto_merge: true } };
  assert.deepEqual(mergeConfig(withFeatures, { features: { merge_queue: false } }).merged.features, { merge_queue: false, auto_merge: true });
  assert.deepEqual(mergeConfig(withFeatures, { features: { auto_merge: false } }).merged.features, { merge_queue: true, auto_merge: false });
  assert.deepEqual(mergeConfig(withFeatures, { features: { merge_queue: false, auto_merge: false } }).merged.features, { merge_queue: false, auto_merge: false });
  assert.deepEqual(mergeConfig(withFeatures, {}).merged.features, { merge_queue: true, auto_merge: true });
  assert.deepEqual(mergeConfig(base(), { features: { merge_queue: false } }).merged.features, { merge_queue: false });
});

test("roles: fields replace, grants whole, prompt swaps prompt_file", () => {
  const r: any = mergeConfig(base(), { roles: { r: { grants: { hooks: true }, prompt: "inline" }, q: { description: "x" } } }).merged;
  assert.deepEqual(r.roles.r.grants, { hooks: true });
  assert.equal(r.roles.r.prompt, "inline");
  assert.equal("prompt_file" in r.roles.r, false);
  assert.deepEqual(r.roles.q, { description: "x" });
  const s: any = mergeConfig(base(), { roles: { r: { prompt_file: "z.md" } } }).merged;
  assert.equal(s.roles.r.prompt_file, "z.md");
});

test("scalars and billing; inputs not mutated", () => {
  const b = base();
  const snapshot = structuredClone(b);
  const m: any = mergeConfig(b, { reference_tier: "b", multiplexer: "cmux", billing: { claude: { mode: "api" } } }).merged;
  assert.equal(m.reference_tier, "b");
  assert.equal(m.multiplexer, "cmux");
  assert.deepEqual(m.billing, { claude: { mode: "api" } });
  assert.deepEqual(b, snapshot);
});

test("local serve_tab overrides the committed value in both directions", () => {
  assert.equal(mergeConfig({ ...base(), serve_tab: true }, { serve_tab: false }).merged.serve_tab, false);
  assert.equal(mergeConfig({ ...base(), serve_tab: false }, { serve_tab: true }).merged.serve_tab, true);
});

test('local open switch overrides either committed value and omission preserves it', () => {
  assert.equal(mergeConfig({ ...base(), open: true }, { open: false }).merged.open, false);
  assert.equal(mergeConfig({ ...base(), open: false }, { open: true }).merged.open, true);
  assert.equal(mergeConfig({ ...base(), open: false }, {}).merged.open, false);
  assert.equal(loadConfig(repoWith(BASE + 'open: true\n', 'open: false\n')).open, false);
});

test('open defaults on and only accepts booleans in config.yml', () => {
  assert.equal(loadConfig(repoWith(BASE)).open, true);
  assert.equal(loadConfig(repoWith(BASE + 'open: false\n')).open, false);
  assert.throws(() => loadConfig(repoWith(BASE + 'open: never\n')), /open|boolean/);
});

test("weights merge per key", () => {
  const merged = mergeConfig({ ...base(), weights: { light: "a" } }, { weights: { heavy: "b" } }).merged;
  assert.deepEqual(merged.weights, { light: "a", heavy: "b" });
});

test("local single-name weight overrides a committed pool", () => {
  const cfg = loadConfig(repoWith(BASE + "weights: {heavy: [free, sonnet]}\n", "weights: {heavy: opus}\n"));
  assert.deepEqual(cfg.weights.heavy, ["opus"]);
});

test("local roles.<r>.models replaces the committed list entirely", () => {
  const committed = BASE.replace("    default_tier: sonnet\n", "").replace("    prompt: You explore.", "    models: [free, sonnet]\n    prompt: You explore.");
  const cfg = loadConfig(repoWith(committed, "roles: {explorer: {models: [opus]}}\n"));
  assert.deepEqual(cfg.roles.explorer?.candidates, [{ tier: "opus", model: "claude-opus-5-5" }]);
});

test("agents replace", () => {
  const merged = mergeConfig({ ...base(), agents: ["explorer", "dev"] }, { agents: ["reviewer"] }).merged;
  assert.deepEqual(merged.agents, ["reviewer"]);
});

test("prompt_append and prompt_append_file displace each other", () => {
  const first = mergeConfig({ ...base(), roles: { r: { prompt: "p", prompt_append_file: "x.md" } } }, { roles: { r: { prompt_append: "inline" } } }).merged;
  assert.equal(first.roles.r.prompt_append, "inline");
  assert.equal("prompt_append_file" in first.roles.r, false);
  const second = mergeConfig({ ...base(), roles: { r: { prompt: "p", prompt_append: "old" } } }, { roles: { r: { prompt_append_file: "y.md" } } }).merged;
  assert.equal(second.roles.r.prompt_append_file, "y.md");
  assert.equal("prompt_append" in second.roles.r, false);
});
