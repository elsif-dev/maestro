import { test } from "node:test";
import assert from "node:assert/strict";
import type { Price, Runtime, Tier } from "../../src/config/schema.ts";
import type { ModelUsage } from "../../src/store/store.ts";
import { isFree, rotate, subscriptions } from "../../src/routing/rotate.ts";

const ZERO: Price = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
const PAID: Price = { input: 1, output: 1, cache_read: 1, cache_write: 1 };

const tier = (name: string, runtime: Runtime, models: string[], price?: Price): Tier => ({
  name,
  runtime,
  models,
  context: 200000,
  ...(price !== undefined ? { price } : {}),
});

const usageRow = (
  runtime: string,
  t: string,
  model: string,
  attempts: number,
  counted: number,
  tokens: number,
): ModelUsage => ({ runtime, tier: t, model, attempts, counted, tokens });

test("subscriptions: picks runtimes with mode subscription, never throws", () => {
  assert.deepEqual(subscriptions({ claude: { mode: "subscription" }, codex: { mode: "api" } }), new Set(["claude"]));
  assert.deepEqual(subscriptions(undefined), new Set());
  assert.deepEqual(subscriptions("x"), new Set());
  assert.deepEqual(subscriptions({ claude: null }), new Set());
});

test("isFree: true only when every price field is zero", () => {
  assert.equal(isFree(tier("free", "opencode", ["m"], ZERO)), true);
  assert.equal(isFree(tier("paid", "opencode", ["m"], PAID)), false);
  assert.equal(isFree(tier("noprice", "opencode", ["m"])), false);
});

test("rotate: a single candidate names itself the only candidate", () => {
  const t = tier("luna", "codex", ["gpt-6-luna"]);
  const r = rotate([{ tier: t, model: "gpt-6-luna" }], [], new Set(), [t], "rotation");
  assert.deepEqual(r.order, [{ tier: t, model: "gpt-6-luna", cls: "prepaid" }]);
  assert.equal(r.why, "rotation: luna gpt-6-luna (only candidate)");
});

test("rotate: no subscriptions ranks by 24h attempt count, head is fewest", () => {
  const freeCloud = tier("free-cloud", "opencode", ["big-pickle", "nemotron"]);
  const luna = tier("luna", "codex", ["gpt-6-luna"]);
  const tiers = [freeCloud, luna];
  const cands = [
    { tier: freeCloud, model: "big-pickle" },
    { tier: freeCloud, model: "nemotron" },
    { tier: luna, model: "gpt-6-luna" },
  ];
  const usage = [
    usageRow("opencode", "free-cloud", "big-pickle", 3, 3, 0),
    usageRow("codex", "luna", "gpt-6-luna", 1, 1, 0),
  ];
  const r = rotate(cands, usage, new Set(), tiers, "rotation");
  assert.deepEqual([r.order[0]!.tier.name, r.order[0]!.model], ["free-cloud", "nemotron"]);
  assert.match(r.why, /^rotation \(24h runs\): free-cloud nemotron 0 vs/);
});

