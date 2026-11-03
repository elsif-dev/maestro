import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { prRerun } from "../../src/pr/rerun.ts";
import { readPr, writePr } from "../../src/pr/state.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { tempDir } from "../helpers/tmp.ts";

function fixture(check: { name: string; conclusion: string; actions?: boolean }) {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const sha = "head-sha";
  const gh = fakeGh(tempDir("pr-rerun-gh-"), {
    pulls: [{ number: 12, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha }],
    checks: { [sha]: [[{ name: check.name, status: "completed", conclusion: check.conclusion, details_url: check.actions ? "https://github.com/o/r/actions/runs/456/job/789" : null, html_url: "https://example.test/check" }]] },
  });
  const ctx = p.ctx();
  ctx.env.PATH = `${dirname(gh.bin)}:${ctx.env.PATH}`;
  writePr(ctx.store, p.root, { number: 12, url: "url", branch: "feat/x", base: "main", rounds: 0, reruns: {} });
  return { p, gh, ctx };
}

test("reruns a failed actions check", async () => {
  const { p, gh, ctx } = fixture({ name: "test", conclusion: "failure", actions: true });
  const result = await prRerun(ctx, { cwd: p.root, check: "test" });
  assert.deepEqual(gh.state().reruns, [456]);
  assert.equal(result.workflow_run, 456);
  assert.equal(result.reruns, 1);
  assert.equal(readPr(ctx.store, p.root)?.reruns.test, 1);
});

test("second rerun hits the cap", async () => {
  const { p, gh, ctx } = fixture({ name: "test", conclusion: "failure", actions: true });
  await prRerun(ctx, { cwd: p.root, check: "test" });
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }), (e: unknown) => e instanceof UsageError && e.message === "rerun cap reached for test");
  assert.deepEqual(gh.state().reruns, [456]);
  assert.equal(readPr(ctx.store, p.root)?.reruns.test, 1);
});

test("non-actions check refused", async () => {
  const { p, ctx } = fixture({ name: "test", conclusion: "failure" });
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }), (e: unknown) => e instanceof UsageError && e.message === "test is not a GitHub Actions check");
});

test("passing check refused", async () => {
  const { p, ctx } = fixture({ name: "test", conclusion: "success", actions: true });
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }), (e: unknown) => e instanceof UsageError && e.message === "no failed check named test");
});

test("stuck pending Actions run is cancelled, waited on, rerun, and recorded", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const sha = "head-sha";
  const gh = fakeGh(tempDir("pr-rerun-stuck-"), {
    pulls: [{ number: 12, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha }],
    checks: { [sha]: [[{ name: "test", status: "in_progress", conclusion: null, started_at: "2026-10-01T00:00:00Z", details_url: "https://github.com/o/r/actions/runs/456/job/789", html_url: "url" }]] },
  });
  const ctx = p.ctx();
  ctx.env.PATH = `${dirname(gh.bin)}:${ctx.env.PATH}`;
  writePr(ctx.store, p.root, { number: 12, url: "url", branch: "feat/x", base: "main", rounds: 0, reruns: {} });
  const result = await prRerun(ctx, { cwd: p.root, check: "test" }, { sleep: async () => {}, waitMs: 0 });
  assert.deepEqual(result, { check: "test", workflow_run: 456, reruns: 1, cancelled: "cancel" });
  assert.deepEqual(gh.state().cancelled, [456]);
  assert.deepEqual(gh.state().fullReruns, [456], "a cancelled run needs a full rerun: rerun-failed-jobs may skip cancelled jobs");
  assert.deepEqual(gh.state().reruns ?? [], []);
  assert.equal(readPr(ctx.store, p.root)?.reruns.test, 1);
});

function stuckFixture(extra: Parameters<typeof fakeGh>[1] = {}) {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const sha = "head-sha";
  const gh = fakeGh(tempDir("pr-rerun-stuck-"), {
    pulls: [{ number: 12, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha }],
    checks: { [sha]: [[{ name: "test", status: "in_progress", conclusion: null, started_at: "2026-10-01T00:00:00Z", details_url: "https://github.com/o/r/actions/runs/456/job/789", html_url: "url" }]] },
    ...extra,
  });
  const ctx = p.ctx(); ctx.env.PATH = `${dirname(gh.bin)}:${ctx.env.PATH}`;
  writePr(ctx.store, p.root, { number: 12, url: "url", branch: "feat/x", base: "main", rounds: 0, reruns: {} });
  return { p, gh, ctx };
}

test("cancel failure falls back to force-cancel", async () => {
  const { p, gh, ctx } = stuckFixture({ cancelFailure: { status: 502 } });
  const result = await prRerun(ctx, { cwd: p.root, check: "test" }, { sleep: async () => {}, waitMs: 0 });
  assert.equal(result.cancelled, "force-cancel");
  assert.deepEqual(gh.state().cancelled ?? [], []);
  assert.deepEqual(gh.state().forceCancelled, [456]);
  assert.deepEqual(gh.state().fullReruns, [456], "a cancelled run needs a full rerun: rerun-failed-jobs may skip cancelled jobs");
  assert.deepEqual(gh.state().reruns ?? [], []);
});

