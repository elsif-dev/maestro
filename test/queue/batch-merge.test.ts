import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { BatchMergeDeps, BatchMergeResult, CreateHeadManifest, CreateMergeBoundary, MergeBoundary } from "../../src/queue/boundaries.ts";
import { queueStatus, queueWait } from "../../src/queue/ops.ts";
import { createStackGitBoundary } from "../../src/queue/stack-git.ts";
import { createFakeDrain, type MergedDiffPort } from "../helpers/fake-drain.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import type { QueueEntry } from "../../src/store/store.ts";

/**
 * A deterministic diff port for the tests in this file that do not pin the own-diff
 * approve-retention rule (that is S13, which builds its own fixture over real git trees). It
 * never throws `unscripted`, so a gate refusal's own-diff bookkeeping inside
 * `removeMemberAndRetest` can always compute a before id.
 */
function autoDiffPort(): MergedDiffPort {
  return { patchId: (parentTree, resultTree) => `patch:${parentTree}>${resultTree}` };
}

type Fixture = ReturnType<typeof fixture>;
function fixture(t: { after(fn: () => void): void }, count = 4, qaClass: "green" | "real_red" | "inconclusive" = "green") {
  const f = createFakeDrain();
  t.after(() => f.close());
  const entries = Array.from({ length: count }, (_, i) => f.store.mergeQueue.insert({
    pr: 201 + i, branch: `branch-${i}`, worktree: `/owner/${i}`, report_to: "controller",
    enqueued_at: i + 1, state: "integrating", updated_at: 1,
  }));
  const batch = f.store.mergeQueue.batches.open({ base_tree: "main-tree", entry_ids: entries.map(e => e.id), at: 2 });
  const stackPath = `/checkout/.maestro/worktrees/merge-queue-stack-${batch.id}`;
  assert.equal(f.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: "main-tree", updated_at: 2 }), true);
  const trees = entries.map((entry, i) => ({ entry_id: entry.id, expected_tree: `prefix-${i + 1}` }));
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 3), true);
  assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-1", 4), true);
  for (const entry of entries) {
    assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, `review-${entry.id}`, 4), true);
    f.scriptHeadPush(entry.id, `head-${entry.id}`, trees.find(x => x.entry_id === entry.id)!.expected_tree, entries.indexOf(entry) + 1);
  }
  assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: qaClass, tested_tree: trees.at(-1)!.expected_tree, qa_run_id: "qa-1", updated_at: 5 }), true);
  const approval = new Set(entries.map(e => e.id));
  const deps: MergeBoundary & BatchMergeDeps = {
    store: f.store, clock: { now: () => 10 }, approvalOf: e => approval.has(e.id),
    stack: f, diff: autoDiffPort(), checkoutRoot: "/checkout", lockIdentity: { run_id: "queue", generation: 1 },
    headManifest: { async pushAndRecord() { throw new Error("unused in mergeBatch fixture"); }, validateHead(currentBatch, member) {
      const tree = currentBatch.members.find(m => m.entry_id === member.id)?.expected_tree;
      const head = f.headOf(member.id);
      if (!head || head.tree !== tree || f.ownerHeadOf(member.id) !== head.sha || f.remoteHeadOf(member.id) !== head.sha) throw new Error("head drift");
    }, headOf: f.headOf },
    restackSurvivors(batchId, newBaseTree) {
      const current = f.store.mergeQueue.batches.readOpen({ id: batchId })!;
      const survivors = current.members.map(m => f.store.mergeQueue.get(m.entry_id)!).filter(e => !["merged", "failed", "bounced", "dequeued"].includes(e.state));
      f.removeStack(batchId, stackPath);
      f.prepareStack(batchId, stackPath, newBaseTree);
      const replacement = survivors.map(e => ({ entry_id: e.id, expected_tree: f.apply(e, stackPath).tree! }));
      const api = f.store.mergeQueue.batches as typeof f.store.mergeQueue.batches & {
        replaceBaseAndExpectedTrees(id: number, oldBase: string, newBase: string, trees: readonly { entry_id: number; expected_tree: string }[], at: number): boolean;
      };
      assert.equal(api.replaceBaseAndExpectedTrees(batchId, current.base_tree, newBaseTree, replacement, 10), true);
      return { expectedTrees: replacement };
    },
    mainTree: () => f.mainTree(),
    prMerge: async member => f.prMerge(member.pr),
  };
  return { f, entries, batch, trees, approval, deps };
}

async function run(x: Fixture): Promise<BatchMergeResult> {
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  return mergeBatch(x.batch, x.deps);
}

function scriptSuccess(x: Fixture) {
  for (const [i, entry] of x.entries.entries()) x.f.scriptPrMerge({
    result: { pr: entry.pr, kind: "backend", url: "", head: `head-${entry.id}`, mergeable: true, merged: true, gates: [], merge_sha: `merge-${entry.id}` },
    tree: x.trees[i]!.expected_tree,
  });
}

function scriptDerivedApplies(x: Fixture) {
  for (let i = 0; i < x.entries.length; i++) {
    x.f.scriptStack({ apply: { class: "clean", paths: [], tree: x.trees[i]!.expected_tree } });
  }
}

async function assertRestackActivity(t: { after(fn: () => void): void }, x: Fixture, survivors: typeof x.entries, reason: string) {
  const project = makeProject();
  t.after(() => project.store.close());
  const ctx = project.ctx({ store: x.f.store });
  for (const entry of survivors) {
    const status = await queueStatus(ctx);
    assert.equal(status.entries.find(row => row.id === entry.id)?.batch_activity, reason);
    const wait = await queueWait(ctx, { pr: entry.pr, for: 0 });
    assert.equal("batch_activity" in wait ? wait.batch_activity : undefined, reason);
  }
  const batch = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  const trees = batch.members.filter(member => survivors.some(entry => entry.id === member.entry_id))
    .map(member => ({ entry_id: member.entry_id, expected_tree: member.expected_tree! }));
  assert.equal(x.f.store.mergeQueue.batches.attachQaRun(batch.id, trees, "qa-2", 11), true);
  assert.equal(x.f.store.mergeQueue.batches.recordQa(batch.id, {
    qa_class: "green", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: "qa-2", updated_at: 12,
  }), true);
  const status = await queueStatus(ctx);
  for (const entry of survivors) assert.equal(status.entries.find(row => row.id === entry.id)?.batch_activity, undefined);
}

test("S1/S2: four approved members merge in FIFO order with distinct SHAs and verified prefix trees", async t => {
  const x = fixture(t); scriptSuccess(x);
  assert.deepEqual(await run(x), { kind: "closed" });
  assert.deepEqual(x.f.merges.map(m => m.pr), x.entries.map(e => e.pr));
  assert.deepEqual(x.entries.map(e => x.f.store.mergeQueue.get(e.id)?.merge_sha), x.entries.map(e => `merge-${e.id}`));
  assert.equal(new Set(x.entries.map(e => x.f.store.mergeQueue.get(e.id)?.merge_sha)).size, 4);
  assert.equal(x.f.mainTree(), x.trees.at(-1)!.expected_tree);
});

test("S1/S12: unapproved, changed-head, and stale-QA members prevent the first merge", async t => {
  for (const defect of ["approval", "head", "qa"] as const) {
    const x = fixture(t, 1);
    if (defect === "approval") x.approval.delete(x.entries[0]!.id);
    if (defect === "head") x.f.scriptHeadPush(x.entries[0]!.id, "changed", "wrong-tree", 1);
    if (defect === "qa") x.f.store.mergeQueue.batches.setExpectedTrees(x.batch.id, x.trees, 6);
    assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" }, defect);
    assert.deepEqual(x.f.merges, [], defect);
  }
});

test("S2: MergeBoundary fetches origin main after the local main tree becomes stale", async () => {
  const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  const repo = tempDir("f5-main-local-");
  const origin = tempDir("f5-main-origin-");
  git(origin, "init", "-q", "--bare");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "base.txt"), "base\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main:refs/heads/main");
  git(repo, "fetch", "-q", "origin", "main");
  const staleLocalTree = git(repo, "rev-parse", "main^{tree}");
  const writer = join(tempDir("f5-main-writer-"), "writer");
  execFileSync("git", ["clone", "-q", "-b", "main", origin, writer]);
  git(writer, "config", "user.email", "test@example.invalid");
  git(writer, "config", "user.name", "Test");
  writeFileSync(join(writer, "remote.txt"), "new on remote\n"); git(writer, "add", "."); git(writer, "commit", "-qm", "remote advance");
  git(writer, "push", "-q", "origin", "main:refs/heads/main");
  const advancedRemoteTree = git(writer, "rev-parse", "HEAD^{tree}");
  assert.notEqual(advancedRemoteTree, staleLocalTree);
  assert.equal(git(repo, "rev-parse", "main^{tree}"), staleLocalTree);
  assert.equal(git(repo, "rev-parse", "origin/main^{tree}"), staleLocalTree, "tracking ref is stale before the boundary fetch");
  const { createMergeBoundary } = await import("../../src/queue/merge-boundary.ts");
  const factory: CreateMergeBoundary = createMergeBoundary;
  const gitBin = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const boundary = factory({ repo, mainRef: "main", env: { PATH: dirname(gitBin) }, prMerge: async () => { throw new Error("unused in tree test"); } });
  assert.equal(boundary.mainTree(), staleLocalTree, "mainTree reads the local tracking ref and does not fetch");
  assert.equal(git(repo, "rev-parse", "origin/main^{tree}"), staleLocalTree, "tracking ref stays stale until refreshMain");
  assert.equal(typeof boundary.refreshMain, "function");
  await boundary.refreshMain!();
  assert.equal(boundary.mainTree(), advancedRemoteTree);
  assert.equal(git(repo, "rev-parse", "origin/main^{tree}"), advancedRemoteTree);
  assert.equal(git(repo, "rev-parse", "main^{tree}"), staleLocalTree);
});

