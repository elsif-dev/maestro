import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { approvalMessage } from "../../src/feature/stages.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import type { GateDeps, GateName } from "../../src/pr/gates.ts";
import { classify, evaluateGates } from "../../src/pr/gates.ts";
import { prClient } from "../../src/pr/github-pr.ts";
import type { Attempt, Run } from "../../src/store/store.ts";
import type { IssueTracker, Relations } from "../../src/tracker/tracker.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { commitInit, makeProject } from "../helpers/project.ts";

const folder = ".maestro/docs/features/foo/F1-list";
const ref: FeatureRef = { kind: "feature", prd: "foo", prdPath: "", id: "F1", title: "List", slug: "list", key: "foo/F1-list", folder, branch: "feat/foo-f1-list", issue: "#38" };
const env = { PATH: process.env.PATH ?? "" };
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();
function write(root: string, path: string, body: string) { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), body); }
function commit(root: string, message: string) { git(root, "add", "-A"); git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message); }
function docs(root: string, qa = "Pass", user = "Works") {
  const files = [
    ["architecture", `# Architecture\n**Status:** Approved\n**Feature:** F1 List (#38)\n**PRD:** foo.md@abc\n**User-visible:** yes\n`],
    ["ux", "# UX\n**Status:** Approved\n**Feature:** F1 List (#38)\n**PRD:** foo.md@abc\n"],
    ["qa-plan", "# QA Plan\n**Status:** Approved\n**Feature:** F1 List (#38)\n**PRD:** foo.md@abc\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | List | F1 | automated | y | test/x.ts |\n| S2 | Save | F1 | automated | n | test/y.ts |\n| S3 | Review | F1 | manual | y | |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| shared | http://localhost:4000 | Open | none | none |\n"],
    ["plan", "# Plan\n**Status:** Approved\n**Feature:** F1 List (#38)\n**PRD:** foo.md@abc\n"],
  ] as const;
  for (const [name, body] of files) { write(root, `${folder}/${name}.md`, body); commit(root, approvalMessage(name, ref.key)); }
  write(root, `${folder}/signoff.md`, `# Sign-off\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | List | automated | y | Pass | Works | |\n| S2 | Save | automated | n | ${qa} | | |\n| S3 | Review | manual | y | Unverified | ${user} | |\n`);
  commit(root, "signoff");
}
function reviewer(d: GateDeps, result = "verdict: approve", tree?: string, ended = 100) {
  const id = `review-${ended}`;
  d.store.insertRun({ id, role: "reviewer", requested_tier: "x", label: "", tags: {}, brief_path: "", checkout: d.feature?.root ?? "", cwd: d.feature?.root ?? "", timeout_s: 1, deadline_at: 1, created_at: 1, status: "done", concluded_at: ended, report: { result } } satisfies Run);
  d.store.insertAttempt({ run_id: id, n: 1, tier: "x", runtime: "codex", model: "x", argv: [], env: {}, mux: "none", log_path: "", ended_at: ended, ...(tree === undefined ? {} : { tree }) } satisfies Attempt);
}
function fixture(t: { after(fn: () => void): void }, feature = true) {
  const p = makeProject();
  t.after(() => p.store.close());
  if (feature) docs(p.root);
  else write(p.root, "README.md", "test\n");
  const head = feature ? git(p.root, "rev-parse", "HEAD") : commitInit(p.root);
  const fake = fakeGh(p.root, { pulls: [{ number: 1, head: "feat", base: "main", title: "test", body: "Closes #38", state: "open", merged: false, sha: head }] });
  const ctx = p.ctx();
  const d: GateDeps = { client: prClient({ repo: "o/r", env: ctx.env, bin: fake.bin }), store: p.store, env: ctx.env, cfg: ctx.cfg, tracker: null, feature: feature ? { root: p.root, ref, base: head } : null, issueRefs: ["#38"], changedPaths: [] };
  return { p, d, fake, head, tree: git(p.root, "rev-parse", `${head}^{tree}`), run: () => evaluateGates(d, { worktree: p.root, pr: 1, localHead: head }) };
}
const gate = (gates: Awaited<ReturnType<typeof evaluateGates>>["gates"], name: GateName) => gates.find(g => g.name === name)!;