test("a cancel answered 409 (run already completed) skips force-cancel and reruns", async () => {
  const { p, gh, ctx } = stuckFixture({
    failOnce: { path: "repos/o/r/actions/runs/456/cancel", stderr: "gh: Cannot cancel a workflow run that is completed. (HTTP 409)", exit: 1 },
    runs: { "456": { status: "completed", conclusion: "cancelled" } },
  });
  const result = await prRerun(ctx, { cwd: p.root, check: "test" }, { sleep: async () => {}, waitMs: 0 });
  assert.equal(result.cancelled, "cancel");
  assert.deepEqual(gh.state().forceCancelled ?? [], []);
  assert.deepEqual(gh.state().fullReruns, [456], "a cancelled run needs a full rerun: rerun-failed-jobs may skip cancelled jobs");
  assert.deepEqual(gh.state().reruns ?? [], []);
  assert.equal(readPr(ctx.store, p.root)?.reruns.test, 1);
});

test("both cancellation attempts failing refuses without rerun or recording", async () => {
  const { p, gh, ctx } = stuckFixture({ cancelFailure: { status: 502 }, failOnce: { path: "repos/o/r/actions/runs/456/force-cancel", stderr: "gh: Gateway Timeout (HTTP 504)", exit: 1 } });
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }), (e: unknown) => e instanceof UsageError && /GitHub refused/.test(e.message) && /HTTP 502/.test(e.message) && /HTTP 504/.test(e.message));
  assert.deepEqual(gh.state().reruns ?? [], []);
  assert.deepEqual(gh.state().fullReruns ?? [], []);
  assert.deepEqual(readPr(ctx.store, p.root)?.reruns, {});
});

test("still-running cancellation times out without recording", async () => {
  const { p, gh, ctx } = stuckFixture({ runs: { "456": { status: "in_progress", conclusion: null } } });
  let now = ctx.now(); ctx.now = () => now;
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }, { waitMs: 10, pollMs: 5, sleep: async (ms) => { now += ms; } }), (e: unknown) => e instanceof UsageError && /still cancelling.*retry pr_rerun later/.test(e.message));
  assert.deepEqual(gh.state().reruns ?? [], []);
  assert.deepEqual(gh.state().fullReruns ?? [], []);
  assert.equal(readPr(ctx.store, p.root)?.reruns.test, undefined);
});

test("pending Actions check younger than stuck_s is refused", async () => {
  const { p, gh, ctx } = stuckFixture();
  const recent = new Date(ctx.now() - 60_000).toISOString();
  gh.set({ checks: { "head-sha": [[{ name: "test", status: "in_progress", conclusion: null, started_at: recent, details_url: "https://github.com/o/r/actions/runs/456/job/789", html_url: "url" }]] } });
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }), (e: unknown) => e instanceof UsageError && /still running.*only cancels runs stuck longer than 1800s/.test(e.message));
  assert.deepEqual(gh.state().cancelled ?? [], []);
});

/** A stuck check sharing run 456 with a passing sibling; a full rerun restarts both. */
function stuckWithPassingSibling() {
  const f = stuckFixture();
  f.gh.set({ checks: { "head-sha": [[
    { name: "test", status: "in_progress", conclusion: null, started_at: "2026-10-01T00:00:00Z", details_url: "https://github.com/o/r/actions/runs/456/job/789", html_url: "url" },
    { name: "lint", status: "completed", conclusion: "success", started_at: "2026-10-01T00:00:00Z", details_url: "https://github.com/o/r/actions/runs/456/job/790", html_url: "url" },
  ]] } });
  return f;
}

test("a stuck full rerun counts passing siblings in the same run against the cap", async () => {
  const { p, gh, ctx } = stuckWithPassingSibling();
  writePr(ctx.store, p.root, { ...readPr(ctx.store, p.root)!, reruns: { lint: 1 } });
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }), (e: unknown) => e instanceof UsageError && e.message === "rerun cap reached for lint");
  assert.deepEqual(gh.state().cancelled ?? [], []);
});

test("a stuck full rerun records every check in the run, passing ones included", async () => {
  const { p, ctx } = stuckWithPassingSibling();
  await prRerun(ctx, { cwd: p.root, check: "test" }, { sleep: async () => {}, waitMs: 0 });
  assert.deepEqual(readPr(ctx.store, p.root)?.reruns, { test: 1, lint: 1 });
});