test("refreshMain runs before each main read and a rejection is the same precondition as a mainTree throw", async t => {
  const seen = fixture(t, 1);
  scriptSuccess(seen);
  const events: string[] = [];
  const readMainTree = seen.deps.mainTree;
  seen.deps.refreshMain = async () => { events.push("fetch"); };
  seen.deps.mainTree = () => { events.push("read"); return readMainTree(); };
  assert.deepEqual(await run(seen), { kind: "closed" });
  assert.ok(events.length > 0 && events.length % 2 === 0, events.join(","));
  for (let i = 0; i < events.length; i += 2) assert.deepEqual(events.slice(i, i + 2), ["fetch", "read"]);

  const rejected = fixture(t, 1);
  scriptSuccess(rejected);
  rejected.deps.refreshMain = async () => { throw new Error("origin unavailable"); };
  assert.deepEqual(await run(rejected), { kind: "handoff", reason: "precondition" });
  assert.deepEqual(rejected.f.merges, []);

  const thrown = fixture(t, 1);
  scriptSuccess(thrown);
  thrown.deps.mainTree = () => { throw new Error("main tree unavailable"); };
  assert.deepEqual(await run(thrown), { kind: "handoff", reason: "precondition" });
  assert.deepEqual(thrown.f.merges, []);
});

test("S3: external main move hands off to survivor-only restack without bouncing", async t => {
  const x = fixture(t, 2);
  x.f.moveMain("external-tree");
  assert.deepEqual(await run(x), { kind: "handoff", reason: "external_move" });
  assert.deepEqual(x.f.merges, []);
  assert.deepEqual(x.entries.map(e => x.f.store.mergeQueue.get(e.id)?.state), ["integrating", "integrating"]);
  const saved = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  assert.equal(saved.base_tree, "external-tree");
  assert.equal(saved.qa_run_id, undefined);
  assert.ok(x.f.stackCalls.some(c => c.op === "apply"));
  await assertRestackActivity(t, x, x.entries, "restacked on external main tree; new QA required");
});

test("S3: an external move leaves an already-merged prefix row and SHA untouched", async t => {
  const x = fixture(t, 3);
  const first = x.entries[0]!;
  assert.equal(x.f.store.mergeQueue.cas(first.id, { state: "integrating" }, { state: "merged", merge_sha: "landed-first", updated_at: 6 }), true);
  const original = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!.members[0]!;
  x.f.moveMain("external-tree");
  assert.deepEqual(await run(x), { kind: "handoff", reason: "external_move" });
  assert.equal(x.f.store.mergeQueue.get(first.id)?.merge_sha, "landed-first");
  const saved = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  assert.deepEqual(saved.members[0], original);
  assert.deepEqual(x.f.stackCalls.filter(c => c.op === "apply").map(c => c.entryId), x.entries.slice(1).map(e => e.id));
  assert.equal(saved.qa_run_id, undefined);
});

test("S3: a failed survivor reason write fails closed without partial reasons", async t => {
  const x = fixture(t, 2);
  x.f.moveMain("external-tree");
  const cas = x.f.store.mergeQueue.cas;
  x.f.store.mergeQueue.cas = (id, where, set) => id === x.entries[1]!.id && set.reason?.includes("restacked")
    ? false : cas(id, where, set);
  await assert.rejects(run(x), /could not record restack reason/);
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, undefined);
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.reason, undefined);
});

test("S4: certain gate refusal bounces only that member and restacks survivors", async t => {
  const x = fixture(t, 2);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false, gates: [{ name: "pr-open", ok: false, detail: "head moved" }] } });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "gate_refused" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "bounced");
  assert.match(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason ?? "", /head moved/);
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "integrating");
  assert.ok(x.f.stackCalls.some(c => c.op === "apply"));
  await assertRestackActivity(t, x, x.entries.slice(1), `restacked after PR #${x.entries[0]!.pr} removal; new QA required`);
});

test("F5 S4 carryover: a gate refusal bounces only its member and uses removal", async t => {
  const x = fixture(t, 2);
  const entry = x.entries[0]!;
  x.f.scriptPrMerge({ result: { pr: entry.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [{ name: "checks", ok: false, detail: "required check failed" }] } });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "gate_refused" });
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.state, "bounced");
  assert.match(x.f.store.mergeQueue.get(entry.id)?.reason ?? "", /required check failed/);
  const batch = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  assert.equal(batch.qa_run_id, undefined);
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "integrating");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.reason, `restacked after PR #${entry.pr} removal; new QA required`);
});

test("S13: an external move keeps review_run_id when the own diff is unchanged", async t => {
  const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  const repo = tempDir("f7-s13-repo-");
  const origin = tempDir("f7-s13-origin-");
  git(origin, "init", "-q", "--bare");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, ".gitignore"), ".maestro/\n");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const oldBaseTree = git(repo, "rev-parse", "HEAD^{tree}");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main:refs/heads/main");

  const ownerA = join(repo, ".maestro", "worktrees", "owner-a");
  mkdirSync(dirname(ownerA), { recursive: true });
  git(repo, "worktree", "add", "-qb", "f7-s13-owner-a", ownerA);
  writeFileSync(join(ownerA, "a.txt"), "own line a\n");
  git(ownerA, "add", "."); git(ownerA, "commit", "-qm", "feature a");
  const sourceA = git(ownerA, "rev-parse", "HEAD");
  const firstExpectedTree = git(ownerA, "rev-parse", "HEAD^{tree}");

  const ownerB = join(repo, ".maestro", "worktrees", "owner-b");
  mkdirSync(dirname(ownerB), { recursive: true });
  git(repo, "worktree", "add", "-qb", "f7-s13-owner-b", ownerB);
  git(ownerB, "merge", "-q", "f7-s13-owner-a");
  writeFileSync(join(ownerB, "b.txt"), "own line b\n");
  git(ownerB, "add", "."); git(ownerB, "commit", "-qm", "feature b");
  const sourceB = git(ownerB, "rev-parse", "HEAD");
  const secondExpectedTree = git(ownerB, "rev-parse", "HEAD^{tree}");

  const f = createFakeDrain();
  const entryA = f.store.mergeQueue.insert({ pr: 8301, branch: "f7-s13-owner-a", worktree: ownerA, report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const entryB = f.store.mergeQueue.insert({ pr: 8302, branch: "f7-s13-owner-b", worktree: ownerB, report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.store.mergeQueue.batches.open({ base_tree: oldBaseTree, entry_ids: [entryA.id, entryB.id], at: 2 });
  const stackPath = join(repo, ".maestro", "worktrees", `merge-queue-stack-${batch.id}`);
  const stack = createStackGitBoundary({ repo, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { f.close(); try { stack.removeStack(batch.id, stackPath); } catch { /* already removed */ } });
  assert.equal(f.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: oldBaseTree, updated_at: 2 }), true);
  stack.prepareStack(batch.id, stackPath, oldBaseTree);

  writeFileSync(join(repo, "advance.txt"), "main advanced\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "main advanced");
  git(repo, "push", "-q", "origin", "main:refs/heads/main");
  const fetchedBaseTree = git(repo, "rev-parse", "HEAD^{tree}");
  assert.notEqual(fetchedBaseTree, oldBaseTree);

  const trees = [{ entry_id: entryA.id, expected_tree: firstExpectedTree }, { entry_id: entryB.id, expected_tree: secondExpectedTree }];
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 3), true);
  assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, entryA.id, "review-a", 4), true);
  assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, entryB.id, "review-b", 4), true);
  assert.equal(f.store.mergeQueue.batches.recordSourceSha(batch.id, entryA.id, sourceA, 5), true);
  assert.equal(f.store.mergeQueue.batches.recordSourceSha(batch.id, entryB.id, sourceB, 5), true);
  f.store.mergeQueue.setLock({ driver_id: "f7-s13", generation: 1, state: "running", run_id: "run", heartbeat_at: 5, run_allowlist: [] });

  const gitBin = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const env = { PATH: dirname(gitBin) };
  const { gitMergedDiff } = await import("../../src/queue/merged-diff.ts").catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof gitMergedDiff, "function", "F7 gitMergedDiff is not implemented");

  const firstOldApply = stack.apply({ ...entryA, sourceSha: sourceA }, stackPath);
  assert.equal(firstOldApply.class, "clean");
  const secondOldApply = stack.apply({ ...entryB, sourceSha: sourceB }, stackPath);
  assert.equal(secondOldApply.class, "clean");

  const { restackSurvivors } = await import("../../src/queue/batch-restack.ts");
  await restackSurvivors(f.store, batch.id, fetchedBaseTree, stack, { run_id: "run", generation: 1 }, repo, { now: () => 10 },
    { repo, mainRef: "main", env });

  const diff = (gitMergedDiff as (repo: string, env: Record<string, string>) => { patchId(parentTree: string, resultTree: string): string })(repo, env);
  const afterA = f.store.mergeQueue.batches.readOpen({ id: batch.id })!.members.find(m => m.entry_id === entryA.id)!.expected_tree!;
  const afterB = f.store.mergeQueue.batches.readOpen({ id: batch.id })!.members.find(m => m.entry_id === entryB.id)!.expected_tree!;
  assert.equal(
    diff.patchId(oldBaseTree, firstOldApply.tree!),
    diff.patchId(fetchedBaseTree, afterA),
    "PR A's own merged diff must be unchanged by the external move",
  );
  assert.equal(
    diff.patchId(firstOldApply.tree!, secondOldApply.tree!),
    diff.patchId(afterA, afterB),
    "PR B's own merged diff must be unchanged by the external move",
  );

  const saved = f.store.mergeQueue.batches.readOpen({ id: batch.id })!;
  const memberA = saved.members.find(m => m.entry_id === entryA.id) as (typeof saved.members[number] & { merged_diff_id?: string });
  const memberB = saved.members.find(m => m.entry_id === entryB.id) as (typeof saved.members[number] & { merged_diff_id?: string });
  assert.equal(memberA.merged_diff_id, diff.patchId(fetchedBaseTree, afterA), "commitRestack must store the after id computed with the fetched tree as PR A's parent");
  assert.equal(memberB.merged_diff_id, diff.patchId(afterA, afterB), "commitRestack must store the after id computed with PR A's new expected tree as PR B's parent");
  assert.equal(memberA.review_run_id, "review-a", "an unchanged own diff must keep the approve");
  assert.equal(memberB.review_run_id, "review-b");
  assert.equal((saved as unknown as { needs_retest?: number }).needs_retest ?? 0, 0, "external move must not set needs_retest");
  assert.equal((saved as unknown as { removal_entry_id?: number }).removal_entry_id, undefined);
});