test("classification uses docs, scenario flags, mixed paths, and configured docless paths", t => {
  const f = fixture(t);
  assert.equal(classify(f.d), "user-facing");
  write(f.p.root, `${folder}/architecture.md`, "# Architecture\n**User-visible:** no\n");
  assert.equal(classify(f.d), "user-facing");
  f.d.changedPaths = ["src/x.ts"];
  assert.equal(classify(f.d), "mixed");
  f.d.feature = null;
  assert.equal(classify(f.d), "backend");
  f.d.cfg.pr.user_facing_paths = ["plugin/skills/**"];
  f.d.changedPaths = ["plugin/skills/a.md"];
  assert.equal(classify(f.d), "user-facing");
});

test("green feature has ordered passing gates", async t => {
  const f = fixture(t); reviewer(f.d, "**Verdict: approve**", f.tree);
  const result = await f.run();
  assert.deepEqual(result.gates.map(g => g.name), ["pr-open", "mergeable", "checks", "review-threads", "blocking-issues", "docs-approved", "qa", "reviewer", "auto_merge", "signoff"]);
  assert.ok(result.gates.every(g => g.ok), JSON.stringify(result.gates));
  assert.equal(result.head, f.head); assert.equal(result.tree, f.tree);
  assert.ok(result.gates.every(g => !("error" in g)), "ordinary gates carry no error provenance");
});

test("F5 read provenance: a failed pull read tags the existing pr-open gate only", async t => {
  const f = fixture(t, false);
  f.d.client = { ...f.d.client, get: async () => { throw new Error("pull read unavailable\nsecond line"); } };
  const result = await f.run();
  const open = result.gates.filter(g => g.name === "pr-open");
  assert.equal(open.length, 1);
  assert.equal(open[0]?.ok, false);
  assert.deepEqual((open[0] as typeof open[number] & { error?: unknown }).error, { op: "read", detail: "pull read unavailable" });
});

test("PR, mergeability, checks and review thread failures keep exact details", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  const pull = f.fake.state().pulls![0]!;
  f.fake.set({ pulls: [{ ...pull, draft: true, mergeable_state: "dirty", threads: [{ resolved: false }] }] });
  const r = await f.run();
  assert.deepEqual(gate(r.gates, "pr-open"), { name: "pr-open", ok: false, detail: "PR is a draft" });
  assert.equal(gate(r.gates, "mergeable").ok, false);
  assert.deepEqual(gate(r.gates, "review-threads"), { name: "review-threads", ok: false, detail: "1 unresolved review thread" });
  f.fake.set({ pulls: [{ ...pull, sha: "abcdef012345" }] });
  assert.equal(gate((await f.run()).gates, "pr-open").detail, `local HEAD ${f.head.slice(0, 7)} is not PR head abcdef0`);
  f.d.client = { ...f.d.client, checks: async () => { throw new Error("HTTP 403 rate limit\nmore"); } };
  const error = await f.run();
  assert.deepEqual(gate(error.gates, "checks"), { name: "checks", ok: false, detail: "HTTP 403 rate limit" });
  assert.ok(error.gates.some(g => g.name === "signoff"));
});

test("issue blocker, docs stage, QA and user verdict report failures", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  f.d.tracker = { relations: async (): Promise<Relations> => ({ parent: null, children: [], blocking: [], blockedBy: [{ ref: "#41", title: "blocker", state: "open", kind: "bug" }] }) } as IssueTracker;
  assert.equal(gate((await f.run()).gates, "blocking-issues").detail, "#41 blocks #38 and is open");
  write(f.p.root, `${folder}/plan.md`, "# Plan\n**Status:** Draft\n");
  assert.match(gate((await f.run()).gates, "docs-approved").detail, /plan\.md is not Approved/);
  git(f.p.root, "restore", `${folder}/plan.md`);
  rmSync(join(f.p.root, folder, "signoff.md"));
  assert.equal(gate((await f.run()).gates, "docs-approved").detail, "signoff.md is missing.");
  write(f.p.root, `${folder}/signoff.md`, "# Sign-off\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | List | automated | y | Pass | Works | |\n| S2 | Save | automated | n | Unverified | | |\n| S3 | Review | manual | y | Unverified | Broken | |\n");
  const r = await f.run();
  assert.equal(gate(r.gates, "qa").detail, "S2 QA is Unverified");
  assert.equal(gate(r.gates, "signoff").detail, "S3 user verdict is Broken");
});

