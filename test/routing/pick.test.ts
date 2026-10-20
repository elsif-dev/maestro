import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, Role, Runtime, Tier } from "../../src/config/schema.ts";
import type { Probe } from "../../src/routing/probe.ts";
import { RoutingError } from "../../src/routing/resolve.ts";
import type { Adapters } from "../../src/routing/settle.ts";
import { pick } from "../../src/routing/pick.ts";

const tier = (name: string, runtime: Runtime, models: string[], context = 200000, health?: string): Tier => ({
  name,
  runtime,
  models,
  context,
  ...(health ? { health } : {}),
});

const role = (over: Partial<Role> = {}): Role => ({
  name: "worker",
  description: "d",
  access: "write",
  grants: { network: false, writable: [], hooks: false },
  prompt: "",
  ...over,
});

// Mirrors this repo's .maestro/config.yml ladder: sol and luna share the codex runtime.
const LADDER = [
  tier("free-local", "opencode", ["local/q"], 65536, "http://127.0.0.1:8080/v1/models"),
  tier("free-cloud", "opencode", ["big-pickle", "nemotron"], 131072),
  tier("luna", "codex", ["luna"]),
  tier("sonnet", "claude", ["sonnet"]),
  tier("sol", "codex", ["sol"]),
  tier("opus", "claude", ["opus-a", "opus-b"]),
];

const cfg = (tiers = LADDER): Config => ({
  version: 1,
  multiplexer: "none",
  docs_paths: [],
  env_passthrough: [],
  default_timeout_min: 60,
  tiers,
  weights: {},
  roles: {},
  mainCheckout: "/x",
  dir: "/x/.maestro",
});

type FakeOpts = { missing?: string[]; unhealthy?: boolean };
const probe = (o: FakeOpts = {}): Probe => ({
  onPath: (bin) => !(o.missing ?? []).includes(bin),
  healthy: async () => !o.unhealthy,
});

const adapters = (cannot: Runtime[] = []): Adapters => (name) => ({
  canProvide: () => !cannot.includes(name),
  promptCountsTowardContext: name !== "claude",
});

const base = { briefChars: 1, probe: probe(), adapters: adapters() };

test("pick: explicit tier wins, floor still raises it", async () => {
  const r = role({ floor: "luna", default_tier: "opus", weight: "heavy", pool: ["sonnet", "sol"] });
  const p = await pick(cfg(), r, { ...base, requested: "free-local", usage: new Map() });
  assert.equal(p.tier.name, "luna");
  assert.equal(p.requested, "luna");
  assert.equal(p.why, "requested");
});

test("pick: role default wins over pool", async () => {
  const r = role({ default_tier: "sonnet", weight: "heavy", pool: ["sonnet", "sol"] });
  const p = await pick(cfg(), r, { ...base, usage: new Map() });
  assert.equal(p.tier.name, "sonnet");
  assert.equal(p.requested, "sonnet");
  assert.equal(p.why, "role default");
});

test("pick: least used pool member wins", async () => {
  const r = role({ weight: "heavy", pool: ["sonnet", "sol"] });
  const usage = new Map([["sol", 9], ["sonnet", 2]]);
  const p = await pick(cfg(), r, { ...base, usage });
  assert.deepEqual([p.tier.name, p.fellBack, p.why], [
    "sonnet",
    false,
    "pool heavy: sonnet least used (2 vs sol 9 in 24h)",
  ]);
  assert.equal(p.requested, "sonnet");
});

test("pick: ties go to the cheaper tier", async () => {
  const r = role({ weight: "heavy", pool: ["sonnet", "sol"] });
  const p = await pick(cfg(), r, { ...base, usage: new Map() });
  assert.equal(p.tier.name, "sonnet"); // ladder order: sonnet before sol
});