test("S4: refusal of the final non-terminal member closes without restacking", async t => {
  const x = fixture(t, 1);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [{ name: "checks", ok: false, detail: "required check failed" }] } });
  assert.deepEqual(await run(x), { kind: "closed" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "bounced");
  assert.equal(x.f.stackCalls.length, 0);
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }), undefined);
});

test("S5/S6: mismatch stops, records landed SHA, and fails survivors with exact trees", async t => {
  const x = fixture(t, 2);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "known-sha" }, tree: "wrong-tree" });
  assert.deepEqual(await run(x), { kind: "stop", reason: "confirmed_mismatch" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.merge_sha, "known-sha");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.reason, `batch stopped after tree mismatch; expected_tree=${x.trees[1]!.expected_tree}; actual_tree=wrong-tree`);
  assert.equal(x.f.store.mergeQueue.batches.latestUnresolvedIncident()?.nextStep, "inspect the incident and reconcile main before deciding what to do next");
  assert.deepEqual(await run(x), { kind: "stop", reason: "confirmed_mismatch" });
  assert.equal(x.f.merges.length, 1);
});

test("S5: a stop prevents a test-local caller from starting a sibling subset", async t => {
  // This proves only mergeBatch's stop contract, not F6 resolve, which needs its own test when built.
  const first = fixture(t, 1); const second = fixture(t, 1);
  first.f.scriptPrMerge({ result: { pr: first.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "sha" }, tree: "mismatch" });
  let startedSecond = false;
  for (const subset of [first, second]) {
    if (subset === second) startedSecond = true;
    const result = await run(subset);
    if (result.kind === "stop") break;
  }
  assert.equal(startedSecond, false);
});

async function loadMergeStack(): Promise<(batch: Fixture["batch"], entryIds: number[], base: string, testedTree: string, deps: Fixture["deps"]) => Promise<BatchMergeResult>> {
  const mod = await import("../../src/queue/batch-merge.ts") as Record<string, unknown>;
  if (typeof mod.mergeStack !== "function") throw new Error("F6 mergeStack is not implemented");
  return mod.mergeStack as never;
}

test("F6 S11: mergeStack merges S from the tested tree via resetStack and apply, without setExpectedTrees", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2); scriptSuccess(x); scriptDerivedApplies(x);
  const entryIds = x.entries.map(e => e.id);
  const testedTree = x.trees.at(-1)!.expected_tree;
  const setExpectedTrees = x.f.store.mergeQueue.batches.setExpectedTrees.bind(x.f.store.mergeQueue.batches);
  let setExpectedTreesCalls = 0;
  x.f.store.mergeQueue.batches.setExpectedTrees = ((...args: Parameters<typeof setExpectedTrees>) => { setExpectedTreesCalls++; return setExpectedTrees(...args); }) as typeof setExpectedTrees;
  const result = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, x.deps);
  assert.deepEqual(result, { kind: "closed" });
  assert.ok(x.f.stackCalls.some(c => c.op === "reset"));
  assert.ok(x.f.stackCalls.some(c => c.op === "apply"));
  assert.equal(setExpectedTreesCalls, 0);
  assert.deepEqual(x.f.merges.map(m => m.pr), x.entries.map(e => e.pr));
});

test("F6 S12: mergeStack returns the three F5 stop reasons with no sibling or further merge", async t => {
  const mergeStack = await loadMergeStack();
  for (const reason of ["confirmed_mismatch", "pending_comparison", "uncertain_merge"] as const) {
    const x = fixture(t, 1);
    if (reason === "confirmed_mismatch") {
      x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "known-sha" }, tree: "wrong-tree" });
    } else if (reason === "pending_comparison") {
      x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "known-sha" }, tree: x.trees[0]!.expected_tree });
      x.f.scriptMainTree({ phase: "post", afterMerges: 1, error: new Error("fetch failed") });
    } else {
      x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [] }, tree: x.trees[0]!.expected_tree });
    }
    const entryIds = x.entries.map(e => e.id);
    scriptDerivedApplies(x);
    const result = await mergeStack(x.batch, entryIds, x.batch.base_tree, x.trees.at(-1)!.expected_tree, x.deps);
    assert.deepEqual(result, { kind: "stop", reason }, reason);
  }
});

test("F6 S12: mergeStack hands off to precondition on a stale base, tested tree, or unrecordable head", async t => {
  const mergeStack = await loadMergeStack();
  const staleBase = fixture(t, 1);
  assert.deepEqual(
    await mergeStack(staleBase.batch, staleBase.entries.map(e => e.id), "not-the-batch-base", staleBase.trees.at(-1)!.expected_tree, staleBase.deps),
    { kind: "handoff", reason: "precondition" }, "base mismatch",
  );

  const staleTested = fixture(t, 1);
  assert.deepEqual(
    await mergeStack(staleTested.batch, staleTested.entries.map(e => e.id), staleTested.batch.base_tree, "not-the-derived-tree", staleTested.deps),
    { kind: "handoff", reason: "precondition" }, "tested tree mismatch",
  );

  const badHead = fixture(t, 1);
  badHead.f.scriptHeadPush(badHead.entries[0]!.id, "wrong-head", "other-tree", 1);
  scriptDerivedApplies(badHead);
  assert.deepEqual(
    await mergeStack(badHead.batch, badHead.entries.map(e => e.id), badHead.batch.base_tree, badHead.trees.at(-1)!.expected_tree, badHead.deps),
    { kind: "handoff", reason: "precondition" }, "unrecordable head",
  );
});

test("F6 S16: mergeStack crash replay advances the base and does not call prMerge again", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 1);
  scriptDerivedApplies(x);
  assert.equal(x.f.store.mergeQueue.cas(x.entries[0]!.id, { state: "integrating" }, { state: "merged", merge_sha: "already-landed", updated_at: 6 }), true);
  x.f.setMain(x.trees[0]!.expected_tree);
  const entryIds = x.entries.map(e => e.id);
  const result = await mergeStack(x.batch, entryIds, x.batch.base_tree, x.trees.at(-1)!.expected_tree, x.deps);
  assert.deepEqual(result, { kind: "closed" });
  assert.deepEqual(x.f.merges, [], "a crash-replayed merge must not call prMerge again");
  const batches = x.f.store.mergeQueue.batches as typeof x.f.store.mergeQueue.batches & { advanceBase?(id: number, from: string, to: string, at: number): boolean };
  assert.equal(typeof batches.advanceBase, "function", "F6 advanceBase is not implemented");
});

test("F6 S32: mergeStack confirmed_mismatch does not call advanceBase", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2);
  scriptDerivedApplies(x);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "known-sha" }, tree: "wrong-tree" });
  const entryIds = x.entries.map(e => e.id);
  const before = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!.base_tree;
  const result = await mergeStack(x.batch, entryIds, x.batch.base_tree, x.trees.at(-1)!.expected_tree, x.deps);
  assert.deepEqual(result, { kind: "stop", reason: "confirmed_mismatch" });
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!.base_tree, before, "a confirmed_mismatch stop must not advance base_tree");
});

test("F6: a later half resets on the advanced base only after the stack is re-prepared there", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2);
  scriptSuccess(x);
  scriptDerivedApplies(x);
  let preparedBase = x.batch.base_tree;
  const inner = x.deps.stack;
  x.deps.stack = {
    ...inner,
    resetStack(batchId, path, baseTree) {
      if (baseTree !== preparedBase) throw new Error(`stack for batch ${batchId} is not prepared at this base`);
      inner.resetStack(batchId, path, baseTree);
    },
    reprepareStack(_batchId, _path, baseTree) {
      if (baseTree === preparedBase) return;
      if (x.deps.mainTree() !== baseTree) throw new Error("main tree changed before stacking");
      preparedBase = baseTree;
    },
  };
  const first = await mergeStack(x.batch, [x.entries[0]!.id], x.batch.base_tree, x.trees[0]!.expected_tree, x.deps);
  assert.deepEqual(first, { kind: "merged" });
  const advanced = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  assert.equal(advanced.base_tree, x.trees[0]!.expected_tree);
  const second = await mergeStack(x.batch, [x.entries[1]!.id], advanced.base_tree, x.trees[1]!.expected_tree, x.deps);
  assert.deepEqual(second, { kind: "closed" });
  assert.equal(preparedBase, x.trees[0]!.expected_tree);
  assert.ok(x.f.stackCalls.some(call => call.op === "reset" && call.baseTree === x.trees[0]!.expected_tree));
});

test("F6: mergeStack pushes and validates the derived prefix when it differs from the stored expected tree", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 1);
  const derived = "derived-prefix";
  x.f.scriptStack({ apply: { class: "clean", paths: [], tree: derived } });
  x.f.scriptPrMerge({
    result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "merge-derived" },
    tree: derived,
  });
  const pushed: Array<string | undefined> = [];
  const validated: Array<string | undefined> = [];
  x.deps.headManifest = {
    async pushAndRecord(_batch, member, index, _path, _base, _env, expectedTree?: string) {
      pushed.push(expectedTree);
      if (expectedTree !== derived) throw new Error(`stack head tree changed for PR #${member.pr}`);
      x.f.scriptHeadPush(member.id, `pushed-${member.id}`, expectedTree, index);
    },
    validateHead(_batch, member, expectedTree?: string) {
      validated.push(expectedTree);
      const head = x.f.headOf(member.id);
      if (expectedTree !== derived || !head || head.tree !== expectedTree || x.f.ownerHeadOf(member.id) !== head.sha || x.f.remoteHeadOf(member.id) !== head.sha) {
        throw new Error("head drift");
      }
    },
    headOf: entryId => x.f.headOf(entryId),
  };
  const result = await mergeStack(x.batch, [x.entries[0]!.id], x.batch.base_tree, derived, x.deps);
  assert.deepEqual(result, { kind: "closed" });
  assert.deepEqual(pushed, [derived]);
  assert.ok(validated.length > 0 && validated.every(tree => tree === derived));
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "merged");
});