test("reviewer requires matching recorded tree and final unqualified approval", async t => {
  const f = fixture(t);
  assert.equal(gate((await f.run()).gates, "reviewer").detail, "no reviewer run in this worktree");
  reviewer(f.d, "verdict: approve");
  assert.equal(gate((await f.run()).gates, "reviewer").detail, "no reviewed tree recorded");
  reviewer(f.d, "verdict: approve", "a".repeat(40), 101);
  assert.equal(gate((await f.run()).gates, "reviewer").detail, `reviewer approved tree aaaaaaa, head tree is ${f.tree.slice(0, 7)}`);
  reviewer(f.d, "verdict: approve\nverdict: changes", f.tree, 102);
  assert.equal(gate((await f.run()).gates, "reviewer").ok, false);
  reviewer(f.d, "verdict: approve after fixes", f.tree, 103);
  assert.equal(gate((await f.run()).gates, "reviewer").ok, false);
  reviewer(f.d, "verdict: changes\nverdict: approve", f.tree, 104);
  assert.equal(gate((await f.run()).gates, "reviewer").ok, true);
});

test("reviewer accepts sentence punctuation but rejects qualified verdicts", async t => {
  const f = fixture(t);
  const cases = [
    ["**Verdict: approve.**", true],
    ["Verdict: approve.", true],
    ["verdict: approve!", true],
    ["_verdict: approve_", true],
    ["**Verdict: approve after fixes**", false],
    ["verdict: approve, pending X", false],
    ["verdict: changes.", false],
  ] as const;
  for (const [index, [result, expected]] of cases.entries()) {
    reviewer(f.d, result, f.tree, 200 + index);
    assert.equal(gate((await f.run()).gates, "reviewer").ok, expected, result);
  }
});

test("docless configured user-facing PR fails signoff", async t => {
  const f = fixture(t, false); reviewer(f.d, "verdict: approve", f.tree);
  f.d.cfg.pr.user_facing_paths = ["plugin/skills/**"]; f.d.changedPaths = ["plugin/skills/a.md"];
  const r = await f.run();
  assert.equal(r.kind, "user-facing");
  assert.deepEqual(gate(r.gates, "signoff"), { name: "signoff", ok: false, detail: "no sign-off doc: .maestro/signoff/master.md" });
  assert.deepEqual(gate(r.gates, "docs-approved"), { name: "docs-approved", ok: true, detail: "n/a: no feature docs" });
});

test("detached HEAD still evaluates gates and explains missing branch sign-off", async t => {
  const f = fixture(t, false);
  f.d.cfg.pr.user_facing_paths = ["plugin/skills/**"];
  f.d.changedPaths = ["plugin/skills/a.md"];
  git(f.p.root, "checkout", "--detach", "-q", "HEAD");
  const result = await f.run();
  assert.equal(result.kind, "user-facing");
  assert.equal(gate(result.gates, "pr-open").ok, true);
  assert.equal(gate(result.gates, "reviewer").detail, "no reviewer run in this worktree");
  assert.deepEqual(gate(result.gates, "signoff"), { name: "signoff", ok: false, detail: "detached HEAD: no branch sign-off doc" });
});

test("signoff gate checks readiness before user verdicts and uses branch docs", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  const path = join(f.p.root, folder, "signoff.md");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, original.replace("**Readiness:** Verified", "**Readiness:** Unverified").replace("| Works |", "| Broken |"));
  assert.equal(gate((await f.run()).gates, "signoff").detail, "readiness is Unverified");
  f.d.feature = null;
  f.d.cfg.pr.user_facing_paths = ["plugin/skills/**"];
  f.d.changedPaths = ["plugin/skills/a.md"];
  write(f.p.root, ".maestro/signoff/master.md", "# Sign-off: master\n**Feature:** master\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Branch flow | manual | y | Pass | Works | |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| shared | http://localhost:4000 | Open | none | none |\n");
  assert.equal(gate((await f.run()).gates, "signoff").ok, true);
});


