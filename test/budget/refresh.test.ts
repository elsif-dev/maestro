import assert from "node:assert/strict";
import { test } from "node:test";

test("S4: refresher deduplicates concurrent captures, observes per-runtime TTL, and isolates failures", async () => {
  let create: (typeof import("../../src/budget/refresh.ts"))["createBudgetRefresher"] | undefined;
  try { ({ createBudgetRefresher: create } = await import("../../src/budget/refresh.ts")); }
  catch { assert.fail("missing budget refresher behavior: src/budget/refresh.ts is not implemented"); }
  const snapshots = new Map<string, any>();
  const previous = { runtime: "codex", source: "cli", at: -100_000, windows: [] };
  snapshots.set("codex", previous);
  const counts = new Map<string, number>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const store = { budget: { snapshots: () => [...snapshots.values()], setSnapshot: (s: any) => snapshots.set(s.runtime, s) } } as any;
  const refresh = create!({ store, sources: {
    grok: async () => { counts.set("grok", (counts.get("grok") ?? 0) + 1); await gate; return { runtime: "grok", source: "cli", at: 1000, windows: [] }; },
    codex: async () => { counts.set("codex", (counts.get("codex") ?? 0) + 1); throw new Error("probe failed"); },
  } } as any);
  refresh.kick(["grok", "codex"], 1000);
  refresh.kick(["grok", "codex"], 1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counts.get("grok"), 1);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(snapshots.get("codex"), previous, "a failed probe must not clear the last stored row");
  refresh.kick(["grok", "codex"], 2000);
  assert.equal(counts.get("grok"), 1);
  assert.equal(counts.get("codex"), 1);
  refresh.kick(["grok", "codex"], 62_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counts.get("grok"), 2);
  assert.equal(counts.get("codex"), 2);
});

test("S5: kick returns before deferred capture settles and does not mutate the caller's pick map", async () => {
  let create: (typeof import("../../src/budget/refresh.ts"))["createBudgetRefresher"] | undefined;
  try { ({ createBudgetRefresher: create } = await import("../../src/budget/refresh.ts")); }
  catch { assert.fail("missing budget refresher behavior: src/budget/refresh.ts is not implemented"); }
  let release!: () => void;
  const deferred = new Promise<void>((resolve) => { release = resolve; });
  const snapshots = new Map<string, any>();
  const store = { budget: { snapshots: () => [...snapshots.values()], setSnapshot: (s: any) => snapshots.set(s.runtime, s) } } as any;
  const refresh = create!({ store, sources: { grok: async () => { await deferred; return { runtime: "grok", source: "cli", at: 1000, windows: [] }; } } } as any);
  const pickMap = new Map(store.budget.snapshots().map((s: any) => [s.runtime, s]));
  refresh.kick(["grok"], 1000);
  assert.equal(pickMap.has("grok"), false);
  assert.equal(snapshots.size, 0);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(snapshots.has("grok"), true);
  assert.equal(pickMap.has("grok"), false);
  const nextPickMap = new Map(store.budget.snapshots().map((s: any) => [s.runtime, s]));
  assert.equal(nextPickMap.has("grok"), true);
});

test("refresh returns captures when persistence is disabled", async () => {
  const { createBudgetRefresher } = await import("../../src/budget/refresh.ts");
  const snapshot = { runtime: "grok", source: "cli" as const, at: 1000, windows: [] };
  let writes = 0;
  let captures = 0;
  const store = { budget: { snapshots: () => [], setSnapshot: () => { writes++; } } } as any;
  const refresh = createBudgetRefresher({ store, sources: { grok: async () => { captures++; return snapshot; } } });

  const first = refresh.refresh(["grok"], 1000, { persist: false });
  const joined = refresh.refresh(["grok"], 1000, { persist: false });
  const [captured, joinedCapture] = await Promise.all([first, joined]);

  assert.equal(captured.get("grok"), snapshot);
  assert.equal(joinedCapture.get("grok"), snapshot);
  assert.equal(captures, 1);
  assert.equal(writes, 0);
});