test("F6: a later half restacks when main moves after the durable base advanced", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2);
  scriptSuccess(x);
  scriptDerivedApplies(x);
  let preparedBase = x.batch.base_tree;
  const inner = x.deps.stack;
  x.deps.stack = {
    ...inner,
    resetStack(batchId, path, baseTree) {
      if (baseTree !== preparedBase) throw new Error(`stack for batch ${batchId} is not prepared at this base`);
      inner.resetStack(batchId, path, baseTree);
    },
    reprepareStack(_batchId, _path, baseTree) {
      if (baseTree === preparedBase) return;
      if (x.deps.mainTree() !== baseTree) throw new Error("main tree changed before stacking");
      preparedBase = baseTree;
    },
  };
  const first = await mergeStack(x.batch, [x.entries[0]!.id], x.batch.base_tree, x.trees[0]!.expected_tree, x.deps);
  assert.deepEqual(first, { kind: "merged" });
  const advanced = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  assert.equal(advanced.base_tree, x.trees[0]!.expected_tree);
  x.f.moveMain("external-tree");
  const second = await mergeStack(x.batch, [x.entries[1]!.id], advanced.base_tree, x.trees[1]!.expected_tree, x.deps);
  assert.deepEqual(second, { kind: "handoff", reason: "external_move" });
  assert.equal(x.f.merges.length, 1);
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "integrating");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.reason, "restacked on external main tree; new QA required");
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!.base_tree, "external-tree");
});

test("F6: replay advances a derived prefix before the live member when the stored tree differs", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2);
  const derived = ["derived-a", "derived-b"] as const;
  assert.notEqual(derived[0], x.trees[0]!.expected_tree);
  assert.notEqual(derived[1], x.trees[1]!.expected_tree);
  for (const tree of derived) x.f.scriptStack({ apply: { class: "clean", paths: [], tree } });
  assert.equal(x.f.store.mergeQueue.cas(x.entries[0]!.id, { state: "integrating" }, {
    state: "merged", merge_sha: "already-landed", updated_at: 6,
  }), true);
  x.f.setMain(derived[0]);
  x.f.scriptPrMerge({
    result: { pr: x.entries[1]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "merge-b" },
    tree: derived[1],
  });
  x.deps.headManifest = {
    async pushAndRecord(_batch, member, index, _path, _base, _env, expectedTree?: string) {
      if (!expectedTree) throw new Error(`missing derived tree for PR #${member.pr}`);
      x.f.scriptHeadPush(member.id, `pushed-${member.id}`, expectedTree, index);
    },
    validateHead(_batch, member, expectedTree?: string) {
      const head = x.f.headOf(member.id);
      if (!expectedTree || !head || head.tree !== expectedTree || x.f.ownerHeadOf(member.id) !== head.sha || x.f.remoteHeadOf(member.id) !== head.sha) {
        throw new Error("head drift");
      }
    },
    headOf: entryId => x.f.headOf(entryId),
  };
  const batches = x.f.store.mergeQueue.batches;
  const advanceBase = batches.advanceBase.bind(batches);
  const advances: Array<{ from: string; to: string }> = [];
  batches.advanceBase = (id, from, to, at) => {
    const ok = advanceBase(id, from, to, at);
    if (ok) advances.push({ from, to });
    return ok;
  };
  const result = await mergeStack(x.batch, x.entries.map(entry => entry.id), x.batch.base_tree, derived[1], x.deps);
  assert.deepEqual(result, { kind: "closed" });
  assert.deepEqual(advances, [
    { from: x.batch.base_tree, to: derived[0] },
    { from: derived[0], to: derived[1] },
  ]);
  assert.deepEqual(x.f.merges.map(merge => merge.pr), [x.entries[1]!.pr]);
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.merge_sha, "already-landed");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "merged");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.merge_sha, "merge-b");
});

test("F6: mergeStack re-push uses the prepared base commit and replay adopts the remote after a crash", async t => {
  const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  const repo = tempDir("f6-repush-repo-");
  const origin = tempDir("f6-repush-origin-");
  git(origin, "init", "-q", "--bare");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, ".gitignore"), ".maestro/\n");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const baseCommit = git(repo, "rev-parse", "HEAD");
  const baseTree = git(repo, "rev-parse", "HEAD^{tree}");
  git(repo, "remote", "add", "origin", origin);
  const owner = join(repo, ".maestro", "worktrees", "owner");
  mkdirSync(dirname(owner), { recursive: true });
  git(repo, "worktree", "add", "-qb", "feature", owner);
  writeFileSync(join(owner, "feature.txt"), "own-change\n");
  git(owner, "add", "."); git(owner, "commit", "-qm", "feature");
  const source = git(owner, "rev-parse", "HEAD");
  git(owner, "push", "-q", "origin", "HEAD:refs/heads/feature");
  const f = createFakeDrain();
  const entry = f.store.mergeQueue.insert({
    pr: 6201, branch: "feature", worktree: owner, report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1,
  });
  const opened = f.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [entry.id], at: 2 });
  const stackPath = join(repo, ".maestro", "worktrees", `merge-queue-stack-${opened.id}`);
  const stack = createStackGitBoundary({ repo, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  t.after(() => { f.close(); try { stack.removeStack(opened.id, stackPath); } catch { /* already removed */ } });
  assert.equal(f.store.mergeQueue.batches.setStack(opened.id, { stack_worktree: stackPath, base_tree: baseTree, updated_at: 2 }), true);
  stack.prepareStack(opened.id, stackPath, baseTree);
  const firstApply = stack.apply({ ...entry, sourceSha: source }, stackPath);
  assert.equal(firstApply.class, "clean");
  const firstDerived = firstApply.tree!;
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(opened.id, [{ entry_id: entry.id, expected_tree: "stored-full-batch-tree" }], 3), true);
  assert.equal(f.store.mergeQueue.batches.attachReviewRun(opened.id, entry.id, "review-1", 4), true);
  assert.equal(f.store.mergeQueue.batches.recordSourceSha(opened.id, entry.id, source, 5), true);
  const { createHeadManifest } = await import("../../src/queue/head-manifest.ts");
  const factory: CreateHeadManifest = createHeadManifest;
  const gitBin = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const env = { PATH: `${dirname(gitBin)}:${process.env.PATH ?? ""}` };
  const remoteHead = async () => git(origin, "rev-parse", "refs/heads/feature");
  const manifest = factory({ store: f.store, stack, repo, remoteHead, clock: { now: () => 8 }, env });
  const batchForPush = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
  await manifest.pushAndRecord(batchForPush, entry, 1, stackPath, baseCommit, env, firstDerived);
  const firstPushed = git(origin, "rev-parse", "refs/heads/feature");
  assert.equal(f.store.mergeQueue.batches.pushedShaOf(opened.id, entry.id), firstPushed);
  writeFileSync(join(repo, "advanced.txt"), "advanced\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "main advanced");
  const newBaseTree = git(repo, "rev-parse", "HEAD^{tree}");
  assert.notEqual(newBaseTree, baseTree);
  assert.equal(f.store.mergeQueue.batches.advanceBase(opened.id, baseTree, newBaseTree, 9), true);
  stack.reprepareStack(opened.id, stackPath, newBaseTree);
  stack.resetStack(opened.id, stackPath, newBaseTree);
  const restacked = stack.apply({ ...entry, sourceSha: source }, stackPath);
  assert.equal(restacked.class, "clean");
  const derived = restacked.tree!;
  assert.notEqual(derived, firstDerived);
  let crashRecord = false;
  const batches = f.store.mergeQueue.batches;
  const recordHead = batches.recordHead.bind(batches);
  batches.recordHead = (id, entryId, sha, at) => {
    if (crashRecord) { crashRecord = false; throw new Error("crash after push"); }
    return recordHead(id, entryId, sha, at);
  };
  let landed = false;
  const deps: MergeBoundary & BatchMergeDeps = {
    store: f.store, clock: { now: () => 20 }, approvalOf: () => true, stack,
    diff: autoDiffPort(), checkoutRoot: repo,
    lockIdentity: { run_id: "queue", generation: 1 }, headManifest: manifest,
    mainTree: () => landed ? derived : newBaseTree,
    prMerge: async member => {
      landed = true;
      return { pr: member.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "merge-replay" };
    },
  };
  const mergeStack = await loadMergeStack();
  const open = f.store.mergeQueue.batches.readOpen({ id: opened.id })!;
  crashRecord = true;
  const crashed = await mergeStack(open, [entry.id], newBaseTree, derived, deps);
  assert.deepEqual(crashed, { kind: "handoff", reason: "precondition" });
  const remoteMid = git(origin, "rev-parse", "refs/heads/feature");
  assert.equal(git(repo, "rev-parse", `${remoteMid}^{tree}`), derived);
  assert.notEqual(remoteMid, firstPushed);
  assert.equal(f.store.mergeQueue.batches.pushedShaOf(opened.id, entry.id), firstPushed);
  const recordedBeforeReplay = f.store.mergeQueue.batches.headOf(opened.id, entry.id);
  assert.equal(manifest.headOf(entry.id)?.sha, recordedBeforeReplay);
  assert.equal(manifest.headOf(entry.id)?.tree, firstDerived);
  assert.notEqual(manifest.headOf(entry.id)?.tree, "stored-full-batch-tree");
  const replayed = await mergeStack(open, [entry.id], newBaseTree, derived, deps);
  assert.deepEqual(replayed, { kind: "closed" });
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), remoteMid);
  const recorded = f.store.mergeQueue.batches.headOf(opened.id, entry.id);
  assert.equal(recorded, remoteMid);
  assert.equal(git(repo, "rev-parse", `${recorded}^{tree}`), derived);
  assert.equal(f.store.mergeQueue.batches.readOpen({ id: opened.id }), undefined);
});

