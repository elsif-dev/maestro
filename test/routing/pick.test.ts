import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, Role, Runtime, Tier } from "../../src/config/schema.ts";
import type { Probe } from "../../src/routing/probe.ts";
import { RoutingError } from "../../src/routing/resolve.ts";
import type { Adapters } from "../../src/routing/settle.ts";
import { pick } from "../../src/routing/pick.ts";
import { after } from "../../src/routing/after.ts";
import { expand } from "../../src/config/candidates.ts";
import type { ModelUsage } from "../../src/store/store.ts";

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

const cfg = (over: Partial<Config> = {}): Config => ({
  version: 1,
  multiplexer: "none",
  serve_tab: true,
  docs_paths: [],
  env_passthrough: [],
  default_timeout_min: 60,
  tiers: LADDER,
  weights: {},
  roles: {},
  mainCheckout: "/x",
  dir: "/x/.maestro",
  ...over,
});

const tiersShape = LADDER.map((t) => ({ name: t.name, models: t.models }));
/** Build a role's `candidates` from `models`-style entries, as `load.ts` would. */
const withCandidates = (entries: string[], over: Partial<Role> = {}): Role =>
  role({ ...over, models: entries, candidates: expand(entries, tiersShape) });
const ladderOrder = new Map(LADDER.map((t, i) => [t.name, i]));
/** Build a role's `candidates` from a weight pool (no `models`), applying the floor as `load.ts` would. */
const withPool = (pool: string[], over: Partial<Role> = {}): Role => {
  const floor = over.floor;
  const floorRank = floor !== undefined ? ladderOrder.get(floor) : undefined;
  const atOrAboveFloor = floorRank === undefined ? pool : pool.filter((n) => (ladderOrder.get(n) ?? -1) >= floorRank);
  return role({ ...over, pool, candidates: expand(atOrAboveFloor.length > 0 ? atOrAboveFloor : [floor!], tiersShape) });
};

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

const usageOf = (entries: Partial<ModelUsage>[]): ModelUsage[] =>
  entries.map((e) => ({ runtime: "", tier: "", model: "", attempts: 0, counted: 0, tokens: 0, ...e }));

test("pick: explicit tier wins, floor still raises it", async () => {
  const r = withPool(["sonnet", "sol"], { floor: "luna", default_tier: "opus", weight: "heavy" });
  const p = await pick(cfg(), r, { ...base, requested: "free-local", usage: [] });
  assert.equal(p.tier.name, "luna");
  assert.equal(p.requested, "luna");
  assert.equal(p.why, "requested");
});

test("pick: role default wins over pool", async () => {
  const r = withPool(["sonnet", "sol"], { default_tier: "sonnet", weight: "heavy" });
  const p = await pick(cfg(), r, { ...base, usage: [] });
  assert.equal(p.tier.name, "sonnet");
  assert.equal(p.requested, "sonnet");
  assert.equal(p.why, "role default");
});

test("pick: least used pool member wins", async () => {
  const r = withPool(["sonnet", "sol"], { weight: "heavy" });
  const usage = usageOf([
    { runtime: "codex", tier: "sol", model: "sol", attempts: 9 },
    { runtime: "claude", tier: "sonnet", model: "sonnet", attempts: 2 },
  ]);
  const p = await pick(cfg(), r, { ...base, usage });
  assert.deepEqual([p.tier.name, p.fellBack, p.why], [
    "sonnet",
    false,
    "rotation heavy (24h runs): sonnet sonnet 2 vs sol sol 9",
  ]);
  assert.equal(p.requested, "sonnet");
});

test("pick rotation moves a recently rate-limited model behind others and explains cooldown", async () => {
  const r = withCandidates(["free-cloud", "free-local"]);
  const usage = usageOf([{ runtime: "opencode", tier: "free-cloud", model: "big-pickle", attempts: 0, rateLimitedAt: 950 }]);
  const p = await pick(cfg(), r, { ...base, usage, now: 1000 });
  assert.equal(p.model, "local/q");
  assert.match(p.why, /cooling down: free-cloud big-pickle \(rate limited\)/);
});