test("an invalid branch sign-off row fails the signoff gate with its reason (#200)", async t => {
  const f = fixture(t, false); reviewer(f.d, "verdict: approve", f.tree);
  write(f.p.root, ".maestro/signoff/master.md", "# Sign-off: master\n**Feature:** master\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Branch flow | manual | y | Pass | Unverified | |\n");
  const r = await f.run();
  assert.equal(r.kind, "user-facing");
  assert.match(gate(r.gates, "signoff").detail, /S1: User must be blank, Works or Broken/);
  assert.equal(gate(r.gates, "signoff").ok, false);
});

test("checks distinguish pending and failing names; tracker errors fail only their gate", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  f.d.client = { ...f.d.client, checks: async () => [{ name: "build", state: "pending", conclusion: "", url: "" }] };
  assert.equal(gate((await f.run()).gates, "checks").detail, "checks pending: build");
  f.d.client = { ...f.d.client, checks: async () => [{ name: "unit", state: "fail", conclusion: "failure", url: "" }] };
  assert.equal(gate((await f.run()).gates, "checks").detail, "checks failed: unit");
  f.d.tracker = { relations: async () => { throw new Error("tracker unavailable\nretry later"); } } as unknown as IssueTracker;
  const r = await f.run();
  assert.deepEqual(gate(r.gates, "blocking-issues"), { name: "blocking-issues", ok: false, detail: "tracker unavailable" });
  assert.equal(gate(r.gates, "reviewer").ok, true);
});

test("#412: a batch member's approval carries to its restacked head when its own diff is unchanged", async t => {
  const f = fixture(t, false);
  const root = f.p.root;
  // Build the stack commits in a second worktree: the fake gh keeps its state in the repo root.
  const scratch = join(root, "..", `${basename(root)}-stack`);
  git(root, "worktree", "add", "-q", "--detach", scratch);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const base1 = git(root, "rev-parse", "HEAD");
  git(scratch, "checkout", "-qb", "member");
  write(scratch, "member.txt", "member change\n"); commit(scratch, "member");
  const source = git(scratch, "rev-parse", "HEAD");
  // The first stacked head: the member merged onto main at base1, as the queue reviewer saw it.
  git(scratch, "checkout", "-q", "--detach", base1);
  git(scratch, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "stack 1", source);
  const reviewedHead = git(scratch, "rev-parse", "HEAD");
  const reviewedTree = git(scratch, "rev-parse", "HEAD^{tree}");
  // Main moves on; the restack merges the same member onto the new main.
  git(scratch, "checkout", "-q", "--detach", base1);
  write(scratch, "main.txt", "main moved\n"); commit(scratch, "main moves");
  const base2 = git(scratch, "rev-parse", "HEAD");
  git(scratch, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "stack 2", source);
  const stacked = git(scratch, "rev-parse", "HEAD");
  const stackedTree = git(scratch, "rev-parse", "HEAD^{tree}");
  assert.notEqual(stackedTree, reviewedTree);
  const pull = f.fake.state().pulls![0]!;
  f.fake.set({ pulls: [{ ...pull, sha: stacked }] });

  const store = f.p.store;
  store.insertRun({ id: "queue-review", role: "reviewer", requested_tier: "x", label: "", tags: {}, brief_path: "", checkout: root, cwd: root, timeout_s: 1, deadline_at: 1, created_at: 1, status: "done", concluded_at: 100, report: { result: "verdict: approve" } } satisfies Run);
  store.insertAttempt({ run_id: "queue-review", n: 1, tier: "x", runtime: "codex", model: "x", argv: [], env: {}, mux: "none", log_path: "", ended_at: 100, tree: reviewedTree, head: reviewedHead } satisfies Attempt);
  const run = () => evaluateGates(f.d, { worktree: root, pr: 1, localHead: stacked });

  // Without a batch row vouching for the restack, the exact-tree rule still applies.
  assert.equal(gate((await run()).gates, "reviewer").detail, `reviewer approved tree ${reviewedTree.slice(0, 7)}, head tree is ${stackedTree.slice(0, 7)}`);

  const entry = store.mergeQueue.insert({ pr: 1, branch: "member", worktree: root, report_to: "o", enqueued_at: 1, state: "merging", updated_at: 1 });
  const batch = store.mergeQueue.batches.open({ base_tree: git(root, "rev-parse", `${base2}^{tree}`), entry_ids: [entry.id], at: 2 });
  assert.equal(store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: entry.id, expected_tree: stackedTree }], 3), true);
  assert.equal(store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, "queue-review", 4), true);
  assert.equal(store.mergeQueue.batches.recordHead(batch.id, entry.id, stacked, 5), true);
  const carried = gate((await run()).gates, "reviewer");
  assert.equal(carried.ok, true, carried.detail);
  assert.match(carried.detail, /restack/);

  // A restacked head whose member diff changed is not covered by the old approval.
  git(scratch, "checkout", "-q", "--detach", base2);
  write(scratch, "member.txt", "a different member change\n"); commit(scratch, "other");
  const other = git(scratch, "rev-parse", "HEAD");
  git(scratch, "checkout", "-q", "--detach", base2);
  git(scratch, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "stack 3", other);
  const changed = git(scratch, "rev-parse", "HEAD");
  const changedTree = git(scratch, "rev-parse", "HEAD^{tree}");
  f.fake.set({ pulls: [{ ...pull, sha: changed }] });
  assert.equal(store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: entry.id, expected_tree: changedTree }], 6), true);
  assert.equal(store.mergeQueue.batches.clearHeads(batch.id, [entry.id], 7), true);
  assert.equal(store.mergeQueue.batches.recordHead(batch.id, entry.id, changed, 8), true);
  const refused = gate((await evaluateGates(f.d, { worktree: root, pr: 1, localHead: changed })).gates, "reviewer");
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /reviewer approved tree/);
});

