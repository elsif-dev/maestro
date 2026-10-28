import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const fixture = new URL("../fixtures/budget/grok-billing.jsonl", import.meta.url);

test("S11/S14: Grok probe speaks the filtered fake JSON-RPC exchange and captures weekly usage", async () => {
  let mod;
  try { mod = await import("../../src/budget/sources/grok.ts"); }
  catch { assert.fail("missing Grok billing probe behavior: src/budget/sources/grok.ts is not implemented"); }
  const lines = readFileSync(fixture, "utf8").trim().split("\n");
  const sent: string[] = [];
  const requests: unknown[] = [];
  const killed: string[] = [];
  let unrefCount = 0;
  const fake = (argv: string[]) => {
    assert.deepEqual(argv, ["grok", "agent", "--no-leader", "stdio"]);
    return {
      send(line: string) { const request = JSON.parse(line); sent.push(request.method); requests.push(request); },
      async *lines() { for (const line of lines) yield line; },
      kill() { killed.push("kill"); }, unref() { unrefCount++; },
    };
  };
  const result = await mod.readGrokBilling({ binary: "grok", env: {}, spawn: fake, timeoutMs: 1000 });
  assert.deepEqual(sent, ["initialize", "authenticate", "_x.ai/billing"]);
  assert.deepEqual(requests, [
    { id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { id: 2, method: "authenticate", params: { methodId: "cached_token" } },
    { id: 3, method: "_x.ai/billing", params: {} },
  ]);
  assert.deepEqual(result, { name: "7d", usedPct: 0.48, resetsAt: Date.parse("2026-10-27T23:27:01.246961+00:00") });
  assert.deepEqual(killed, ["kill"]);
  assert.ok(unrefCount > 0, "probe should unref its child and stdio handles");
});

test("S11: a completed probe clears its timeout timer, leaving nothing to keep a one-shot process alive", async () => {
  const mod = await import("../../src/budget/sources/grok.ts");
  const lines = readFileSync(fixture, "utf8").trim().split("\n");
  const fake = () => ({
    send() {},
    async *lines() { for (const line of lines) yield line; },
    kill() {}, unref() {},
  });
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pending = new Set<ReturnType<typeof setTimeout>>();
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, timeout?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(handler, timeout, ...args);
    pending.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    if (handle !== undefined) pending.delete(handle as ReturnType<typeof setTimeout>);
    return realClearTimeout(handle);
  }) as typeof clearTimeout;
  try {
    await mod.readGrokBilling({ binary: "grok", env: {}, spawn: fake, timeoutMs: 1000 });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
  assert.equal(pending.size, 0, "a completed probe should clear its timeout timer");
});

test("S11: Grok timeout kills its child and configured fallback remains available", async () => {
  let mod;
  try { mod = await import("../../src/budget/sources/grok.ts"); }
  catch { assert.fail("missing Grok billing probe behavior: src/budget/sources/grok.ts is not implemented"); }
  let killed = false;
  const result = await mod.readGrokBilling({
    binary: "grok", env: {}, timeoutMs: 1,
    spawn: () => ({ send() {}, async *lines() { await new Promise(() => {}); }, kill() { killed = true; }, unref() {} }),
  });
  assert.equal(result, null);
  assert.equal(killed, true);
});

test("S7/S11: registry injects the Grok probe, dates success at observation time, and falls back to configured budget", async () => {
  let registry;
  try { registry = await import("../../src/budget/registry.ts"); }
  catch { assert.fail("missing Grok source registration behavior in src/budget/registry.ts"); }
  const now = 123456;
  const transcript = readFileSync(fixture, "utf8").trim().split("\n");
  let spawned = 0;
  const successful = registry.budgetSourceFor("grok", {}, { spawn: () => {
    spawned++;
    return { send() {}, async *lines() { yield* transcript; }, kill() {}, unref() {} };
  } });
  const store = { modelUsage: () => [] } as any;
  const snapshot = await successful.capture(store, {}, undefined, now);
  assert.equal(spawned, 1);
  assert.equal(snapshot?.at, now);
  assert.equal(snapshot?.source, "cli");

  let failedProbe = 0;
  const fallback = registry.budgetSourceFor("grok", { grok: { mode: "subscription", budget: { tokens: 100, window: "7d" } } }, {
    spawn: () => { failedProbe++; throw new Error("fake spawn failure"); },
  });
  assert.deepEqual(await fallback.capture(store, {}, undefined, now), {
    runtime: "grok", source: "configured", at: now, windows: [{ name: "7d", usedPct: 0, resetsAt: null }],
  });
  assert.equal(failedProbe, 1);
});

test("S14: checked-in Grok transcript is redacted and keeps notification plus foreign result before id 3", () => {
  const records = readFileSync(fixture, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.some((row) => row.id === 1), true);
  const auth = records.find((row) => row.id === 2);
  assert.ok(auth);
  assert.doesNotMatch(JSON.stringify(auth), /email|team_id/i);
  const billingIndex = records.findIndex((row) => row.id === 3);
  assert.ok(billingIndex > 0);
  assert.ok(records.slice(2, billingIndex).some((row) => typeof row.method === "string" && row.method.startsWith("_x.ai/")));
  assert.ok(records.slice(2, billingIndex).some((row) => row.id !== undefined && row.id !== 3));
  assert.equal(records[billingIndex].result.config.creditUsagePercent, 48);
  assert.equal(records[billingIndex].result.config.currentPeriod.type, "USAGE_PERIOD_TYPE_WEEKLY");
});

