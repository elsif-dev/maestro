import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { prMerge } from "../../src/pr/merge.ts";
import { writePr } from "../../src/pr/state.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { commitInit, CONFIG, makeProject } from "../helpers/project.ts";

function fixture(t: { after(fn: () => void): void }) {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  const head = commitInit(p.root);
  const tree = execFileSync("git", ["-C", p.root, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
  const fake = fakeGh(join(p.root, "ghbin"), { pulls: [{ number: 1, head: "main", base: "main", title: "test", body: "", state: "open", merged: false, sha: head }] });
  const ctx = p.ctx();
  ctx.env.PATH = `${dirname(fake.bin)}:${ctx.env.PATH}`;
  writePr(p.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: head, rounds: 0, reruns: {} });
  p.store.insertRun({ id: "review", role: "reviewer", requested_tier: "x", label: "", tags: {}, brief_path: "", checkout: p.root, cwd: p.root, timeout_s: 1, deadline_at: 1, created_at: 1, status: "done", concluded_at: 1, report: { result: "verdict: approve" } });
  p.store.insertAttempt({ run_id: "review", n: 1, tier: "x", runtime: "codex", model: "x", argv: [], env: {}, mux: "none", log_path: "", tree, ended_at: 1 });
  return { p, ctx, fake, head };
}

function wrappedGh(root: string, bin: string, mode: "move" | "reject"): string {
  const wrapper = join(root, `gh-${mode}`);
  writeFileSync(wrapper, `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const args = process.argv.slice(2);
const state = ${JSON.stringify(join(dirname(bin), "state.json"))};
if (${JSON.stringify(mode)} === 'move' && args.some(a => a.endsWith('/pulls/1')) && !args.includes('--method')) {
  const countFile = ${JSON.stringify(join(root, "get-count"))};
  const count = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8') : 0) + 1;
  fs.writeFileSync(countFile, String(count));
  if (count === 3) {
    const data = JSON.parse(fs.readFileSync(state, 'utf8'));
    data.pulls[0].sha = 'moved-head';
    fs.writeFileSync(state, JSON.stringify(data));
  }
}
if (${JSON.stringify(mode)} === 'reject' && args.some(a => a.endsWith('/merge'))) {
  process.stderr.write('gh: Pull Request is not mergeable (HTTP 405)\\nmore detail\\n');
  process.exit(1);
}
const result = cp.spawnSync(${JSON.stringify(bin)}, args, { input: fs.readFileSync(0), encoding: 'utf8' });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  return wrapper;
}

test("all gates pass and merge uses the gated head", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.mergeable, true);
  assert.equal(result.merged, true);
  assert.equal(result.merge_sha, `merge-${f.head}`);
  const merges = f.fake.calls().filter(c => c.argv.includes("PUT") && c.argv.some(a => a.endsWith("/merge")));
  assert.equal(merges.length, 1);
  assert.deepEqual(JSON.parse(merges[0]!.stdin), { merge_method: "merge", sha: f.head });
});

test("dry run reports gates without merging", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.equal(result.mergeable, true);
  assert.equal(result.merged, false);
  assert.ok(result.gates.every(g => g.ok), JSON.stringify(result.gates));
  assert.equal(f.fake.calls().filter(c => c.argv.includes("PUT")).length, 0);
});

test("a failing gate prevents merging", async t => {
  const f = fixture(t);
  f.fake.set({ pulls: [{ ...f.fake.state().pulls![0]!, draft: true }] });
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.mergeable, false);
  assert.equal(result.merged, false);
  assert.equal(result.gates.find(g => g.name === "pr-open")?.detail, "PR is a draft");
  assert.equal(f.fake.calls().filter(c => c.argv.includes("PUT")).length, 0);
});

test("unexpected feature resolution errors fail docs-approved after all gates run", async t => {
  const f = fixture(t);
  execFileSync("git", ["-C", f.p.root, "checkout", "-qb", "feat/bad"]);
  mkdirSync(join(f.p.root, ".maestro", "docs", "prd", "2026-01-01-bad.md"), { recursive: true });
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.merged, false);
  assert.equal(result.mergeable, false);
  assert.equal(result.gates.filter(g => g.name === "docs-approved").length, 1);
  assert.match(result.gates.find(g => g.name === "docs-approved")!.detail, /EISDIR/);
  assert.equal(result.gates.find(g => g.name === "docs-approved")!.ok, false);
  assert.equal(result.gates.find(g => g.name === "reviewer")?.ok, true);
  assert.equal(result.gates.length, 8);
  assert.equal(f.fake.calls().filter(c => c.argv.includes("PUT")).length, 0);
});

test("git diff errors fail pr-open after all gates run", async t => {
  const f = fixture(t);
  writePr(f.p.store, f.p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: "missing-base", rounds: 0, reruns: {} });
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.merged, false);
  assert.equal(result.mergeable, false);
  assert.equal(result.gates.filter(g => g.name === "pr-open").length, 1);
  assert.match(result.gates.find(g => g.name === "pr-open")!.detail, /^cannot diff missing-base\.\.\.HEAD: fatal:/);
  assert.equal(result.gates.find(g => g.name === "reviewer")?.ok, true);
  assert.equal(result.gates.length, 8);
  assert.equal(f.fake.calls().filter(c => c.argv.includes("PUT")).length, 0);
});

test("a head moved after evaluation fails pr-open without merging", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: wrappedGh(f.p.root, f.fake.bin, "move") });
  assert.equal(result.merged, false);
  assert.deepEqual(result.gates.find(g => g.name === "pr-open"), { name: "pr-open", ok: false, detail: "head moved" });
  assert.equal(f.fake.calls().filter(c => c.argv.includes("PUT")).length, 0);
});

test("a rejected merge returns a failing merge gate with GitHub's first line", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: wrappedGh(f.p.root, f.fake.bin, "reject") });
  assert.equal(result.merged, false);
  assert.equal(result.gates.at(-1)?.name, "merge");
  assert.match(result.gates.at(-1)!.detail, /HTTP 405/);
  assert.doesNotMatch(result.gates.at(-1)!.detail, /more detail/);
});

test("missing recorded PR is a usage error", async t => {
  const f = fixture(t);
  f.p.store.muxState.delete("pr", f.p.root);
  await assert.rejects(prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin }), e => e instanceof UsageError && e.message === "no PR for this worktree; run pr_create first");
});