test("S7: auto_merge gate fails when disabled and not user-requested", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  f.d.cfg.featureFlags = { auto_merge: false };
  const r = await f.run();
  assert.deepEqual(gate(r.gates, "auto_merge"), { name: "auto_merge", ok: false, detail: "auto_merge is disabled; hand off to a human to merge (a human may run pr merge --user-requested)" });
});

test("S8: auto_merge gate passes when userRequested overrides the disabled flag, other gates still run", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  f.d.cfg.featureFlags = { auto_merge: false };
  f.d.userRequested = true;
  const r = await f.run();
  assert.equal(gate(r.gates, "auto_merge").ok, true);
  assert.ok(r.gates.every(g => g.ok), JSON.stringify(r.gates));
});

test("S8: a lone unrelated gate failure still refuses even with userRequested true", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  f.d.cfg.featureFlags = { auto_merge: false };
  f.d.userRequested = true;
  const pull = f.fake.state().pulls![0]!;
  f.fake.set({ pulls: [{ ...pull, draft: true }] });
  const r = await f.run();
  assert.equal(gate(r.gates, "auto_merge").ok, true);
  assert.equal(gate(r.gates, "pr-open").ok, false);
});

test("a qa-plan scenario row cut off from its table fails the signoff gate with its line, not the whole evaluation (#428)", async t => {
  const f = fixture(t); reviewer(f.d, "verdict: approve", f.tree);
  write(f.p.root, `${folder}/architecture.md`, "# Architecture\n**User-visible:** no\n");
  const qaPath = join(f.p.root, folder, "qa-plan.md");
  writeFileSync(qaPath, readFileSync(qaPath, "utf8").replace("| S3 | Review |", "\n| S4 | Later | F1 | manual | y | |\n| S3 | Review |"));
  assert.equal(classify(f.d), "user-facing");
  const r = await f.run();
  assert.equal(gate(r.gates, "signoff").ok, false);
  assert.match(gate(r.gates, "signoff").detail, /qa-plan\.md line 12: S4 is outside the Scenarios table/);
});