test("rotate: subscription mode orders by runtime token load", () => {
  const luna = tier("luna", "codex", ["gpt-6-luna"]);
  const sonnet = tier("sonnet", "claude", ["sonnet"]);
  const freeCloud = tier("free-cloud", "opencode", ["big-pickle"], ZERO);
  const tiers = [freeCloud, luna, sonnet];
  const cands = [
    { tier: freeCloud, model: "big-pickle" },
    { tier: luna, model: "gpt-6-luna" },
    { tier: sonnet, model: "sonnet" },
  ];
  const usage = [
    usageRow("codex", "luna", "gpt-6-luna", 1, 1, 1_200_000),
    usageRow("claude", "sonnet", "sonnet", 1, 1, 3_400_000),
    usageRow("opencode", "free-cloud", "big-pickle", 1, 1, 300_000),
  ];
  const subs = new Set(["claude", "codex"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.deepEqual(r.order.map((o) => o.tier.runtime), ["opencode", "codex", "claude"]);
});

test("rotate: prepaid candidates lead, api held back is noted", () => {
  const luna = tier("luna", "codex", ["gpt-6-luna"], PAID);
  const sonnet = tier("sonnet", "claude", ["sonnet"], PAID);
  const freeCloud = tier("free-cloud", "opencode", ["big-pickle"], ZERO);
  const tiers = [freeCloud, luna, sonnet];
  const cands = [
    { tier: freeCloud, model: "big-pickle" },
    { tier: luna, model: "gpt-6-luna" },
    { tier: sonnet, model: "sonnet" },
  ];
  const usage = [
    usageRow("codex", "luna", "gpt-6-luna", 1, 1, 0),
    usageRow("claude", "sonnet", "sonnet", 1, 1, 0),
    usageRow("opencode", "free-cloud", "big-pickle", 1, 1, 0),
  ];
  const subs = new Set(["claude"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.deepEqual(r.order.map((o) => o.cls), ["prepaid", "prepaid", "api"]);
  assert.equal(r.order[2]!.tier.name, "luna");
  assert.match(r.why, /api held back: luna/);
});

test("rotate: all-api candidates rank by load with no held-back note", () => {
  const luna = tier("luna", "codex", ["gpt-6-luna"], PAID);
  const sol = tier("sol", "codex", ["sol-model"], PAID);
  const tiers = [luna, sol];
  const cands = [
    { tier: luna, model: "gpt-6-luna" },
    { tier: sol, model: "sol-model" },
  ];
  const usage = [
    usageRow("codex", "luna", "gpt-6-luna", 1, 1, 10),
    usageRow("codex", "sol", "sol-model", 1, 1, 5),
  ];
  const subs = new Set(["claude"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.deepEqual(r.order.every((o) => o.cls === "api"), true);
  assert.equal(r.order[0]!.tier.name, "sol");
  assert.doesNotMatch(r.why, /held back/);
});

test("rotate: in-flight attempts count at the runtime's mean", () => {
  const luna = tier("luna", "codex", ["gpt-6-luna"]);
  const sonnet = tier("sonnet", "claude", ["sonnet"]);
  const tiers = [luna, sonnet];
  const cands = [
    { tier: luna, model: "gpt-6-luna" },
    { tier: sonnet, model: "sonnet" },
  ];
  const usage = [
    usageRow("codex", "luna", "gpt-6-luna", 5, 1, 1000),
    usageRow("claude", "sonnet", "sonnet", 1, 1, 3000),
  ];
  const subs = new Set(["claude", "codex"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.equal(r.order[0]!.tier.name, "sonnet");
});

test("rotate: within one runtime, the lowest-load model leads", () => {
  const freeCloud = tier("free-cloud", "opencode", ["big-pickle", "nemotron"], ZERO);
  const luna = tier("luna", "codex", ["gpt-6-luna"], PAID);
  const tiers = [freeCloud, luna];
  const cands = [
    { tier: freeCloud, model: "big-pickle" },
    { tier: freeCloud, model: "nemotron" },
    { tier: luna, model: "gpt-6-luna" },
  ];
  const usage = [
    usageRow("opencode", "free-cloud", "big-pickle", 1, 1, 10),
    usageRow("codex", "luna", "gpt-6-luna", 1, 1, 100_000),
  ];
  const subs = new Set(["codex"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.deepEqual([r.order[0]!.tier.name, r.order[0]!.model], ["free-cloud", "nemotron"]);
});

test("rotate: why formats token loads as k and M", () => {
  const luna = tier("luna", "codex", ["gpt-6-luna"]);
  const sonnet = tier("sonnet", "claude", ["sonnet"]);
  const tiers = [luna, sonnet];
  const cands = [
    { tier: luna, model: "gpt-6-luna" },
    { tier: sonnet, model: "sonnet" },
  ];
  const usage = [
    usageRow("codex", "luna", "gpt-6-luna", 1, 1, 1500),
    usageRow("claude", "sonnet", "sonnet", 1, 1, 1_200_000),
  ];
  const subs = new Set(["claude", "codex"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.match(r.why, /1\.5k/);
  assert.match(r.why, /1\.2M/);
});

test("rotate: a runtime with only uncounted attempts falls back to the global mean", () => {
  const luna = tier("luna", "codex", ["gpt-6-luna"]);
  const sonnet = tier("sonnet", "claude", ["sonnet"]);
  const tiers = [luna, sonnet];
  const cands = [
    { tier: luna, model: "gpt-6-luna" },
    { tier: sonnet, model: "sonnet" },
  ];
  // codex has 3 uncounted attempts and no counted ones, so its mean falls back to the
  // global mean (900, from claude's one counted attempt): load = 0 + 3*900 = 2700.
  const usage = [
    usageRow("codex", "luna", "gpt-6-luna", 3, 0, 0),
    usageRow("claude", "sonnet", "sonnet", 1, 1, 900),
  ];
  const subs = new Set(["claude", "codex"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.equal(r.order[0]!.tier.name, "sonnet");
});

test("rotate: empty usage in subscription mode ranks everything at zero load", () => {
  const luna = tier("luna", "codex", ["gpt-6-luna"]);
  const sonnet = tier("sonnet", "claude", ["sonnet"]);
  const tiers = [luna, sonnet];
  const cands = [
    { tier: luna, model: "gpt-6-luna" },
    { tier: sonnet, model: "sonnet" },
  ];
  const subs = new Set(["claude", "codex"]);
  const r = rotate(cands, [], subs, tiers, "rotation");
  assert.equal(r.order.length, 2);
  assert.match(r.why, /\(subscription, 24h tokens\)/);
});

test("rotate: a candidate whose runtime has no usage rows at all loads zero", () => {
  const freeCloud = tier("free-cloud", "opencode", ["big-pickle"], ZERO);
  const luna = tier("luna", "codex", ["gpt-6-luna"], PAID);
  const tiers = [freeCloud, luna];
  const cands = [
    { tier: freeCloud, model: "big-pickle" },
    { tier: luna, model: "gpt-6-luna" },
  ];
  const usage = [usageRow("codex", "luna", "gpt-6-luna", 1, 1, 1000)];
  const subs = new Set(["codex"]);
  const r = rotate(cands, usage, subs, tiers, "rotation");
  assert.equal(r.order[0]!.tier.name, "free-cloud");
});

test("rotate: equal loads break first by ladder order, then by model order", () => {
  const tierA = tier("tier-a", "opencode", ["m-first", "m-second"], ZERO);
  const tierB = tier("tier-b", "opencode", ["m-only"], ZERO);
  const tiers = [tierA, tierB];
  const cands = [
    { tier: tierB, model: "m-only" },
    { tier: tierA, model: "m-second" },
    { tier: tierA, model: "m-first" },
  ];
  const subs = new Set(["claude"]);
  const r = rotate(cands, [], subs, tiers, "rotation");
  assert.deepEqual(
    r.order.map((o) => [o.tier.name, o.model]),
    [
      ["tier-a", "m-first"],
      ["tier-a", "m-second"],
      ["tier-b", "m-only"],
    ],
  );
});

test("S4: budget sort swaps only measured subscription slots and explains moved rates", () => {
  const now = 1_792_620_000_000;
  const free = tier("free", "opencode", ["free"], ZERO);
  const codex = tier("codex", "codex", ["codex"]);
  const unmeasured = tier("unmeasured", "opencode", ["unmeasured"]);
  const claude = tier("claude", "claude", ["claude"]);
  const tiers = [free, codex, unmeasured, claude];
  const cands = tiers.map((t) => ({ tier: t, model: t.models[0]! }));
  const budgets = { now, overrides: new Map<string, number>(), snapshots: new Map([
    ["codex", { runtime: "codex", source: "cli" as const, at: now, windows: [{ name: "7d", usedPct: 0.5, resetsAt: now + 168 * 3_600_000 }] }],
    ["claude", { runtime: "claude", source: "cli" as const, at: now, windows: [{ name: "5h", usedPct: 0.1, resetsAt: now + 3600_000 }] }],
  ]) };
  const result = rotate(cands, [], new Set(["codex", "claude", "opencode"]), tiers, "rotation", budgets);
  assert.deepEqual(result.order.map((x) => x.tier.name), ["free", "claude", "unmeasured", "codex"]);
  assert.match(result.why, /budget R:.*claude.*5h.*codex.*7d/);
});

test("S4: equal sustainable rates keep load-order ties stable", () => {
  const now = 1_792_620_000_000;
  const codex = tier("codex", "codex", ["codex"]);
  const claude = tier("claude", "claude", ["claude"]);
  const tiers = [codex, claude];
  const budgets = { now, overrides: new Map<string, number>(), snapshots: new Map(["codex", "claude"].map((runtime) => [runtime, {
    runtime, source: "cli" as const, at: now, windows: [{ name: "5h", usedPct: 0.5, resetsAt: now + 3600_000 }],
  }])) };
  const result = rotate(tiers.map((t) => ({ tier: t, model: t.models[0]! })), [], new Set(["codex", "claude"]), tiers, "rotation", budgets);
  assert.deepEqual(result.order.map((x) => x.tier.name), ["codex", "claude"]);
  assert.match(result.why, /budget R:/);
});

test("S4: a free tier on a budgeted runtime is never measured, even with a snapshot for that runtime", () => {
  const now = 1_792_620_000_000;
  const free = tier("free-cloud", "opencode", ["free"], ZERO);
  const paid = tier("opencode-paid", "opencode", ["paid"]);
  const claude = tier("claude", "claude", ["claude"]);
  const tiers = [free, paid, claude];
  const cands = tiers.map((t) => ({ tier: t, model: t.models[0]! }));
  const budgets = { now, overrides: new Map<string, number>(), snapshots: new Map([
    ["opencode", { runtime: "opencode", source: "cli" as const, at: now, windows: [{ name: "7d", usedPct: 0.5, resetsAt: now + 168 * 3_600_000 }] }],
    ["claude", { runtime: "claude", source: "cli" as const, at: now, windows: [{ name: "5h", usedPct: 0.1, resetsAt: now + 3600_000 }] }],
  ]) };
  const result = rotate(cands, [], new Set(["opencode", "claude"]), tiers, "rotation", budgets);
  assert.deepEqual(result.order.map((x) => x.tier.name), ["free-cloud", "claude", "opencode-paid"]);
  assert.match(result.why, /budget R:.*claude.*5h.*opencode.*7d/);
});

test("S9: budget R explains equal rates, age, cooldown, stale, reset, and missing data", () => {
  const now = 1_792_620_000_000;
  const codex = tier("codex", "codex", ["codex"]);
  const claude = tier("claude", "claude", ["claude"]);
  const grok = tier("grok", "grok" as Runtime, ["grok"]);
  const limited = tier("limited", "opencode", ["limited"]);
  const missing = tier("missing", "watch", ["missing"]);
  const tiers = [codex, claude, grok, limited, missing];
  const snapshots = new Map([
    ["codex", { runtime: "codex", source: "cli" as const, at: now - 180_000, windows: [{ name: "7d", usedPct: 0.5, resetsAt: now + 168 * 3_600_000 }] }],
    ["claude", { runtime: "claude", source: "cli" as const, at: now - 7 * 3_600_000, windows: [{ name: "5h", usedPct: 0.5, resetsAt: now + 3600_000 }] }],
    ["grok", { runtime: "grok", source: "cli" as const, at: now, windows: [{ name: "7d", usedPct: 0.5, resetsAt: now - 1 }] }],
  ]);
  const usage: ModelUsage[] = [{ runtime: "opencode", tier: "limited", model: "limited", attempts: 1, counted: 1, tokens: 1, rateLimitedAt: now - 1000 }];
  const result = rotate(tiers.map((t) => ({ tier: t, model: t.models[0]! })), usage, new Set(["codex", "claude", "grok", "opencode", "watch"]), tiers, "rotation", {
    now, snapshots, overrides: new Map(),
  });
  assert.match(result.why, /budget R:/);
  assert.match(result.why, /codex .*%\/day \(7d, 3m old\)/);
  assert.match(result.why, /claude stale \(7h\)/);
  assert.match(result.why, /grok reset/);
  assert.match(result.why, /opencode rate-limited/);
  assert.match(result.why, /watch no data/);
});

test("S9: a single subscription candidate still carries its budget explanation", () => {
  const now = 1_792_620_000_000;
  const candidate = tier("codex", "codex", ["codex"]);
  const result = rotate([{ tier: candidate, model: "codex" }], [], new Set(["codex"]), [candidate], "rotation", {
    now,
    overrides: new Map(),
    snapshots: new Map([["codex", { runtime: "codex", source: "cli", at: now - 12_000, windows: [{ name: "7d", usedPct: 0.5, resetsAt: now + 168 * 3_600_000 }] }]]),
  });
  assert.match(result.why, /budget R: codex .*%\/day \(7d, 12s old\)/);
});

// #514: rotation shares runs in proportion to budget rate instead of handing every pick to the highest R.
const H = 3_600_000;
function simulate(
  windows: Record<string, { usedPct: number; resetsAt: number; name: string }>,
  startTokens: Record<string, number>,
  runs: number,
  tokensPerRun = 100_000,
): Map<string, number> {
  const now = 1_792_620_000_000;
  const names = Object.keys(windows);
  const tiers = names.map((r) => tier(r, r as Runtime, [r]));
  const cands = tiers.map((t) => ({ tier: t, model: t.models[0]! }));
  const snapshots = new Map(names.map((r) => {
    const w = windows[r]!;
    return [r, { runtime: r, source: "cli" as const, at: now, windows: [{ name: w.name, usedPct: w.usedPct, resetsAt: now + w.resetsAt }] }];
  }));
  const tokens = new Map(names.map((r) => [r, startTokens[r] ?? 0]));
  const picks = new Map(names.map((r) => [r, 0]));
  for (let i = 0; i < runs; i++) {
    const usage = names.map((r) => usageRow(r, r, r, 1, 1, tokens.get(r)!));
    const head = rotate(cands, usage, new Set(names), tiers, "rotation", { now, overrides: new Map(), snapshots }).order[0]!;
    picks.set(head.tier.runtime, picks.get(head.tier.runtime)! + 1);
    tokens.set(head.tier.runtime, tokens.get(head.tier.runtime)! + tokensPerRun);
  }
  return picks;
}

test("#514: a near-reset runtime does not take every pick over a run of dispatches", () => {
  const picks = simulate({
    claude: { name: "7d", usedPct: 0.55, resetsAt: 2 * H },
    grok: { name: "7d", usedPct: 0.3, resetsAt: 79 * H },
    codex: { name: "7d", usedPct: 0.5, resetsAt: 71 * H },
  }, {}, 60);
  assert.ok(picks.get("claude")! < 60, `claude took ${picks.get("claude")} of 60`);
  assert.ok(picks.get("claude")! > picks.get("grok")!, "the near-reset runtime still gets the largest share");
  assert.ok(picks.get("grok")! > 0 && picks.get("codex")! > 0);
});

test("#514: a lower-R runtime with budget left still gets its share", () => {
  // The issue's numbers: claude already carries 20x codex's 24h tokens and is near its reset.
  const picks = simulate({
    claude: { name: "7d", usedPct: 0.55, resetsAt: 2 * H },
    grok: { name: "7d", usedPct: 0.3, resetsAt: 79 * H },
    codex: { name: "7d", usedPct: 0.5, resetsAt: 71 * H },
  }, { claude: 6_800_000, grok: 5_700_000, codex: 347_000 }, 40);
  assert.ok(picks.get("codex")! >= 10, `codex got ${picks.get("codex")} of 40`);
});

test("#514: picks settle in proportion to budget rate", () => {
  // Rates 2:1 (equal windows, half the remaining budget) -> about two thirds of the picks.
  const picks = simulate({
    a: { name: "7d", usedPct: 0.2, resetsAt: 100 * H },
    b: { name: "7d", usedPct: 0.6, resetsAt: 100 * H },
  }, {}, 90);
  assert.ok(Math.abs(picks.get("a")! - 60) <= 2, `a got ${picks.get("a")} of 90`);
});

test("#514: a rate-limited runtime sorts last even with no load", () => {
  const now = 1_792_620_000_000;
  const codex = tier("codex", "codex", ["codex"]);
  const claude = tier("claude", "claude", ["claude"]);
  const tiers = [codex, claude];
  const usage: ModelUsage[] = [
    { runtime: "codex", tier: "codex", model: "codex", attempts: 1, counted: 0, tokens: 0, rateLimitedAt: now - 1000 },
    usageRow("claude", "claude", "claude", 1, 1, 5_000_000),
  ];
  const snapshots = new Map([["claude", { runtime: "claude", source: "cli" as const, at: now, windows: [{ name: "7d", usedPct: 0.9, resetsAt: now + 100 * H }] }]]);
  const result = rotate(tiers.map((t) => ({ tier: t, model: t.models[0]! })), usage, new Set(["codex", "claude"]), tiers, "rotation", { now, overrides: new Map(), snapshots });
  assert.deepEqual(result.order.map((x) => x.tier.name), ["claude", "codex"]);
});

test("#514: a non-finite override rate never yields a NaN ordering, and a zero rate still sorts last", () => {
  const now = 1_792_620_000_000;
  const a = tier("a", "codex", ["a"]);
  const b = tier("b", "claude", ["b"]);
  const tiers = [a, b];
  const win = (r: string, usedPct: number) => [r, { runtime: r, source: "cli" as const, at: now, windows: [{ name: "7d", usedPct, resetsAt: now + 100 * H }] }] as const;
  const usage = [usageRow("codex", "a", "a", 1, 1, Number.POSITIVE_INFINITY), usageRow("claude", "b", "b", 1, 1, 1000)];
  const result = rotate(tiers.map((t) => ({ tier: t, model: t.models[0]! })), usage, new Set(["codex", "claude"]), tiers, "rotation", {
    now, overrides: new Map([["codex", Number.POSITIVE_INFINITY]]), snapshots: new Map([win("codex", 0.5), win("claude", 1)]),
  });
  assert.deepEqual(result.order.map((x) => x.tier.name), ["a", "b"]);
});

for (const [label, weight] of [["negative", -2], ["infinite", Number.POSITIVE_INFINITY], ["NaN", Number.NaN]] as const) {
  test(`#514: a ${label} stored override weight sorts its runtime last instead of first`, () => {
    const now = 1_792_620_000_000;
    const a = tier("a", "codex", ["a"]);
    const b = tier("b", "claude", ["b"]);
    const tiers = [a, b];
    const win = (r: string) => [r, { runtime: r, source: "cli" as const, at: now, windows: [{ name: "7d", usedPct: 0.5, resetsAt: now + 100 * H }] }] as const;
    // a carries no load, so with a sane weight it would come first.
    const usage = [usageRow("claude", "b", "b", 1, 1, 5_000_000)];
    const result = rotate(tiers.map((t) => ({ tier: t, model: t.models[0]! })), usage, new Set(["codex", "claude"]), tiers, "rotation", {
      now, overrides: new Map([["codex", weight]]), snapshots: new Map([win("codex"), win("claude")]),
    });
    assert.deepEqual(result.order.map((x) => x.tier.name), ["b", "a"]);
  });
}
