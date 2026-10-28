import assert from "node:assert/strict";
import { test } from "node:test";

test("S9/S12: tune table preserves row columns and explains stale and missing shares", async () => {
  let table: (typeof import("../../src/budget/table.ts"))["tuneTable"] | undefined;
  try { ({ tuneTable: table } = await import("../../src/budget/table.ts")); }
  catch { assert.fail("missing tune table behavior: src/budget/table.ts has no tuneTable export"); }
  assert.equal(typeof table, "function", "missing tuneTable export");
  const rendered = table!({ runtimes: [
    { runtime: "claude", source: "stale", window: "7d", usedPct: 0.4, resetsAt: 10, weight: 1, currentShare: 0.5, newShare: null },
    { runtime: "codex", source: "none", weight: 1, currentShare: 0.5, newShare: null },
  ], excluded: [] }, 0);
  assert.match(rendered, /runtime.*source.*window.*used.*resets in.*R %\/day.*current share.*new share/);
  assert.match(rendered, /stale/);
  assert.match(rendered, /unavailable/i);
});
