import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { closingRefs, prMerge } from "../../src/pr/merge.ts";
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

function wrappedGh(root: string, bin: string, mode: "move" | "reject" | "first-read" | "late-read" | "gate-read"): string {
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
if (['first-read', 'late-read', 'gate-read'].includes(${JSON.stringify(mode)}) && args.some(a => a.endsWith('/pulls/1')) && !args.includes('--method')) {
  const countFile = ${JSON.stringify(join(root, "get-count"))};
  const count = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8') : 0) + 1;
  fs.writeFileSync(countFile, String(count));
  if ((${JSON.stringify(mode)} === 'first-read' && count === 1) || (${JSON.stringify(mode)} === 'gate-read' && count === 2) || (${JSON.stringify(mode)} === 'late-read' && count === 3)) {
    process.stderr.write('gh: pull read unavailable\\nmore detail\\n');
    process.exit(1);
  }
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
  assert.equal(result.gates.length, 9);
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
  assert.equal(result.gates.length, 9);
  assert.equal(f.fake.calls().filter(c => c.argv.includes("PUT")).length, 0);
});

test("F5: diff failure preserves the evaluateGates pull-read error tag", async t => {
  const f = fixture(t);
  writePr(f.p.store, f.p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: "missing-base", rounds: 0, reruns: {} });
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: wrappedGh(f.p.root, f.fake.bin, "gate-read") });
  assert.equal(result.merged, false);
  assert.equal(result.gates.find(g => g.name === "pr-open")?.error?.op, "read");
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

test("F5: first pull read error tags the sole pr-open gate and returns early", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: wrappedGh(f.p.root, f.fake.bin, "first-read") });
  assert.equal(result.merged, false);
  assert.equal(result.gates.length, 1);
  assert.deepEqual(result.gates[0], { name: "pr-open", ok: false, detail: "gh: pull read unavailable", error: { op: "read", detail: "gh: pull read unavailable" } });
});

test("F5: pre-merge pull reread tags the existing merge gate as a read error", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: wrappedGh(f.p.root, f.fake.bin, "late-read") });
  assert.equal(result.merged, false);
  assert.equal(result.gates.at(-1)?.name, "merge");
  assert.deepEqual((result.gates.at(-1) as typeof result.gates[number] & { error?: unknown }).error, { op: "read", detail: "gh: pull read unavailable" });
});

test("F5: thrown merge operation tags the existing merge gate as uncertain", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: wrappedGh(f.p.root, f.fake.bin, "reject") });
  assert.equal(result.merged, false);
  assert.equal(result.gates.at(-1)?.name, "merge");
  assert.equal((result.gates.at(-1) as typeof result.gates[number] & { error?: { op: string } }).error?.op, "merge");
});

test("F5: ordinary head drift remains an untagged pr-open refusal", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: wrappedGh(f.p.root, f.fake.bin, "move") });
  assert.deepEqual(result.gates.find(g => g.name === "pr-open"), { name: "pr-open", ok: false, detail: "head moved" });
});

test("F5: unrelated feature-root failure still uses the untagged outer pr-open catch", async t => {
  const f = fixture(t);
  const binDir = join(f.p.root, "git-wrapper"); mkdirSync(binDir);
  const counter = join(binDir, "count");
  const systemGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(binDir, "git"), `#!/bin/sh
case "$*" in
  *"rev-parse --show-toplevel"*)
    n=0; test -f '${counter}' && n=$(cat '${counter}'); n=$((n + 1)); echo "$n" > '${counter}'
    if test "$n" -eq 2; then echo feature-root-unavailable >&2; exit 1; fi
    ;;
esac
exec '${systemGit}' "$@"
`, { mode: 0o755 });
  f.ctx.env.PATH = `${binDir}:${f.ctx.env.PATH}`;
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.merged, false);
  assert.equal(result.gates.length, 1);
  assert.equal(result.gates[0]?.name, "pr-open");
  assert.equal(result.gates[0]?.ok, false);
  assert.match(result.gates[0]?.detail ?? "", /rev-parse --show-toplevel/);
  assert.equal("error" in result.gates[0]!, false);
});

test("F5: ordinary solo merge result retains its JSON keys and gate sequence", async t => {
  const f = fixture(t);
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(result))), ["mergeable", "merged", "kind", "pr", "url", "head", "gates", "issues"]);
  assert.deepEqual(result.gates.map(g => g.name), ["pr-open", "mergeable", "checks", "review-threads", "blocking-issues", "docs-approved", "qa", "reviewer", "auto_merge"]);
  assert.equal(result.gates.some(g => "error" in g), false);
});

test("missing recorded PR is a usage error", async t => {
  const f = fixture(t);
  f.p.store.muxState.delete("pr", f.p.root);
  await assert.rejects(prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin }), e => e instanceof UsageError && e.message === "no PR for this worktree; run pr_create first");
});

function blockedFixture(t: { after(fn: () => void): void }, body: string) {
  const f = fixture(t);
  const issue = (number: number, extra: object = {}) => ({ id: 1000 + number, number, title: `issue ${number}`, body: "", state: "open" as const, labels: [], type: null, html_url: `https://github.com/o/r/issues/${number}`, ...extra });
  f.fake.set({ pulls: [{ ...f.fake.state().pulls![0]!, body }], issues: [issue(10, { blockedBy: [11] }), issue(11), issue(12)] });
  f.p.store.muxState.set("worktree", f.p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: "#10" }));
  return f;
}