test("a retry that finds the stuck run already cancelled reruns the whole run", async () => {
  // A prior pr_rerun cancelled the run but timed out waiting; the check now reads as a cancelled failure.
  const { p, gh, ctx } = stuckFixture();
  gh.set({ checks: { "head-sha": [[
    { name: "test", status: "completed", conclusion: "cancelled", started_at: "2026-10-01T00:00:00Z", details_url: "https://github.com/o/r/actions/runs/456/job/789", html_url: "url" },
    { name: "lint", status: "completed", conclusion: "success", started_at: "2026-10-01T00:00:00Z", details_url: "https://github.com/o/r/actions/runs/456/job/790", html_url: "url" },
  ]] }, runs: { "456": { status: "in_progress", conclusion: null } } });
  let polls = 0;
  const result = await prRerun(ctx, { cwd: p.root, check: "test" }, {
    sleep: async () => { polls++; gh.set({ runs: { "456": { status: "completed", conclusion: "cancelled" } } }); },
  });
  assert.equal(polls, 1, "waits for the run itself to finish cancelling before rerunning");
  assert.equal(result.cancelled, undefined, "nothing left to cancel");
  assert.deepEqual(gh.state().cancelled ?? [], []);
  assert.deepEqual(gh.state().fullReruns, [456], "rerun-failed-jobs may skip cancelled jobs");
  assert.deepEqual(gh.state().reruns ?? [], []);
  assert.deepEqual(readPr(ctx.store, p.root)?.reruns, { test: 1, lint: 1 });
});

test("stuck sibling cap is checked before cancellation", async () => {
  const { p, gh, ctx } = stuckFixture();
  writePr(ctx.store, p.root, { ...readPr(ctx.store, p.root)!, reruns: { test: 1 } });
  await assert.rejects(prRerun(ctx, { cwd: p.root, check: "test" }), (e: unknown) => e instanceof UsageError && e.message === "rerun cap reached for test");
  assert.deepEqual(gh.state().cancelled ?? [], []);
});

/** Two failed checks whose job URLs point at the same Actions workflow run. */
function siblingFixture() {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const sha = "head-sha";
  const gh = fakeGh(tempDir("pr-rerun-gh-"), {
    pulls: [{ number: 12, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha }],
    checks: {
      [sha]: [[
        { name: "unit", status: "completed", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/456/job/1", html_url: "https://example.test/unit" },
        { name: "lint", status: "completed", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/456/job/2", html_url: "https://example.test/lint" },
        { name: "other-run", status: "completed", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/999/job/3", html_url: "https://example.test/other" },
      ]],
    },
  });
  const ctx = p.ctx();
  ctx.env.PATH = `${dirname(gh.bin)}:${ctx.env.PATH}`;
  writePr(ctx.store, p.root, { number: 12, url: "url", branch: "feat/x", base: "main", rounds: 0, reruns: {} });
  return { p, gh, ctx };
}

test("reruns every failed check sharing the workflow run, and records rerun_at for each", async () => {
  const { p, gh, ctx } = siblingFixture();
  const before = ctx.now();
  const result = await prRerun(ctx, { cwd: p.root, check: "unit" });
  assert.equal(result.workflow_run, 456);
  assert.deepEqual(gh.state().reruns, [456]);
  const pr = readPr(ctx.store, p.root)!;
  assert.equal(pr.reruns.unit, 1);
  assert.equal(pr.reruns.lint, 1, "lint shares unit's workflow run, so it is reran too");
  assert.equal(pr.reruns["other-run"], undefined, "a different workflow run is untouched");
  assert.ok((pr.rerun_at?.unit ?? 0) >= before);
  assert.ok((pr.rerun_at?.lint ?? 0) >= before);
});

test("refuses when any check sharing the workflow run is already at the cap", async () => {
  const { p, ctx } = siblingFixture();
  await prRerun(ctx, { cwd: p.root, check: "unit" }); // bumps both unit and lint to 1 (the cap)
  await assert.rejects(
    prRerun(ctx, { cwd: p.root, check: "unit" }),
    (e: unknown) => e instanceof UsageError && /rerun cap reached for (unit|lint)/.test(e.message),
  );
  assert.deepEqual(readPr(ctx.store, p.root)?.reruns, { unit: 1, lint: 1 });
});

test("normal failed rerun ignores pending sibling checks", async () => {
  const { p, gh, ctx } = siblingFixture();
  gh.set({ checks: { "head-sha": [[
    { name: "unit", status: "completed", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/456/job/1", html_url: "url" },
    { name: "lint", status: "in_progress", conclusion: null, details_url: "https://github.com/o/r/actions/runs/456/job/2", html_url: "url" },
  ]] } });
  writePr(ctx.store, p.root, { ...readPr(ctx.store, p.root)!, reruns: { lint: 1 } });
  const result = await prRerun(ctx, { cwd: p.root, check: "unit" });
  assert.equal(result.reruns, 1);
  assert.deepEqual(readPr(ctx.store, p.root)?.reruns, { lint: 1, unit: 1 });
});