test("S7: consumed red and inconclusive QA classes hand off without merging or redispatch", async t => {
  for (const qa_class of ["real_red", "inconclusive"] as const) {
    const x = fixture(t, 1, qa_class);
    assert.deepEqual(await run(x), { kind: "handoff", reason: "not_green" });
    assert.deepEqual(x.f.merges, []);
    assert.equal(x.f.dispatchCount("qa"), 0);
  }
});

test("S8: unreadable pre-merge tree prevents any remote merge", async t => {
  const x = fixture(t, 1); x.f.scriptMainTree({ phase: "pre", afterMerges: 0, error: new Error("fetch failed") });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" });
  assert.deepEqual(x.f.merges, []);
});

test("S9: post-merge read failure persists pending comparison and never repeats remote merge", async t => {
  const x = fixture(t, 1);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "known-sha" }, tree: x.trees[0]!.expected_tree });
  x.f.scriptMainTree({ phase: "post", afterMerges: 1, error: new Error("fetch failed") });
  assert.deepEqual(await run(x), { kind: "stop", reason: "pending_comparison" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "merging");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.merge_sha, "known-sha");
  assert.equal(x.f.store.mergeQueue.batches.latestUnresolvedIncident()?.nextStep, "inspect the incident and reconcile main before deciding what to do next");
  assert.deepEqual(await run(x), { kind: "stop", reason: "pending_comparison" });
  assert.equal(x.f.merges.length, 1);
});

test("S9: failed pending SHA write rolls back the incident", async t => {
  const x = fixture(t, 1);
  const entry = x.entries[0]!;
  x.f.scriptPrMerge({ result: { pr: entry.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "known-sha" }, tree: x.trees[0]!.expected_tree });
  x.f.scriptMainTree({ phase: "post", afterMerges: 1, error: new Error("fetch failed") });
  const cas = x.f.store.mergeQueue.cas;
  x.f.store.mergeQueue.cas = (id, where, set) => where.state === "merging" && set.state === "merging" ? false : cas(id, where, set);
  await assert.rejects(run(x), /pending|merge.sha|record/i);
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.merge_sha, undefined);
  assert.equal(x.f.store.mergeQueue.batches.latestUnresolvedIncident(), undefined);
});

test("S4: a refusal remains a gate-refused handoff if restack fails or is unavailable", async t => {
  const x = fixture(t, 2);
  const entry = x.entries[0]!;
  x.f.scriptPrMerge({ result: { pr: entry.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [{ name: "checks", ok: false, detail: "required check failed" }] } });
  x.f.scriptCheckout(new Error("checkout failed"));
  assert.deepEqual(await run(x), { kind: "handoff", reason: "gate_refused" });
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.members.some(m => m.entry_id === entry.id), false);
  const saved = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id });
  assert.equal(saved?.qa_class, undefined);
  assert.equal(saved?.removal_entry_id, entry.id);
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "integrating");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.reason, undefined);
});

test("S1: mergeBatch removes a concluded not-approve before the pre-loop validMember precondition", async t => {
  const x = fixture(t, 2);
  const rejected = x.entries[0]!;
  const survivor = x.entries[1]!;
  // Matches production's real approvalOf, which is false once the reviewer concluded not-approve;
  // this fixture's own approvalOf is a dumb closure, so clearing it here reproduces the precondition
  // path mergeBatch's pre-loop validMember would otherwise take before ever reaching mergeMembers.
  x.approval.delete(rejected.id);
  x.f.store.insertRun({
    id: `review-${rejected.id}`, role: "reviewer", requested_tier: "t", label: "", tags: {}, brief_path: "b",
    checkout: rejected.worktree, cwd: rejected.worktree, timeout_s: 60, created_at: 1,
    status: "done", concluded_at: 7, report: { result: "verdict: changes\nchanges requested" },
  });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" });
  assert.equal(x.f.store.mergeQueue.get(rejected.id)?.state, "bounced");
  assert.match(x.f.store.mergeQueue.get(rejected.id)?.reason ?? "", /changes requested/);
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.members.some(m => m.entry_id === rejected.id), false);
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.state, "integrating");
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.reason, `restacked after PR #${rejected.pr} removal; new QA required`);
});

test("S16 gate-arm carryover: a merged prefix missing its expected tree refuses removal without a bounce", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2);
  const merged = x.entries[0]!;
  const refused = x.entries[1]!;
  assert.equal(x.f.store.mergeQueue.cas(merged.id, { state: "integrating" }, { state: "merged", merge_sha: "already-landed", updated_at: 6 }), true);
  const db = new DatabaseSync(x.f.dbPath);
  try {
    db.prepare("UPDATE merge_queue_batch_members SET expected_tree = NULL WHERE batch_id = ? AND entry_id = ?").run(x.batch.id, merged.id);
  } finally { db.close(); }
  x.f.scriptStack({ apply: { class: "clean", paths: [], tree: x.trees[1]!.expected_tree } });
  x.f.scriptPrMerge({ result: { pr: refused.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [{ name: "checks", ok: false, detail: "required check failed" }] } });
  const result = await mergeStack(x.batch, [refused.id], x.batch.base_tree, x.trees[1]!.expected_tree, x.deps);
  assert.deepEqual(result, { kind: "handoff", reason: "precondition" }, "a refused removal must not be reported as gate_refused");
  assert.equal(x.f.store.mergeQueue.get(refused.id)?.state, "merging", "no bounce: the refusal never wrote a transition");
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.members.some(m => m.entry_id === refused.id), true);
  assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.qa_class, "green", "the refusal must not touch the batch's qa class");
});

test("S12: recorded head tree must equal the member's expected prefix", async t => {
  const x = fixture(t, 1);
  x.f.scriptHeadPush(x.entries[0]!.id, "wrong-head", "other-tree", 1);
  assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" });
  assert.deepEqual(x.f.merges, []);
});

test("S12: local, recorded, and remote head drift each block merge after checks start", async t => {
  for (const part of ["local", "recorded", "remote"] as const) {
    const x = fixture(t, 1);
    const entry = x.entries[0]!;
    if (part === "local") x.f.moveOwnerHead(entry.id, "moved-local");
    if (part === "remote") x.f.moveRemoteHead(entry.id, "moved-remote");
    if (part === "recorded") x.f.changeRecordedHead(entry.id, "moved-recorded");
    assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" }, part);
    assert.deepEqual(x.f.merges, [], part);
  }
});

test("S8: missing main-tree capability and missing expected prefix fail before merge", async t => {
  const noRead = fixture(t, 1);
  (noRead.deps as unknown as { mainTree?: () => string }).mainTree = undefined;
  assert.deepEqual(await run(noRead), { kind: "handoff", reason: "precondition" });
  assert.deepEqual(noRead.f.merges, []);

  const missingPrefix = fixture(t, 2);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(missingPrefix.f.dbPath);
  db.prepare("UPDATE merge_queue_batch_members SET expected_tree = NULL WHERE batch_id = ? AND entry_id = ?").run(missingPrefix.batch.id, missingPrefix.entries[0]!.id);
  db.close();
  assert.deepEqual(await run(missingPrefix), { kind: "handoff", reason: "precondition" });
  assert.deepEqual(missingPrefix.f.merges, []);
});

test("F5 classifier-only: read-tagged pr-open and merge gates are retryable", async t => {
  for (const [source, name] of [["first client.get", "pr-open"], ["pre-merge client.get", "merge"], ["evaluateGates client.get", "pr-open"]] as const) {
    const x = fixture(t, 1);
    x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
      gates: [{ name, ok: false, detail: source, error: { op: "read", detail: source } }] } });
    assert.deepEqual(await run(x), { kind: "handoff", reason: "read_error" }, source);
    assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "merging");
    assert.equal(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.resolve_cursor, undefined);
  }
});

test("F5 classification: scan every failed gate; merge error outranks read error", async t => {
  const x = fixture(t, 1);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [
      { name: "pr-open", ok: false, detail: "read", error: { op: "read", detail: "read" } },
      { name: "mergeable", ok: false, detail: "also failed" },
      { name: "merge", ok: false, detail: "merge", error: { op: "merge", detail: "merge" } },
    ] } });
  assert.deepEqual(await run(x), { kind: "stop", reason: "uncertain_merge" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "merging");
  assert.ok(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.resolve_cursor);
});

test("F5 classification: multiple failures from one swallowed read remain retryable", async t => {
  const x = fixture(t, 1);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [
      { name: "pr-open", ok: false, detail: "read unavailable", error: { op: "read", detail: "read unavailable" } },
      { name: "mergeable", ok: false, detail: "read unavailable" },
      { name: "checks", ok: false, detail: "read unavailable" },
    ] } });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "read_error" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "merging");
});

test("F5 classification: successful response without merge SHA is uncertain", async t => {
  const x = fixture(t, 1);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [] }, tree: x.trees[0]!.expected_tree });
  assert.deepEqual(await run(x), { kind: "stop", reason: "uncertain_merge" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "merging");
  assert.ok(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.resolve_cursor);
});

test("F5 classification: an untagged merge-named failure is a certain refusal", async t => {
  const x = fixture(t, 2);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [{ name: "merge", ok: false, detail: "observed refusal" }] } });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "gate_refused" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "bounced");
});

test("F5 retry: read error leaves merging member and next call retries without illegal self-transition", async t => {
  const x = fixture(t, 1);
  x.f.scriptPrMerge({ result: { pr: x.entries[0]!.pr, kind: "backend", url: "", head: "head", mergeable: false, merged: false,
    gates: [{ name: "pr-open", ok: false, detail: "read", error: { op: "read", detail: "read" } }] } });
  scriptSuccess(x);
  assert.deepEqual(await run(x), { kind: "handoff", reason: "read_error" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "merging");
  assert.deepEqual(await run(x), { kind: "closed" });
  assert.equal(x.f.merges.length, 2);
});

test("S10: batch pr_merge polls each member's checks and merges only in FIFO order after green", async t => {
  const x = fixture(t, 2); scriptSuccess(x);
  let now = x.deps.clock.now();
  const callsByEntry = new Map<number, number>();
  const sleepCalls: number[] = [];
  const memberChecks = async (member: QueueEntry) => {
    const n = (callsByEntry.get(member.id) ?? 0) + 1;
    callsByEntry.set(member.id, n);
    if (n === 1) {
      assert.notEqual(x.f.store.mergeQueue.get(member.id)?.state, "merging", "a pending check must not transition the member to merging");
      return [{ name: "ci", state: "pending", conclusion: "", url: "" }];
    }
    return [{ name: "ci", state: "pass", conclusion: "success", url: "" }];
  };
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks,
    checkPoll: { boundMs: 60_000, intervalMs: 1_000, appearMs: 0, sleep: async (ms: number) => { sleepCalls.push(ms); now += ms; } },
  } as typeof x.deps;
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  const result = await mergeBatch(x.batch, deps);
  assert.deepEqual(result, { kind: "closed" });
  assert.deepEqual(x.f.merges.map(m => m.pr), x.entries.map(e => e.pr), "members merge in FIFO order");
  assert.ok(sleepCalls.length > 0, "the poll waited at least once before merging");
  assert.ok([...callsByEntry.values()].every(n => n >= 2), "each member's checks were polled past the first pending tick");
});

