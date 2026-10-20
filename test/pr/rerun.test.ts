import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { prRerun } from "../../src/pr/rerun.ts";
import { readPr, writePr } from "../../src/pr/state.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";

function fixture(check: { name: string; conclusion: string; actions?: boolean }) {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const sha = "head-sha";
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "pr-rerun-gh-")), {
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