test("pick: members below the floor are dropped", async () => {
  const r = role({ floor: "luna", weight: "heavy", pool: ["free-cloud", "sonnet"] });
  const usage = new Map([["free-cloud", 0], ["sonnet", 5]]);
  const p = await pick(cfg(), r, { ...base, usage });
  assert.equal(p.tier.name, "sonnet");
});

test("pick: pool entirely below floor uses the floor tier", async () => {
  const r = role({ floor: "sonnet", weight: "light", pool: ["free-local", "free-cloud"] });
  const p = await pick(cfg(), r, { ...base, usage: new Map() });
  assert.deepEqual([p.tier.name, p.fellBack], ["sonnet", false]);
});

test("pick: unusable member skipped without fellBack, why notes the skip", async () => {
  const r = role({ weight: "light", pool: ["free-cloud", "luna"] });
  const usage = new Map([["free-cloud", 0], ["luna", 9]]);
  const p = await pick(cfg(), r, { ...base, probe: probe({ missing: ["opencode"] }), usage });
  assert.deepEqual([p.tier.name, p.fellBack], ["luna", false]);
  assert.equal(p.why, "pool light: luna least used (9 vs free-cloud 0 in 24h); skipped free-cloud (unreachable)");
});

test("pick: skipReason is memoised per candidate, not re-probed", async () => {
  let healthyCalls = 0;
  const countingProbe: Probe = {
    onPath: () => true,
    healthy: async () => {
      healthyCalls++;
      return true;
    },
  };
  const r = role({ weight: "light", pool: ["free-local", "luna"] });
  const p = await pick(cfg(), r, {
    ...base,
    probe: countingProbe,
    usage: new Map(),
    reviewsRuntime: "claude",
  });
  assert.equal(p.tier.name, "free-local");
  assert.equal(healthyCalls, 1);
});

test("pick: unknown floor tier reports the unknown tier", async () => {
  const r = role({ weight: "light", floor: "nope", pool: ["free-cloud", "luna"] });
  await assert.rejects(
    pick(cfg(), r, { ...base, usage: new Map() }),
    (e: Error) => e instanceof RoutingError && /unknown tier nope/.test(e.message),
  );
});

test("pick: all pool members unusable falls back via settle", async () => {
  const r = role({ weight: "light", pool: ["free-local", "free-cloud"] });
  const p = await pick(cfg(), r, { ...base, probe: probe({ missing: ["opencode"] }), usage: new Map() });
  assert.deepEqual([p.tier.name, p.fellBack, p.reason], ["luna", true, "unreachable"]);
  assert.equal(p.requested, "free-local");
  assert.match(p.why, /^pool light: /);
});

test("pick: review prefers another runtime", async () => {
  const r = role({ weight: "heavy", pool: ["sonnet", "sol"] });
  const usage = new Map([["sol", 0], ["sonnet", 5]]);
  const p = await pick(cfg(), r, { ...base, usage, reviewsRuntime: "codex" });
  assert.equal(p.tier.name, "sonnet");
  assert.ok(p.why.endsWith("; other runtime than codex"), p.why);
});

test("pick: review preference ignored when no other runtime is usable", async () => {
  const r = role({ weight: "heavy", pool: ["sonnet", "sol"] });
  const p = await pick(cfg(), r, {
    ...base,
    probe: probe({ missing: ["claude"] }),
    usage: new Map(),
    reviewsRuntime: "codex",
  });
  assert.equal(p.tier.name, "sol");
});

test("pick: reviewsMissing is noted in why", async () => {
  const r = role({ weight: "heavy", pool: ["sonnet", "sol"] });
  const p = await pick(cfg(), r, { ...base, usage: new Map(), reviewsMissing: "run123" });
  assert.ok(p.why.endsWith("; review target run123 not found"), p.why);
});

test("pick: no pool and no default throws pass --tier", async () => {
  await assert.rejects(
    pick(cfg(), role(), { ...base, usage: new Map() }),
    (e: Error) => e instanceof RoutingError && /pass --tier/.test(e.message),
  );
});