test("S10: an external main move during a pending check poll hands off without merging", async t => {
  const x = fixture(t, 2);
  let now = x.deps.clock.now();
  let polls = 0;
  const memberChecks = async () => {
    polls++;
    if (polls === 1) return [{ name: "ci", state: "pending", conclusion: "", url: "" }];
    x.f.moveMain("external-tree");
    return [{ name: "ci", state: "pass", conclusion: "success", url: "" }];
  };
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks,
    checkPoll: { boundMs: 60_000, intervalMs: 1_000, appearMs: 0, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  const result = await mergeBatch(x.batch, deps);
  assert.deepEqual(result, { kind: "handoff", reason: "external_move" });
  assert.deepEqual(x.f.merges, []);
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "integrating");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "integrating");
  assert.ok(x.f.stackCalls.some(c => c.op === "apply"), "restackSurvivors ran");
});

test("S10: the solo pr_merge branch stays a direct prMerge call with no check-poll loop", () => {
  const worker = readFileSync(new URL("../../src/mcp/worker.ts", import.meta.url), "utf8");
  // The batch branch returns above this line; what remains is the solo claim's pr_merge call.
  const soloBranch = worker.slice(worker.lastIndexOf("const entry = claimedEntry(ctx, run);"));
  assert.match(soloBranch, /return prMerge\(ctx,\s*\{\s*cwd:\s*entry\.worktree,\s*dryRun:\s*a\.dry_run\s*\}\);/,
    "the solo path must call prMerge directly with {cwd: entry.worktree, dryRun: a.dry_run}, not a poll loop");
  assert.doesNotMatch(soloBranch, /memberChecks|checkPoll/, "the solo path must not gain the batch check-poll deps");

  const merge = readFileSync(new URL("../../src/pr/merge.ts", import.meta.url), "utf8");
  assert.doesNotMatch(merge, /\bsleep\s*\(|setTimeout|checkPoll|memberChecks|while\s*\(/,
    "src/pr/merge.ts must gain no poll loop for the solo pr_merge path");
});

test("S11: a failing check bounces only that member with its failing check names", async t => {
  const x = fixture(t, 2); scriptSuccess(x);
  const entry = x.entries[0]!;
  const survivor = x.entries[1]!;
  const memberChecks = async (member: QueueEntry) => member.id === entry.id
    ? [{ name: "lint", state: "fail", conclusion: "failure", url: "" }]
    : [{ name: "ci", state: "pass", conclusion: "success", url: "" }];
  const deps = {
    ...x.deps, memberChecks,
    checkPoll: { boundMs: 60_000, intervalMs: 1_000, appearMs: 0, sleep: async () => {} },
  } as typeof x.deps;
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  const result = await mergeBatch(x.batch, deps);
  assert.deepEqual(result, { kind: "handoff", reason: "gate_refused" });
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.reason, "checks: checks failed: lint");
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.state, "integrating");
  assert.deepEqual(x.f.merges, []);
  await assertRestackActivity(t, x, [survivor], `restacked after PR #${entry.pr} removal; new QA required`);
});

test("S12: checks still pending at the poll bound hand off without touching any member", async t => {
  const x = fixture(t, 1);
  let now = x.deps.clock.now();
  const deadlineAt = now + 120 * 60 * 1000;
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: async () => [{ name: "ci", state: "pending", conclusion: "", url: "" }],
    checkPoll: { boundMs: 2_000, intervalMs: 1_000, appearMs: 0, deadlineAt, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  const result = await mergeBatch(x.batch, deps);
  assert.deepEqual(result, { kind: "handoff", reason: "checks_pending" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "integrating");
  assert.deepEqual(x.f.merges, []);
  assert.ok(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }), "the open batch remains for the continuation");
});

test("#413: the check poll reports each wait on a member's checks and clears it when the poll ends", async t => {
  const x = fixture(t, 1);
  let now = x.deps.clock.now();
  const startedAt = now;
  const waits: ({ pr: number; since: number } | undefined)[] = [];
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: async () => [{ name: "ci", state: "pending", conclusion: "", url: "" }],
    checkPoll: { boundMs: 2_000, intervalMs: 1_000, appearMs: 0, deadlineAt: now + 120 * 60 * 1000,
      sleep: async (ms: number) => { now += ms; }, onWait: (wait: { pr: number; since: number } | undefined) => { waits.push(wait); } },
  } as typeof x.deps;
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  assert.deepEqual(await mergeBatch(x.batch, deps), { kind: "handoff", reason: "checks_pending" });
  const pr = x.entries[0]!.pr;
  assert.ok(waits.length >= 3, `one report per poll, got ${waits.length}`);
  assert.deepEqual(waits.slice(0, -1), waits.slice(0, -1).map(() => ({ pr, since: startedAt })));
  assert.equal(waits.at(-1), undefined, "the wait is cleared once the poll ends");
});

test("S13: a deadline reached during the check poll hands off checks_pending even with poll-bound time left", async t => {
  const x = fixture(t, 1);
  let now = x.deps.clock.now();
  const deadlineAt = now + 2_000;
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: async () => [{ name: "ci", state: "pending", conclusion: "", url: "" }],
    checkPoll: { boundMs: 15 * 60 * 1000, intervalMs: 1_000, appearMs: 0, deadlineAt, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  const result = await mergeBatch(x.batch, deps);
  assert.deepEqual(result, { kind: "handoff", reason: "checks_pending" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "integrating");
  assert.deepEqual(x.f.merges, []);
  assert.ok(x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id }));
});

test("review fix: a check that never settles bounces only that member once the cumulative wait reaches 60m across several mergeStack calls", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  const testedTree = x.trees.at(-1)!.expected_tree;
  let now = x.deps.clock.now();
  const boundMs = 20 * 60 * 1000;
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: async () => [{ name: "ci", state: "pending", conclusion: "", url: "" }],
    checkPoll: { boundMs, intervalMs: 5 * 60 * 1000, appearMs: 0, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;

  let result: BatchMergeResult | undefined;
  let calls = 0;
  for (; calls < 10; calls++) {
    scriptDerivedApplies(x);
    result = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, deps);
    if (!(result.kind === "handoff" && result.reason === "checks_pending")) break;
  }
  assert.ok(calls < 10, "the 60-minute cap must bounce within a bounded number of handoffs, not loop forever");
  assert.deepEqual(result, { kind: "handoff", reason: "gate_refused" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, "checks: checks still pending after 60m: ci");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "integrating", "the survivor is not bounced");
  assert.deepEqual(x.f.merges, []);
});

test("review fix: a pending wait under the 60-minute cap still hands off with no bounce", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 1);
  const entryIds = x.entries.map(e => e.id);
  const testedTree = x.trees.at(-1)!.expected_tree;
  let now = x.deps.clock.now();
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: async () => [{ name: "ci", state: "pending", conclusion: "", url: "" }],
    checkPoll: { boundMs: 10 * 60 * 1000, intervalMs: 5 * 60 * 1000, appearMs: 0, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;

  scriptDerivedApplies(x);
  const first = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, deps);
  assert.deepEqual(first, { kind: "handoff", reason: "checks_pending" });
  scriptDerivedApplies(x);
  const second = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, deps);
  assert.deepEqual(second, { kind: "handoff", reason: "checks_pending" }, "cumulative wait (~20m) is still under the 60-minute cap");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "integrating");
  assert.deepEqual(x.f.merges, []);
});

test("review fix: a long clock gap between two mergeStack calls does not count toward the 60-minute cap", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 1);
  const entryIds = x.entries.map(e => e.id);
  const testedTree = x.trees.at(-1)!.expected_tree;
  let now = x.deps.clock.now();
  const boundMs = 5_000;
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: async () => [{ name: "ci", state: "pending", conclusion: "", url: "" }],
    checkPoll: { boundMs, intervalMs: 1_000, appearMs: 0, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;

  scriptDerivedApplies(x);
  const first = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, deps);
  assert.deepEqual(first, { kind: "handoff", reason: "checks_pending" });
  const afterFirst = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.members[0]?.checks_pending_ms ?? 0;
  assert.ok(afterFirst > 0 && afterFirst <= boundMs, "only the time actually spent polling in the first call is recorded");

  // A long driver outage: two hours of wall-clock time pass with no polling at all.
  now += 2 * 60 * 60 * 1000;

  scriptDerivedApplies(x);
  const second = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, deps);
  assert.deepEqual(second, { kind: "handoff", reason: "checks_pending" },
    "a wall-clock gap between calls must not count toward the cap");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "integrating", "the member is not bounced just because of the clock gap");
  const afterSecond = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.members[0]?.checks_pending_ms ?? 0;
  assert.ok(afterSecond <= 2 * boundMs, "the accumulated total only reflects actual poll time across both calls, not the 2-hour gap");
});

