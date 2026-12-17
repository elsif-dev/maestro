import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeKickoffWrapup } from "./kickoff-wrapup.ts";

test("kickoff and wrapup return the scripted result per repo and record the call", async () => {
  const { runner, calls } = createFakeKickoffWrapup({
    kickoff: { "/repo/a": { ok: true, summary: "started", worktrees: ["/repo/a/.wt/1"] } },
    wrapup: { "/repo/a": { ok: false, error: "dirty worktree" } },
  });
  assert.deepEqual(await runner.kickoff("/repo/a"), { ok: true, summary: "started", worktrees: ["/repo/a/.wt/1"] });
  assert.deepEqual(await runner.wrapup("/repo/a"), { ok: false, error: "dirty worktree" });
  assert.deepEqual(calls, [{ kind: "kickoff", repo: "/repo/a" }, { kind: "wrapup", repo: "/repo/a" }]);
});

test("an array script is consumed in sequence per repo, repeating the last entry", async () => {
  const { runner } = createFakeKickoffWrapup({
    kickoff: { "/repo/b": [{ ok: true, summary: "first", worktrees: [] }, { ok: true, summary: "second", worktrees: [] }] },
  });
  assert.deepEqual(await runner.kickoff("/repo/b"), { ok: true, summary: "first", worktrees: [] });
  assert.deepEqual(await runner.kickoff("/repo/b"), { ok: true, summary: "second", worktrees: [] });
  assert.deepEqual(await runner.kickoff("/repo/b"), { ok: true, summary: "second", worktrees: [] });
});

test("'throw' simulates a crash", async () => {
  const { runner } = createFakeKickoffWrapup({ wrapup: { "/repo/c": "throw" } });
  await assert.rejects(() => runner.wrapup("/repo/c"), /simulated crash during wrapup/);
});

test("an unscripted repo throws a clear error", async () => {
  const { runner } = createFakeKickoffWrapup({});
  await assert.rejects(() => runner.kickoff("/repo/unscripted"), /no scripted kickoff result/);
});
