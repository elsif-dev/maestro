import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, Role, Runtime, Tier } from "../../src/config/schema.ts";
import type { Probe } from "../../src/routing/probe.ts";
import { RoutingError, resolve } from "../../src/routing/resolve.ts";
import { settle, type Adapters } from "../../src/routing/settle.ts";
import { after } from "../../src/routing/after.ts";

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

const LADDER = [
  tier("free-local", "opencode", ["local/q"], 65536, "http://127.0.0.1:8080/v1/models"),
  tier("free-cloud", "opencode", ["big-pickle", "nemotron"], 131072),
  tier("luna", "codex", ["luna"]),
  tier("sonnet", "claude", ["sonnet"]),
  tier("opus", "claude", ["opus-a", "opus-b"]),
];

const cfg = (tiers = LADDER, roles: Record<string, Role> = {}): Config => ({
  version: 1,
  multiplexer: "none",
  serve_tab: true,
  docs_paths: [],
  env_passthrough: [],
  default_timeout_min: 60,
  tiers,
  roles,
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


// S1, S2, S3, S4
test("resolve: requested tier, role default, floor, errors", () => {
  const c = cfg();
  const r = role({ floor: "luna", default_tier: "sonnet" });
  assert.equal(resolve(c, r, "opus").name, "opus");
  assert.equal(resolve(c, r).name, "sonnet");
  assert.equal(resolve(c, r, "free-local").name, "luna"); // raised to floor
  assert.equal(resolve(c, role(), "free-cloud").name, "free-cloud");
  assert.throws(() => resolve(c, role()), (e: Error) => e instanceof RoutingError && /--tier/.test(e.message));
  assert.throws(() => resolve(c, role(), "controller"), RoutingError);
  assert.throws(() => resolve(c, role(), "nope"), /unknown tier nope/);
});

// S10, S12
test("settle: reachable tier that fits does not fall back", async () => {
  const p = await settle(cfg(), role(), LADDER[2]!, 100, probe(), adapters());
  assert.deepEqual([p.tier.name, p.model, p.fellBack, p.reason], ["luna", "luna", false, null]);
});

test("settle: unreachable binary moves up one rung", async () => {
  const p = await settle(cfg(), role(), LADDER[2]!, 100, probe({ missing: ["codex"] }), adapters());
  assert.deepEqual([p.tier.name, p.fellBack, p.reason], ["sonnet", true, "unreachable"]);
});

test("settle: failing health probe is unreachable", async () => {
  const p = await settle(cfg(), role(), LADDER[0]!, 100, probe({ unhealthy: true }), adapters());
  assert.deepEqual([p.tier.name, p.reason], ["free-cloud", "unreachable"]);
});

test("settle: health url is probed with a 2 s timeout, binary checked first", async () => {
  const calls: unknown[] = [];
  const pr: Probe = {
    onPath: (b) => (calls.push(["path", b]), true),
    healthy: async (u, t) => (calls.push(["health", u, t]), true),
  };
  await settle(cfg(), role(), LADDER[0]!, 1, pr, adapters());
  assert.deepEqual(calls, [["path", "opencode"], ["health", "http://127.0.0.1:8080/v1/models", 2000]]);
});

test("settle: unreachable top tier is an error", async () => {
  await assert.rejects(
    settle(cfg(), role(), LADDER[4]!, 1, probe({ missing: ["claude"] }), adapters()),
    RoutingError,
  );
});

// S11
test("settle: exactly 75% of context fits, one more char does not", async () => {
  const c = cfg([tier("a", "claude", ["m"], 1000), tier("b", "claude", ["m"], 1000000)]);
  const fit = await settle(c, role(), c.tiers[0]!, 3000, probe(), adapters());
  assert.deepEqual([fit.tier.name, fit.fellBack], ["a", false]);
  const over = await settle(c, role(), c.tiers[0]!, 3001, probe(), adapters());
  assert.deepEqual([over.tier.name, over.fellBack, over.reason], ["b", true, "context"]);
});

// S13
test("settle: role prompt counts toward context only when sent inline", async () => {
  const prompt = "x".repeat(400);
  const r = role({ prompt });
  const mk = (rt: Runtime) => cfg([tier("a", rt, ["m"], 1000), tier("top", "claude", ["m"], 1000000)]);
  // 2900 + 400 > 3000 inline (codex) -> falls back
  const inline = await settle(mk("codex"), r, mk("codex").tiers[0]!, 2900, probe(), adapters());
  assert.equal(inline.tier.name, "top");
  // claude does not count the prompt -> fits
  const sys = await settle(mk("claude"), r, mk("claude").tiers[0]!, 2900, probe(), adapters());
  assert.equal(sys.tier.name, "a");
});

// S15, S16
test("settle: tier that cannot provide the grants is skipped with reason grants", async () => {
  const p = await settle(cfg(), role(), LADDER[2]!, 1, probe(), adapters(["codex"]));
  assert.deepEqual([p.tier.name, p.fellBack, p.reason], ["sonnet", true, "grants"]);
  await assert.rejects(settle(cfg(), role(), LADDER[3]!, 1, probe(), adapters(["claude"])), RoutingError);
});

test("settle: reason is the last skip reason across several rungs", async () => {
  const p = await settle(cfg(), role(), LADDER[0]!, 1, probe({ missing: ["opencode"] }), adapters(["codex"]));
  assert.deepEqual([p.tier.name, p.reason], ["sonnet", "grants"]);
});

// S17
test("after: model_unavailable tries the tier's next model", async () => {
  const n = await after(cfg(), role(), { tier: LADDER[4]!, model: "opus-a", errorKind: "model_unavailable" }, 1, probe(), adapters());
  assert.deepEqual([n?.tier.name, n?.model, n?.reason], ["opus", "opus-b", "model_unavailable"]);
});

// S18
test("after: model_unavailable on the last model moves up a rung", async () => {
  const n = await after(cfg(), role(), { tier: LADDER[1]!, model: "nemotron", errorKind: "model_unavailable" }, 1, probe(), adapters());
  assert.deepEqual([n?.tier.name, n?.model, n?.fellBack, n?.reason], ["luna", "luna", true, "model_unavailable"]);
});

test("after: model_unavailable skips tried models and honors untried role candidates", async () => {
  const tried = await after(cfg(), role(), { tier: LADDER[1]!, model: "nemotron", errorKind: "model_unavailable", tried: [
    { tier: "free-cloud", model: "big-pickle" }, { tier: "free-cloud", model: "nemotron" },
    { tier: "luna", model: "luna" },
  ] }, 1, probe(), adapters());
  assert.deepEqual([tried?.tier.name, tried?.model], ["sonnet", "sonnet"]);
  const pool = role({ candidates: [{ tier: "free-local", model: "local/q" }, { tier: "free-cloud", model: "big-pickle" }] });
  const candidate = await after(cfg(), pool, { tier: LADDER[1]!, model: "nemotron", errorKind: "model_unavailable", tried: [
    { tier: "free-cloud", model: "big-pickle" }, { tier: "free-cloud", model: "nemotron" },
  ] }, 1, probe(), adapters());
  assert.deepEqual([candidate?.tier.name, candidate?.model, candidate?.reason], ["free-local", "local/q", "model_unavailable"]);
});

// S19
test("after: top of the ladder gives null", async () => {
  const last = { tier: LADDER[4]!, model: "opus-b" };
  assert.equal(await after(cfg(), role(), { ...last, errorKind: "model_unavailable" }, 1, probe(), adapters()), null);
  assert.equal(await after(cfg(), role(), { ...last, errorKind: "context_exceeded" }, 1, probe(), adapters()), null);
});

test("after: other errors give null", async () => {
  assert.equal(await after(cfg(), role(), { tier: LADDER[1]!, model: "big-pickle", errorKind: "other" }, 1, probe(), adapters()), null);
});

test("after: rate limits try untried models, then any untried role candidate", async () => {
  const n = await after(cfg(), role(), { tier: LADDER[1]!, model: "big-pickle", errorKind: "rate_limited", tried: [{ tier: "free-cloud", model: "big-pickle" }] }, 1, probe(), adapters());
  assert.deepEqual([n?.tier.name, n?.model, n?.reason], ["free-cloud", "nemotron", "rate_limited"]);
  const pool = role({ candidates: [{ tier: "free-local", model: "local/q" }, { tier: "free-cloud", model: "big-pickle" }, { tier: "free-cloud", model: "nemotron" }] });
  const candidate = await after(cfg(), pool, { tier: LADDER[1]!, model: "nemotron", errorKind: "rate_limited", tried: [{ tier: "free-cloud", model: "nemotron" }] }, 1, probe(), adapters());
  assert.deepEqual([candidate?.tier.name, candidate?.model], ["free-local", "local/q"]);
});

test("after: provider errors try untried tier models, candidates, then higher tiers", async () => {
  const pool = role({ candidates: [{ tier: "free-local", model: "local/q" }, { tier: "free-cloud", model: "big-pickle" }] });
  const first = await after(cfg(), pool, { tier: LADDER[1]!, model: "big-pickle", errorKind: "provider_error", tried: [{ tier: "free-cloud", model: "big-pickle" }] }, 1, probe(), adapters());
  assert.deepEqual([first?.tier.name, first?.model, first?.reason], ["free-cloud", "nemotron", "provider_error"]);
  const candidate = await after(cfg(), pool, { tier: LADDER[1]!, model: "nemotron", errorKind: "provider_error", tried: [{ tier: "free-cloud", model: "big-pickle" }, { tier: "free-cloud", model: "nemotron" }] }, 1, probe(), adapters());
  assert.deepEqual([candidate?.tier.name, candidate?.model, candidate?.reason], ["free-local", "local/q", "provider_error"]);
  const higher = await after(cfg(), pool, { tier: LADDER[1]!, model: "nemotron", errorKind: "provider_error", tried: [{ tier: "free-cloud", model: "big-pickle" }, { tier: "free-cloud", model: "nemotron" }, { tier: "free-local", model: "local/q" }, { tier: "luna", model: "luna" }] }, 1, probe(), adapters());
  assert.deepEqual([higher?.tier.name, higher?.model, higher?.reason], ["sonnet", "sonnet", "provider_error"]);
});

// S20
test("after: context_exceeded skips the tier's other models and finds the first rung that fits", async () => {
  const c = cfg([
    tier("a", "claude", ["m1", "m2"], 100000),
    tier("b", "claude", ["m"], 10000),
    tier("c", "claude", ["m"], 1000000),
  ]);
  const n = await after(c, role(), { tier: c.tiers[0]!, model: "m1", errorKind: "context_exceeded" }, 50000, probe(), adapters());
  assert.deepEqual([n?.tier.name, n?.model, n?.reason], ["c", "m", "context"]);
});

// S21
test("after: skips unreachable and grant-less rungs", async () => {
  const n = await after(
    cfg(),
    role(),
    { tier: LADDER[1]!, model: "nemotron", errorKind: "model_unavailable" },
    1,
    probe({ missing: ["codex"] }),
    adapters(),
  );
  assert.equal(n?.tier.name, "sonnet");
  const g = await after(cfg(), role(), { tier: LADDER[1]!, model: "nemotron", errorKind: "context_exceeded" }, 1, probe(), adapters(["codex", "claude"]));
  assert.equal(g, null);
});


// Ruling: after context_exceeded the next rung must have a larger context.
test("after: context_exceeded skips rungs that fit the estimate but are no larger", async () => {
  const c = cfg([
    tier("a", "claude", ["m"], 100000),
    tier("b", "claude", ["m"], 50000),
    tier("same", "claude", ["m"], 100000),
    tier("d", "claude", ["m"], 200000),
  ]);
  const n = await after(c, role(), { tier: c.tiers[0]!, model: "m", errorKind: "context_exceeded" }, 1000, probe(), adapters());
  assert.equal(n?.tier.name, "d");
  // model_unavailable is not subject to the rule
  const m = await after(c, role(), { tier: c.tiers[0]!, model: "m", errorKind: "model_unavailable" }, 1000, probe(), adapters());
  assert.equal(m?.tier.name, "b");
});

// #113
test("after: a review keeps preferring other runtimes than the reviewed one after a failure", async () => {
  const tiers = [...LADDER, tier("grok", "grok", ["grok-fast"])];
  const reviewer = role({ candidates: [
    { tier: "free-cloud", model: "nemotron" }, { tier: "free-cloud", model: "big-pickle" },
    { tier: "luna", model: "luna" }, { tier: "sonnet", model: "sonnet" }, { tier: "grok", model: "grok-fast" },
  ] });
  const tried = [{ tier: "free-cloud", model: "nemotron" }, { tier: "free-cloud", model: "big-pickle" }];
  const n = await after(cfg(tiers), reviewer, { tier: LADDER[1]!, model: "big-pickle", errorKind: "rate_limited", tried, reviewsRuntime: "codex" }, 1, probe(), adapters());
  assert.deepEqual([n?.tier.name, n?.model, n?.reason, n?.note], ["sonnet", "sonnet", "rate_limited", undefined]);

  const grok = await after(cfg(tiers), reviewer, { tier: LADDER[3]!, model: "sonnet", errorKind: "rate_limited", tried: [...tried, { tier: "sonnet", model: "sonnet" }], reviewsRuntime: "codex" }, 1, probe(), adapters());
  assert.deepEqual([grok?.tier.name, grok?.model], ["grok", "grok-fast"]);

  const back = await after(cfg(tiers), reviewer, { tier: tiers[5]!, model: "grok-fast", errorKind: "rate_limited", tried: [...tried, { tier: "sonnet", model: "sonnet" }, { tier: "grok", model: "grok-fast" }], reviewsRuntime: "codex" }, 1, probe(), adapters());
  assert.deepEqual([back?.tier.name, back?.model], ["luna", "luna"]);
  assert.match(back?.note ?? "", /reviewed runtime codex/);
});

test("after: a review's ladder climb skips the reviewed runtime while another rung is usable", async () => {
  const n = await after(cfg(), role(), { tier: LADDER[1]!, model: "nemotron", errorKind: "model_unavailable", tried: [{ tier: "free-cloud", model: "big-pickle" }, { tier: "free-cloud", model: "nemotron" }], reviewsRuntime: "codex" }, 1, probe(), adapters());
  assert.deepEqual([n?.tier.name, n?.model, n?.note], ["sonnet", "sonnet", undefined]);
  const ctx = await after(cfg(), role(), { tier: LADDER[1]!, model: "big-pickle", errorKind: "context_exceeded", reviewsRuntime: "codex" }, 1, probe(), adapters());
  assert.deepEqual([ctx?.tier.name, ctx?.note], ["sonnet", undefined]);
});

test("after: a review comes back to a reviewed-runtime candidate before leaving the role's allowlist", async () => {
  const reviewer = role({ candidates: [{ tier: "free-cloud", model: "big-pickle" }, { tier: "luna", model: "luna" }] });
  const n = await after(cfg(), reviewer, { tier: LADDER[1]!, model: "big-pickle", errorKind: "rate_limited", tried: [{ tier: "free-cloud", model: "big-pickle" }, { tier: "free-cloud", model: "nemotron" }], reviewsRuntime: "codex" }, 1, probe(), adapters());
  assert.deepEqual([n?.tier.name, n?.model], ["luna", "luna"]);
  assert.match(n?.note ?? "", /^fell back to luna luna on the reviewed runtime codex/);
});