test("review fix: a green read made exactly at the poll bound merges, not a checks_pending handoff", async t => {
  const x = fixture(t, 1); scriptSuccess(x);
  let now = x.deps.clock.now();
  const boundMs = 1_000;
  let calls = 0;
  const memberChecks = async () => {
    calls++;
    now += boundMs; // the read itself lands exactly at (or past) the poll bound
    return [{ name: "ci", state: "pass", conclusion: "success", url: "" }];
  };
  const deps = {
    ...x.deps, clock: { now: () => now },
    memberChecks,
    checkPoll: { boundMs, intervalMs: 1_000, appearMs: 0, sleep: async () => { throw new Error("must not sleep: the read already landed at the bound"); } },
  } as typeof x.deps;
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  const result = await mergeBatch(x.batch, deps);
  assert.deepEqual(result, { kind: "closed" });
  assert.equal(calls, 1, "the bound-reaching read must still be judged, not discarded as checks_pending");
  assert.deepEqual(x.f.merges.map(m => m.pr), [x.entries[0]!.pr]);
});

test("review fix: a read_error exit still persists this call's poll window, so an earlier 14 minutes is not lost", async t => {
  const mergeStack = await loadMergeStack();
  const x = fixture(t, 2);
  const entryIds = x.entries.map(e => e.id);
  const testedTree = x.trees.at(-1)!.expected_tree;
  let now = x.deps.clock.now();
  let calls = 0;
  const firstMemberChecks = async () => {
    calls++;
    if (calls > 14) throw new Error("read failed");
    return [{ name: "ci", state: "pending", conclusion: "", url: "" }];
  };
  const firstDeps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: firstMemberChecks,
    checkPoll: { boundMs: 60 * 60 * 1000, intervalMs: 60 * 1000, appearMs: 0, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;

  scriptDerivedApplies(x);
  const first = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, firstDeps);
  assert.deepEqual(first, { kind: "handoff", reason: "read_error" });
  const afterFirst = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })?.members
    .find(m => m.entry_id === x.entries[0]!.id)?.checks_pending_ms ?? 0;
  assert.equal(afterFirst, 14 * 60 * 1000, "the 14 minutes spent pending before the throw must be persisted on the read_error exit");

  const secondDeps = {
    ...x.deps, clock: { now: () => now },
    memberChecks: async () => [{ name: "ci", state: "pending", conclusion: "", url: "" }],
    checkPoll: { boundMs: 60 * 60 * 1000, intervalMs: 60 * 1000, appearMs: 0, sleep: async (ms: number) => { now += ms; } },
  } as typeof x.deps;
  scriptDerivedApplies(x);
  const second = await mergeStack(x.batch, entryIds, x.batch.base_tree, testedTree, secondDeps);
  assert.deepEqual(second, { kind: "handoff", reason: "gate_refused" });
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.reason, "checks: checks still pending after 60m: ci");
  assert.equal(x.f.store.mergeQueue.get(x.entries[1]!.id)?.state, "integrating", "the survivor is not bounced");
});

test("S15: classifyReviewerResult classifies approve, inconclusive, sandbox, and changes", async () => {
  const mod = await import("../../src/pr/gates.ts") as Record<string, unknown>;
  assert.equal(typeof mod.classifyReviewerResult, "function", "classifyReviewerResult is not implemented");
  const classify = mod.classifyReviewerResult as (result: unknown) => string;
  assert.equal(classify("looks good\nverdict: approve"), "approve");
  assert.equal(classify(""), "inconclusive");
  assert.equal(classify(42), "inconclusive");
  assert.equal(classify("no verdict line here"), "inconclusive");
  assert.equal(classify("verdict: inconclusive"), "inconclusive");
  assert.equal(classify("unable to run tests"), "sandbox");
  assert.equal(classify("sandbox limit hit\nlisten EPERM"), "sandbox");
  assert.equal(classify("unable to run tests\nverdict: changes"), "sandbox", "the verdict line is ignored, so a sandbox-only result stays sandbox under verdict: changes");
  assert.equal(classify("verdict: changes\nfix the null check"), "changes");
  assert.equal(classify("verdict: maybe"), "changes", "a leftover verdict word falls to changes, not inconclusive");
  assert.equal(
    classify("Sandbox limitation aside, the code has a null dereference"),
    "changes",
    "a sandbox phrase mixed with other words on its own line is a finding, not a sandbox miss",
  );
  assert.equal(
    classify("verdict: changes\nunable to run tests: listen EPERM 127.0.0.1:9990"),
    "sandbox",
    "verdict: changes plus a sandbox-only line (ids, ports, punctuation stripped) is still sandbox",
  );
  assert.equal(
    classify("verdict: changes\nstill unable to run tests here"),
    "sandbox",
    "the sandbox-only remainder is just stopwords",
  );
  assert.equal(classify("no verdict line here, found a real bug"), "inconclusive", "no verdict line with a finding stays inconclusive");
  assert.equal(
    classify("verdict: changes\nstill here"),
    "changes",
    "an all-stopword content line with no sandbox phrase is not sandbox",
  );
  assert.equal(
    classify("tests could not run"),
    "inconclusive",
    "an all-stopword content line with no sandbox phrase is not sandbox, even with no verdict line",
  );
});

test("S15: a first inconclusive reviewer result does not bounce the member", async t => {
  const x = fixture(t, 2);
  const entry = x.entries[0]!;
  x.approval.delete(entry.id);
  const { batchAttemptFingerprint } = await import("../../src/queue/retest-dispatch.ts");
  const tags = { queue_batch_id: String(x.batch.id), queue_attempt: batchAttemptFingerprint(x.batch) };
  x.f.store.insertRun({
    id: `review-${entry.id}`, role: "reviewer", requested_tier: "t", label: "", tags, brief_path: "b",
    checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 1,
    status: "done", concluded_at: 7, report: { result: "could not run tests here" },
  });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" });
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.state, "integrating", "a first inconclusive must not bounce");
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.reason, undefined);
});

test("S15: a first code-finding not-approve bounces the member immediately", async t => {
  const x = fixture(t, 2);
  const entry = x.entries[0]!;
  const survivor = x.entries[1]!;
  x.approval.delete(entry.id);
  const { batchAttemptFingerprint } = await import("../../src/queue/retest-dispatch.ts");
  const tags = { queue_batch_id: String(x.batch.id), queue_attempt: batchAttemptFingerprint(x.batch) };
  x.f.store.insertRun({
    id: `review-${entry.id}`, role: "reviewer", requested_tier: "t", label: "", tags, brief_path: "b",
    checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 1,
    status: "done", concluded_at: 7, report: { result: "verdict: changes\nfix the null check" },
  });
  assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" });
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.state, "bounced");
  assert.match(x.f.store.mergeQueue.get(entry.id)?.reason ?? "", /fix the null check/);
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.state, "integrating");
});

test("S15: a second inconclusive reviewer verdict bounces only that member with the reviewer-inconclusive reason", async t => {
  const x = fixture(t, 2);
  const entry = x.entries[0]!;
  const survivor = x.entries[1]!;
  x.approval.delete(entry.id);
  const { batchAttemptFingerprint } = await import("../../src/queue/retest-dispatch.ts");
  const liveBatch = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id })!;
  const tags = { queue_batch_id: String(x.batch.id), queue_attempt: batchAttemptFingerprint(liveBatch) };
  x.f.store.insertRun({
    id: `review-${entry.id}-1`, role: "reviewer", requested_tier: "t", label: "", tags, brief_path: "b",
    checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 1,
    status: "done", concluded_at: 7, report: { result: "could not run tests here" },
  });
  x.f.store.insertRun({
    id: `review-${entry.id}-2`, role: "reviewer", requested_tier: "t", label: "", tags, brief_path: "b",
    checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 8,
    status: "done", concluded_at: 9, report: { result: "still unable to run tests" },
  });
  const db1 = new DatabaseSync(x.f.dbPath);
  try { db1.prepare("UPDATE merge_queue_batch_members SET review_run_id = ? WHERE batch_id = ? AND entry_id = ?").run(`review-${entry.id}-2`, x.batch.id, entry.id); }
  finally { db1.close(); }
  assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" });
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.state, "bounced");
  assert.match(x.f.store.mergeQueue.get(entry.id)?.reason ?? "", /^reviewer inconclusive: /);
  assert.match(x.f.store.mergeQueue.get(entry.id)?.reason ?? "", /still unable to run tests/);
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.state, "integrating");
  assert.equal(x.f.store.mergeQueue.get(survivor.id)?.reason, `restacked after PR #${entry.pr} removal; new QA required`);
});

test("S15: a code-finding verdict after the allowed re-dispatch bounces without the inconclusive prefix", async t => {
  const x = fixture(t, 2);
  const entry = x.entries[0]!;
  x.approval.delete(entry.id);
  const { batchAttemptFingerprint } = await import("../../src/queue/retest-dispatch.ts");
  const tags = { queue_batch_id: String(x.batch.id), queue_attempt: batchAttemptFingerprint(x.batch) };
  x.f.store.insertRun({
    id: `review-${entry.id}-1`, role: "reviewer", requested_tier: "t", label: "", tags, brief_path: "b",
    checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 1,
    status: "done", concluded_at: 7, report: { result: "sandbox limit hit" },
  });
  x.f.store.insertRun({
    id: `review-${entry.id}-2`, role: "reviewer", requested_tier: "t", label: "", tags, brief_path: "b",
    checkout: entry.worktree, cwd: entry.worktree, timeout_s: 60, created_at: 8,
    status: "done", concluded_at: 9, report: { result: "verdict: changes\nmissing null check" },
  });
  const db2 = new DatabaseSync(x.f.dbPath);
  try { db2.prepare("UPDATE merge_queue_batch_members SET review_run_id = ? WHERE batch_id = ? AND entry_id = ?").run(`review-${entry.id}-2`, x.batch.id, entry.id); }
  finally { db2.close(); }
  assert.deepEqual(await run(x), { kind: "handoff", reason: "precondition" });
  assert.equal(x.f.store.mergeQueue.get(entry.id)?.state, "bounced");
  assert.match(x.f.store.mergeQueue.get(entry.id)?.reason ?? "", /missing null check/);
  assert.doesNotMatch(x.f.store.mergeQueue.get(entry.id)?.reason ?? "", /^reviewer inconclusive: /);
});

