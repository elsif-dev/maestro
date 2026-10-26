import assert from "node:assert/strict";
import { test } from "node:test";
import { balanceTable } from "../../src/budget/table.ts";

test("rate-limited row has no binding rate but retains zero new share", () => {
  const table = balanceTable({
    runtimes: [{ runtime: "codex", source: "rate_limited", ratePerDay: 0, weight: 1, currentShare: 0.25, newShare: 0 }],
    excluded: [],
  }, 0);
  assert.deepEqual(table.split("\n")[1]!.trim().split(/\s+/),
    ["codex", "rate_limited", "—", "—", "—", "—", "25.0%", "0.0%"]);
});