test("pick keeps normal ordering when every candidate is cooling down", async () => {
  const r = withCandidates(["free-cloud"]);
  const p = await pick(cfg(), r, { ...base, usage: usageOf([
    { runtime: "opencode", tier: "free-cloud", model: "big-pickle", rateLimitedAt: 995 },
    { runtime: "opencode", tier: "free-cloud", model: "nemotron", rateLimitedAt: 995 },
  ]), now: 1000 });
  assert.equal(p.model, "big-pickle");
  assert.match(p.why, /cooling down/);
});

test("pick: ties go to the cheaper tier", async () => {
  const r = withPool(["sonnet", "sol"], { weight: "heavy" });
  const p = await pick(cfg(), r, { ...base, usage: [] });
  assert.equal(p.tier.name, "sonnet"); // ladder order: sonnet before sol
});

test("pick: members below the floor are dropped", async () => {
  const r = withPool(["free-cloud", "sonnet"], { floor: "luna", weight: "heavy" });
  const usage = usageOf([
    { runtime: "claude", tier: "sonnet", model: "sonnet", attempts: 5 },
  ]);
  const p = await pick(cfg(), r, { ...base, usage });
  assert.equal(p.tier.name, "sonnet");
});

test("pick: pool entirely below floor uses the floor tier", async () => {
  const r = withPool(["free-local", "free-cloud"], { floor: "sonnet", weight: "light" });
  const p = await pick(cfg(), r, { ...base, usage: [] });
  assert.deepEqual([p.tier.name, p.fellBack], ["sonnet", false]);
});

test("pick: unusable member skipped without fellBack, why notes the skip", async () => {
  const r = withPool(["free-cloud", "luna"], { weight: "light" });
  const usage = usageOf([{ runtime: "codex", tier: "luna", model: "luna", attempts: 9 }]);
  const p = await pick(cfg(), r, { ...base, probe: probe({ missing: ["opencode"] }), usage });
  assert.deepEqual([p.tier.name, p.fellBack], ["luna", false]);
  assert.equal(p.why, "rotation light: luna luna (only candidate); skipped free-cloud (unreachable)");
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
  const r = withPool(["free-local", "luna"], { weight: "light" });
  const p = await pick(cfg(), r, {
    ...base,
    probe: countingProbe,
    usage: [],
    reviewsRuntime: "claude",
  });
  assert.equal(p.tier.name, "free-local");
  assert.equal(healthyCalls, 1);
});

test("pick: all pool members unusable falls back via settle", async () => {
  const r = withPool(["free-local", "free-cloud"], { weight: "light" });
  const p = await pick(cfg(), r, { ...base, probe: probe({ missing: ["opencode"] }), usage: [] });
  assert.deepEqual([p.tier.name, p.fellBack, p.reason], ["luna", true, "unreachable"]);
  assert.equal(p.requested, "free-local");
  assert.match(p.why, /^rotation light \(24h runs\): /);
});

test("pick: review prefers another runtime", async () => {
  const r = withPool(["sonnet", "sol"], { weight: "heavy" });
  const usage = usageOf([
    { runtime: "codex", tier: "sol", model: "sol", attempts: 0 },
    { runtime: "claude", tier: "sonnet", model: "sonnet", attempts: 5 },
  ]);
  const p = await pick(cfg(), r, { ...base, usage, reviewsRuntime: "codex" });
  assert.equal(p.tier.name, "sonnet");
  assert.ok(p.why.endsWith("; other runtime than codex"), p.why);
});

test("pick: review preference ignored when no other runtime is usable", async () => {
  const r = withPool(["sonnet", "sol"], { weight: "heavy" });
  const p = await pick(cfg(), r, {
    ...base,
    probe: probe({ missing: ["claude"] }),
    usage: [],
    reviewsRuntime: "codex",
  });
  assert.equal(p.tier.name, "sol");
});

test("pick: reviewsMissing is noted in why", async () => {
  const r = withPool(["sonnet", "sol"], { weight: "heavy" });
  const p = await pick(cfg(), r, { ...base, usage: [], reviewsMissing: "run123" });
  assert.ok(p.why.endsWith("; review target run123 not found"), p.why);
});