test("#309: blocking-issues checks the issue the PR closes, not the worktree's saved issue", async t => {
  const f = blockedFixture(t, "Split task.\n\nCloses #12");
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.deepEqual(result.gates.find(g => g.name === "blocking-issues"), { name: "blocking-issues", ok: true, detail: "no open blockers" });
});

test("#309: any GitHub closing keyword names the issue to check", async t => {
  const f = blockedFixture(t, "fixes #10");
  f.p.store.muxState.set("worktree", f.p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: "#12" }));
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.equal(result.gates.find(g => g.name === "blocking-issues")?.detail, "#11 blocks #10 and is open");
});

test("#309: every issue the PR closes is checked", async t => {
  const f = blockedFixture(t, "Closes #12\nResolves #10");
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.equal(result.gates.find(g => g.name === "blocking-issues")?.detail, "#11 blocks #10 and is open");
});

test("#309: the saved worktree issue is the fallback when the PR closes nothing", async t => {
  const f = blockedFixture(t, "No closing line here, see #12.");
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.equal(result.gates.find(g => g.name === "blocking-issues")?.detail, "#11 blocks #10 and is open");
});

test("#309: closingRefs reads every GitHub closing keyword, any case, once per issue", () => {
  const body = ["close #1", "Closes #2", "closed #3", "FIX #4", "fixes #5", "Fixed: #6", "resolve #7", "Resolves #8", "resolved #9", "Closes #2"].join("\n");
  assert.deepEqual(closingRefs(body), ["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#8", "#9"]);
  assert.deepEqual(closingRefs("See #4. Closes nothing. Prefixes #5. o/r#6 closes"), []);
});

test("#309: a PR with no description (null body) falls back to the saved issue", async t => {
  const f = blockedFixture(t, "");
  f.fake.set({ pulls: [{ ...f.fake.state().pulls![0]!, body: null }] });
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.equal(result.gates.find(g => g.name === "pr-open")?.ok, true, JSON.stringify(result.gates));
  assert.equal(result.gates.find(g => g.name === "blocking-issues")?.detail, "#11 blocks #10 and is open");
});

test("#346: dry run reports the issues it judged, the PR's closing refs first", async t => {
  const f = blockedFixture(t, "Split task.\n\nCloses #12");
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.deepEqual(result.issues, ["#12"]);
});

test("#346: dry run falls back to the relinked worktree issue, never the branch name", async t => {
  const f = blockedFixture(t, "No closing line here, see #12.");
  f.p.store.muxState.set("worktree", f.p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: "#11" }));
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.deepEqual(result.issues, ["#11"]);
});

test("#346: dry run reports no issues when the PR closes nothing and none is linked", async t => {
  const f = blockedFixture(t, "No closing line.");
  f.p.store.muxState.delete("worktree", f.p.root);
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.deepEqual(result.issues, []);
});

test("S7: auto_merge disabled refuses pr_merge without user_requested, with human hand-off wording", async t => {
  const f = fixture(t);
  f.ctx.cfg.featureFlags = { auto_merge: false };
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.merged, false);
  const gate = result.gates.find(g => g.name === "auto_merge");
  assert.ok(gate, `expected an auto_merge gate, got ${JSON.stringify(result.gates)}`);
  assert.equal(gate?.ok, false);
  assert.equal(gate?.detail, "auto_merge is disabled; hand off to a human to merge (a human may run pr merge --user-requested)");
  assert.equal(f.fake.calls().filter(c => c.argv.includes("PUT")).length, 0);
});

test("S7: auto_merge disabled also refuses on a dry run", async t => {
  const f = fixture(t);
  f.ctx.cfg.featureFlags = { auto_merge: false };
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.equal(result.mergeable, false);
  assert.equal(result.gates.find(g => g.name === "auto_merge")?.ok, false);
});

test("S7: a dry run with auto_merge disabled alongside another failing gate reports both, plus a passing sibling, among all 9 gates", async t => {
  const f = fixture(t);
  f.ctx.cfg.featureFlags = { auto_merge: false };
  f.fake.set({ pulls: [{ ...f.fake.state().pulls![0]!, draft: true }] });
  const result = await prMerge(f.ctx, { cwd: f.p.root, dryRun: true, bin: f.fake.bin });
  assert.equal(result.gates.length, 9);
  assert.equal(result.gates.find(g => g.name === "auto_merge")?.ok, false);
  assert.equal(result.gates.find(g => g.name === "pr-open")?.ok, false);
  assert.equal(result.gates.find(g => g.name === "mergeable")?.ok, true, "a passing sibling gate still runs and reports ok alongside the two failures");
  assert.equal(result.merged, false);
});

test("S8: user_requested bypasses only the auto_merge gate and the merge proceeds when every other gate passes", async t => {
  const f = fixture(t);
  f.ctx.cfg.featureFlags = { auto_merge: false };
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin, userRequested: true });
  assert.equal(result.gates.find(g => g.name === "auto_merge")?.ok, true);
  assert.ok(result.gates.every(g => g.ok), JSON.stringify(result.gates));
  assert.equal(result.merged, true);
});

test("S8: user_requested does not bypass an unrelated failing gate", async t => {
  const f = fixture(t);
  f.ctx.cfg.featureFlags = { auto_merge: false };
  f.fake.set({ pulls: [{ ...f.fake.state().pulls![0]!, draft: true }] });
  const result = await prMerge(f.ctx, { cwd: f.p.root, bin: f.fake.bin, userRequested: true });
  assert.equal(result.gates.find(g => g.name === "auto_merge")?.ok, true);
  assert.equal(result.gates.find(g => g.name === "pr-open")?.ok, false);
  assert.equal(result.merged, false);
});