test("S12 pushAndRecord refuses dirty, local-drift, and remote-drift owners before a leased push", async t => {
  const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  const repo = tempDir("f5-head-repo-"); const origin = tempDir("f5-head-origin-");
  git(origin, "init", "-q", "--bare");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid"); git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, ".gitignore"), ".maestro/\n");
  writeFileSync(join(repo, "base.txt"), "base\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const baseCommit = git(repo, "rev-parse", "HEAD"); const baseTree = git(repo, "rev-parse", "HEAD^{tree}");
  git(repo, "remote", "add", "origin", origin);
  const owner = join(repo, ".maestro", "worktrees", "owner");
  mkdirSync(dirname(owner), { recursive: true });
  git(repo, "worktree", "add", "-qb", "feature", owner);
  writeFileSync(join(owner, "feature.txt"), "own-change\n"); git(owner, "add", "."); git(owner, "commit", "-qm", "feature");
  const source = git(owner, "rev-parse", "HEAD");
  git(owner, "push", "-q", "origin", "HEAD:refs/heads/feature");
  const stackPath = join(repo, ".maestro", "worktrees", "merge-queue-stack-1");
  const stack = createStackGitBoundary({ repo, mainRef: "main", currentRun: { id: "run", emptySandboxStubs: [] } });
  const f = createFakeDrain();
  t.after(() => { f.close(); try { stack.removeStack(1, stackPath); } catch {} });
  const entry = f.store.mergeQueue.insert({ pr: 6001, branch: "feature", worktree: owner, report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
  assert.equal(stack.sourceHead(entry), source);
  const batch = f.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: [entry.id], at: 2 });
  stack.prepareStack(batch.id, stackPath, baseTree);
  const applied = stack.apply(entry, stackPath);
  assert.equal(applied.class, "clean");
  assert.equal(f.store.mergeQueue.batches.setExpectedTrees(batch.id, [{ entry_id: entry.id, expected_tree: applied.tree! }], 3), true);
  const { createHeadManifest } = await import("../../src/queue/head-manifest.ts");
  const factory: CreateHeadManifest = createHeadManifest;
  const api = f.store.mergeQueue.batches;
  assert.equal(api.recordSourceSha(batch.id, entry.id, source, 4), true);
  const gitBin = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = tempDir("f5-head-git-bin-"); const log = join(bin, "git-args");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${gitBin}' "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${dirname(gitBin)}` };
  let remoteReads = 0;
  const remoteHead = async () => { remoteReads++; return git(origin, "rev-parse", "refs/heads/feature"); };
  const manifest = factory({ store: f.store, stack, repo, remoteHead, clock: { now: () => 5 }, env });
  const push = (base = baseCommit) => manifest.pushAndRecord(batch, entry, 1, stackPath, base, env);
  writeFileSync(join(owner, "dirty.txt"), "dirty\n");
  await assert.rejects(push(), /dirty|uncommitted/i);
  assert.equal(remoteReads, 0, "owner cleanliness must precede remote recheck");
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), source);
  assert.equal(api.headOf(batch.id, entry.id), undefined);
  assert.equal(existsSync(log) && readFileSync(log, "utf8").includes("push"), false);
  rmSync(join(owner, "dirty.txt"));
  const remoteDrift = factory({ store: f.store, stack, repo, remoteHead: async () => { remoteReads++; return "moved-remote"; }, clock: { now: () => 5 }, env });
  await assert.rejects(remoteDrift.pushAndRecord(batch, entry, 1, stackPath, baseCommit, env));
  assert.equal(api.headOf(batch.id, entry.id), undefined);
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), source);
  writeFileSync(join(owner, "feature.txt"), "moved-local\n"); git(owner, "add", "."); git(owner, "commit", "-qm", "moved-local");
  const readsBeforeLocalDrift = remoteReads;
  await assert.rejects(push());
  assert.equal(remoteReads, readsBeforeLocalDrift, "local head recheck must precede remote read");
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), source);
  git(owner, "reset", "--hard", source);
  await push();
  const pushed = git(stackPath, "rev-parse", "HEAD");
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), pushed);
  assert.equal(git(owner, "rev-parse", "HEAD"), pushed);
  assert.equal(api.headOf(batch.id, entry.id), pushed);
  assert.match(readFileSync(log, "utf8"), new RegExp(`push --force-with-lease=feature:${source} origin ${pushed}:refs/heads/feature`));
  await manifest.validateHead(batch, entry);
  git(owner, "commit", "--allow-empty", "-qm", "moved-after-checks");
  await assert.rejects(manifest.validateHead(batch, entry), /local head changed/);
  git(owner, "reset", "--hard", pushed);
  git(origin, "update-ref", "refs/heads/feature", source);
  await assert.rejects(manifest.validateHead(batch, entry), /remote head changed/);
  git(origin, "update-ref", "refs/heads/feature", pushed);

  writeFileSync(join(repo, "new-base.txt"), "main moved\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "main moved");
  const nextBase = git(repo, "rev-parse", "HEAD");
  const nextBaseTree = git(repo, "rev-parse", "HEAD^{tree}");
  stack.removeStack(batch.id, stackPath);
  stack.prepareStack(batch.id, stackPath, nextBaseTree);
  const restacked = stack.apply({ ...entry, sourceSha: source }, stackPath);
  assert.equal(restacked.class, "clean");
  assert.equal(api.replaceBaseAndExpectedTrees(batch.id, baseTree, nextBaseTree, [{ entry_id: entry.id, expected_tree: restacked.tree! }], 6), true);
  assert.equal(api.headOf(batch.id, entry.id), undefined);
  assert.equal(api.pushedShaOf(batch.id, entry.id), pushed);
  await assert.rejects(manifest.validateHead(batch, entry), /missing recorded head/);
  await push(nextBase);
  const nextPushed = git(stackPath, "rev-parse", "HEAD");
  assert.equal(git(owner, "rev-parse", "HEAD"), nextPushed);
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), nextPushed);
  assert.equal(api.pushedShaOf(batch.id, entry.id), nextPushed);
  assert.match(readFileSync(log, "utf8"), new RegExp(`push --force-with-lease=feature:${pushed} origin ${nextPushed}:refs/heads/feature`));
  await manifest.validateHead(batch, entry);
  git(owner, "commit", "--allow-empty", "-qm", "owner advanced again");
  await assert.rejects(push(nextBase), /local head changed/);
  assert.equal(git(origin, "rev-parse", "refs/heads/feature"), nextPushed);
});

// --- T505 S9: awaiting_human_merge on a lone auto_merge gate failure ---

function scriptAutoMergeRefusal(x: Fixture, entryIndex = 0) {
  const entry = x.entries[entryIndex]!;
  x.f.scriptPrMerge({
    result: {
      pr: entry.pr, kind: "backend", url: "", head: `head-${entry.id}`, mergeable: true, merged: false,
      gates: [{ name: "auto_merge", ok: false, detail: "auto_merge is disabled; hand off to a human to merge" }],
    },
    tree: x.trees[entryIndex]!.expected_tree,
  });
}

test("T505 S9 case 1: a solo (claimedMemberCount===1) batch's lone auto_merge failure transitions to awaiting_human_merge, never bounced", async t => {
  const x = fixture(t, 1);
  scriptAutoMergeRefusal(x);
  const result = await run(x);
  assert.deepEqual(result, { kind: "stop", reason: "awaiting_human_merge" },
    "a solo batch's lone auto_merge gate failure must stop as awaiting_human_merge, not bounce");
  assert.equal(x.f.store.mergeQueue.get(x.entries[0]!.id)?.state, "awaiting_human_merge");
});

test("T505 S9 case 2: an open multi-member batch bounces the head with the auto_merge-specific reason and rebases survivors", async t => {
  const x = fixture(t, 3, "green");
  scriptAutoMergeRefusal(x, 0);
  // The removal restack (finishRestack/applySurvivors) applies only the 2 survivors, not the
  // bounced head, so script exactly those 2 applies — each returning that survivor's own
  // original tree — rather than scriptDerivedApplies' one-per-original-member queue, which would
  // misalign by one slot (the fake stack's apply() is a FIFO queue consumed by call order, not by
  // entry identity).
  for (const survivor of x.entries.slice(1)) {
    x.f.scriptStack({ apply: { class: "clean", paths: [], tree: x.trees[x.entries.indexOf(survivor)]!.expected_tree } });
  }
  const result = await run(x);
  assert.notDeepEqual(result, { kind: "stop", reason: "awaiting_human_merge" },
    "a real multi-member batch must never produce awaiting_human_merge");
  const head = x.entries[0]!;
  const survivors = x.entries.slice(1);
  assert.equal(x.f.store.mergeQueue.get(head.id)?.state, "bounced");
  assert.equal(x.f.store.mergeQueue.get(head.id)?.reason,
    "auto_merge was disabled while this batch was open; re-enqueue to integrate solo");
  for (const survivor of survivors) {
    const state = x.f.store.mergeQueue.get(survivor.id)?.state;
    assert.ok(state === "testing" || state === "integrating", `survivor pr ${survivor.pr} must still be integrating, got ${state}`);
  }
  const batch = x.f.store.mergeQueue.batches.readOpen({ id: x.batch.id });
  assert.ok(batch, "the batch must not be stranded with a dangling expected_tree");
  assert.equal(batch!.members.find(m => m.entry_id === head.id), undefined,
    "the bounced head must be absent from the open batch's active members");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(x.f.dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT removed_at FROM merge_queue_batch_members WHERE batch_id = ? AND entry_id = ?").get(batch!.id, head.id) as { removed_at: number | null } | undefined;
    assert.ok(row?.removed_at, "the bounced head's membership row must record removed_at");
  } finally { db.close(); }
  assert.deepEqual(x.f.stackCalls.filter(c => c.op === "apply").map(c => c.entryId), survivors.map(e => e.id),
    "restackSurvivors must apply every survivor, in order, onto the new base");
  assert.deepEqual(batch!.members.map(m => m.entry_id), survivors.map(e => e.id));
  assert.deepEqual(batch!.members.map(m => m.expected_tree), x.trees.slice(1).map(t => t.expected_tree),
    "each survivor's expected_tree is the post-restack tree the scripted apply returned");
});