test("pick: no pool and no default throws pass --tier", async () => {
  await assert.rejects(
    pick(cfg(), role(), { ...base, usage: [] }),
    (e: Error) => e instanceof RoutingError && /pass --tier/.test(e.message),
  );
});

test("pick: rotates models within one tier", async () => {
  const r = withCandidates(["free-cloud"]);
  const usage = usageOf([
    { runtime: "opencode", tier: "free-cloud", model: "big-pickle", attempts: 2 },
  ]);
  const p = await pick(cfg(), r, { ...base, usage });
  assert.equal(p.model, "nemotron");
  assert.equal(p.tier.name, "free-cloud");
});

test("pick: subscription billing prefers prepaid over api", async () => {
  const r = withCandidates(["luna", "sonnet"]);
  const c = cfg({ billing: { claude: { mode: "subscription" } } });
  const p = await pick(c, r, { ...base, usage: [] });
  assert.equal(p.tier.name, "sonnet");
});

test("pick: review prefers another runtime before class", async () => {
  const r = withCandidates(["luna", "sonnet"]);
  const c = cfg({ billing: { codex: { mode: "subscription" } } });
  const p = await pick(c, r, { ...base, usage: [], reviewsRuntime: "codex" });
  assert.equal(p.tier.name, "sonnet");
  assert.ok(p.why.includes("other runtime than codex"), p.why);
});

test("pick: default_tier ignores candidates", async () => {
  const r = withCandidates(["sol"], { default_tier: "sonnet" });
  const p = await pick(cfg(), r, { ...base, usage: [] });
  assert.equal(p.tier.name, "sonnet");
  assert.equal(p.why, "role default");
});

test("pick: requested tier ignores candidates", async () => {
  const r = withCandidates(["sol"]);
  const p = await pick(cfg(), r, { ...base, requested: "sonnet", usage: [] });
  assert.equal(p.tier.name, "sonnet");
  assert.equal(p.why, "requested");
});

test("pick: malformed billing behaves as no subscription", async () => {
  const r = withCandidates(["luna", "sonnet"]);
  const c = cfg({ billing: "oops" });
  const p = await pick(c, r, { ...base, usage: [] });
  assert.ok(p.why.includes("(24h runs)"), p.why);
});

test("S27: merge-queue picks only sonnet then eligible opus", async () => {
  const queue = withCandidates(["sonnet", "opus"], { name: "merge-queue", default_tier: "sonnet" });
  const originalCandidates = queue.candidates?.map(candidate => ({ ...candidate }));
  const selected = await pick(cfg(), queue, { ...base, usage: [] });
  assert.equal(selected.tier.name, "sonnet");
  assert.deepEqual(queue.candidates, originalCandidates, "pick does not mutate the shared role candidates");
  assert.deepEqual(queue.candidates?.map(candidate => candidate.tier), ["sonnet", "opus", "opus"]);
  for (const runtime of ["codex", "opencode"] as Runtime[]) {
    const ineligible = await pick(cfg(), queue, { ...base, usage: [], adapters: (name) => ({
      canProvide: () => name !== runtime, promptCountsTowardContext: true,
    }) });
    assert.equal(ineligible.tier.runtime, "claude");
  }
});

test("S27: merge-queue rejects an explicit --tier outside sonnet/opus", async () => {
  const queue = withCandidates(["sonnet", "opus"], { name: "merge-queue", default_tier: "sonnet" });
  for (const tier of ["sol", "luna"]) {
    await assert.rejects(
      () => pick(cfg(), queue, { ...base, usage: [], requested: tier }),
      RoutingError,
    );
  }
});

test("S27: after provider failure never falls through candidate exhaustion to non-candidate sol", async () => {
  const queue = withCandidates(["sonnet", "opus"], { name: "merge-queue" });
  const result = await after(cfg(), queue, {
    tier: LADDER[3]!, model: "sonnet", errorKind: "provider_error",
    tried: [{ tier: "sonnet", model: "sonnet" }, { tier: "opus", model: "opus-a" }, { tier: "opus", model: "opus-b" }],
  }, 1, probe(), adapters());
  assert.equal(result, null);
});
