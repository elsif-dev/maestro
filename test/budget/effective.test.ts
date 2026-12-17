import { test } from "node:test";
import assert from "node:assert/strict";
import { sustainableRate, withinCooldown } from "../../src/budget/effective.ts";
import type { BudgetSnapshot } from "../../src/budget/source.ts";
import type { ModelUsage } from "../../src/store/store.ts";

const NOW = 1_792_620_000_000;
const hours = (n: number) => NOW + n * 3_600_000;
const snap = (runtime: string, windows: BudgetSnapshot["windows"]): BudgetSnapshot => ({ runtime, windows, source: "cli", at: NOW });

test("S3: worked grok/codex/claude rates choose the minimum binding window", () => {
  const grok = sustainableRate("grok", snap("grok", [{ name: "7d", usedPct: 0.05, resetsAt: hours(24) }]), 1, [], NOW);
  const codex = sustainableRate("codex", snap("codex", [{ name: "7d", usedPct: 0.5, resetsAt: hours(168) }]), 1, [], NOW);
  const claude = sustainableRate("claude", snap("claude", [
    { name: "5h", usedPct: 0.2, resetsAt: hours(2) }, { name: "7d", usedPct: 0.68, resetsAt: hours(120) },
  ]), 1, [], NOW);
  assert.equal(grok?.ratePerHour, 0.95 / 24);
  assert.equal(codex?.ratePerHour, 0.5 / 168);
  assert.ok(Math.abs((claude?.ratePerHour ?? 0) - 0.32 / 120) < 1e-12);
  assert.equal(claude?.binding?.name, "7d");
});

test("S3: reset floor and override multiply the rate", () => {
  const snapshot = snap("codex", [{ name: "5h", usedPct: 0.5, resetsAt: hours(0.01) }]);
  assert.equal(sustainableRate("codex", snapshot, 2, [], NOW)?.ratePerHour, (0.5 / 5) * 2);
});

test("#514: a window near its reset counts as at least a day away (or its full length if shorter)", () => {
  const nearReset = snap("claude", [{ name: "7d", usedPct: 0.55, resetsAt: hours(2) }]);
  assert.equal(sustainableRate("claude", nearReset, 1, [], NOW)?.ratePerHour, 0.45 / 24);
  const short = snap("claude", [{ name: "5h", usedPct: 0.5, resetsAt: hours(1) }]);
  assert.equal(sustainableRate("claude", short, 1, [], NOW)?.ratePerHour, 0.5 / 5);
  const bogus = snap("claude", [{ name: "bogus", usedPct: 0.5, resetsAt: hours(0.01) }]);
  assert.equal(sustainableRate("claude", bogus, 1, [], NOW)?.ratePerHour, 0.5 / 0.25);
});

test("S2/S3: stale fixed windows are ignored while rolling windows remain", () => {
  const s = snap("grok", [{ name: "5h", usedPct: 1, resetsAt: NOW }, { name: "7d", usedPct: 0.3, resetsAt: null }]);
  assert.equal(sustainableRate("grok", s, 1, [], NOW)?.ratePerHour, 0.7 / 168);
  assert.equal(sustainableRate("grok", snap("grok", [s.windows[0]!]), 1, [], NOW), null);
  assert.equal(sustainableRate("grok", undefined, 1, [], NOW), null);
});

test("S3: sustainableRate never throws on an invalid rolling window name, skipping it instead", () => {
  const onlyBad = snap("grok", [{ name: "bogus", usedPct: 0.1, resetsAt: null }]);
  assert.equal(sustainableRate("grok", onlyBad, 1, [], NOW), null);
  const mixed = snap("grok", [{ name: "bogus", usedPct: 0.1, resetsAt: null }, { name: "7d", usedPct: 0.3, resetsAt: null }]);
  assert.equal(sustainableRate("grok", mixed, 1, [], NOW)?.binding?.name, "7d");
});

test("S3: sustainableRate skips a window whose computed rate is not finite (NaN or Infinity usedPct)", () => {
  const onlyNan = snap("grok", [{ name: "7d", usedPct: NaN, resetsAt: hours(24) }]);
  assert.equal(sustainableRate("grok", onlyNan, 1, [], NOW), null);
  const mixed = snap("grok", [
    { name: "5h", usedPct: Infinity, resetsAt: hours(2) }, { name: "7d", usedPct: 0.3, resetsAt: hours(100) },
  ]);
  assert.equal(sustainableRate("grok", mixed, 1, [], NOW)?.binding?.name, "7d");
});

test("S3: rate-limit cooldown overrides even a fresh signal, then expires", () => {
  const usage: ModelUsage[] = [{ runtime: "claude", tier: "sonnet", model: "m", attempts: 1, counted: 1, tokens: 1, rateLimitedAt: NOW - 1000 }];
  const s = snap("claude", [{ name: "5h", usedPct: 0.1, resetsAt: hours(2) }]);
  assert.equal(withinCooldown(usage, "claude", NOW), true);
  assert.deepEqual(sustainableRate("claude", s, 1, usage, NOW), { ratePerHour: 0, source: "rate_limited" });
  assert.equal(withinCooldown(usage, "claude", NOW + 16 * 60_000), false);
  assert.ok((sustainableRate("claude", s, 1, usage, NOW + 16 * 60_000)?.ratePerHour ?? 0) > 0);
});

test("S8: snapshots older than six hours and fully reset windows do not produce a rate", async () => {
  const { STALE_MAX_AGE_MS } = await import("../../src/budget/effective.ts");
  const old = { ...snap("grok", [{ name: "7d", usedPct: 0.1, resetsAt: hours(24) }]), at: NOW - STALE_MAX_AGE_MS - 1 };
  assert.equal(sustainableRate("grok", old, 1, [], NOW), null);
  const reset = snap("grok", [{ name: "5h", usedPct: 0.1, resetsAt: NOW - 1 }]);
  assert.equal(sustainableRate("grok", reset, 1, [], NOW), null);
});

test("S8: cooldown takes precedence over a stale snapshot", async () => {
  const { STALE_MAX_AGE_MS } = await import("../../src/budget/effective.ts");
  const stale = { ...snap("claude", [{ name: "5h", usedPct: 0.1, resetsAt: hours(2) }]), at: NOW - STALE_MAX_AGE_MS - 1 };
  const usage: ModelUsage[] = [{ runtime: "claude", tier: "sonnet", model: "m", attempts: 1, counted: 1, tokens: 1, rateLimitedAt: NOW - 1000 }];
  assert.deepEqual(sustainableRate("claude", stale, 1, usage, NOW), { ratePerHour: 0, source: "rate_limited" });
});

test("S9: age labels retain the seconds, minutes, hours, and days grammar", async () => {
  const { ageLabel } = await import("../../src/budget/effective.ts");
  assert.equal(ageLabel(12_000), "12s");
  assert.equal(ageLabel(3 * 60_000), "3m");
  assert.equal(ageLabel(7 * 3_600_000), "7h");
  assert.equal(ageLabel(2 * 24 * 3_600_000), "2d");
});
