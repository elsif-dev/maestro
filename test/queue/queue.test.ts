import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { tempDir } from "../helpers/tmp.ts";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import { UsageError } from "../../src/dispatch/launch.ts";
import { queueDequeue } from "../../src/queue/ops.ts";
import { QueueError, claimNext, dequeueEntry, enqueueEntry, resetActive, transition } from "../../src/queue/queue.ts";
import { canonicalPath } from "../../src/queue/stack.ts";
import { createStackGitBoundary } from "../../src/queue/stack-git.ts";
import { writePr } from "../../src/pr/state.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";

test("S14: a queued non-member dequeue stays the single-entry path", () => {
  const store = tmpStore();
  try { const row = enqueueEntry(store, 1, req(900)); assert.equal(dequeueEntry(store, 2, row.entry.pr).state, "dequeued"); assert.equal(store.mergeQueue.batches.listOpen().length, 0); }
  finally { store.close(); }
});
test("S15: queueDequeue still throws the merging QueueError", () => {
  const store = tmpStore(); const row = enqueueEntry(store, 1, req(901)); claimNext(store, 2);
  transition(store, 3, row.entry.pr, "testing"); transition(store, 4, row.entry.pr, "reviewing"); transition(store, 5, row.entry.pr, "merging");
  try { assert.throws(() => dequeueEntry(store, 6, row.entry.pr), (error: unknown) => error instanceof QueueError && error.code === "merging" && error.message === "merge queue: pr 901 is merging"); }
  finally { store.close(); }
});

test("S14: queueDequeue of a queued non-member does not create a batch", async t => {
  const f = dequeueProject(t);
  const pr = 913;
  f.seed(pr, "queued-branch", f.p.root);
  f.p.store.mergeQueue.insert({ pr, branch: "queued-branch", worktree: f.p.root, report_to: "controller", enqueued_at: 1, state: "queued", updated_at: 1 });
  const result = await queueDequeue(f.ctx, { pr, cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.entry.state, "dequeued");
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 0);
});

test("S4: queueDequeue of the last batch member closes the batch and does not restack", async t => {
  const f = dequeueProject(t);
  const pr = 910;
  f.seed(pr, "solo", f.p.root);
  const entry = f.p.store.mergeQueue.insert({ pr, branch: "solo", worktree: f.p.root, report_to: "controller", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base-tree", entry_ids: [entry.id], at: 2 });
  const result = await queueDequeue(f.ctx, { pr, cwd: f.p.root, bin: f.fake.bin });
  assert.equal(result.entry.state, "dequeued");
  assert.equal(result.entry.reason, undefined);
  assert.equal(f.p.store.mergeQueue.batches.readOpen({ id: batch.id }), undefined, "removing the last member closes the batch");
  assert.equal(f.p.store.mergeQueue.batches.forEntry(entry.id), batch.id);
  assert.equal(f.p.store.mergeQueue.batches.listOpen().length, 0);
});

test("S15: queueDequeue of a merging batch member throws and leaves the batch unchanged", async t => {
  const f = dequeueProject(t);
  const pr = 911;
  f.seed(pr, "merging-branch", f.p.root);
  const entry = f.p.store.mergeQueue.insert({ pr, branch: "merging-branch", worktree: f.p.root, report_to: "controller", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const other = f.p.store.mergeQueue.insert({ pr: 912, branch: "other", worktree: f.p.root, report_to: "controller", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base-tree", entry_ids: [entry.id, other.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.cas(entry.id, { state: "integrating" }, { state: "merging", updated_at: 4 }), true);
  await assert.rejects(queueDequeue(f.ctx, { pr, cwd: f.p.root, bin: f.fake.bin }), (error: unknown) => error instanceof UsageError && error.message === `merge queue: pr ${pr} is merging`);
  assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "merging");
  assert.equal(f.p.store.mergeQueue.get(other.id)?.state, "integrating");
  const open = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.equal(open?.members.some(member => member.entry_id === entry.id), true);
  assert.equal((open as { removal_entry_id?: number } | undefined)?.removal_entry_id, undefined);
});

test("S4: queueDequeue refuses a batch member while an incident is open and writes nothing", async t => {
  const f = dequeueProject(t);
  const pr = 914;
  f.seed(pr, "held", f.p.root);
  const entry = f.p.store.mergeQueue.insert({ pr, branch: "held", worktree: f.p.root, report_to: "controller", enqueued_at: 1, state: "integrating", updated_at: 1 });
  const other = f.p.store.mergeQueue.insert({ pr: 915, branch: "kept", worktree: f.p.root, report_to: "controller", enqueued_at: 2, state: "integrating", updated_at: 2 });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: "base-tree", entry_ids: [entry.id, other.id], at: 3 });
  assert.equal(f.p.store.mergeQueue.batches.recordIncident({
    batchId: batch.id, entryId: entry.id, landedPr: pr, mergeSha: "sha", expectedTree: "tree", actualTree: "other",
    state: "confirmed_mismatch", drain: "stopped", nextStep: "inspect the incident and reconcile main before deciding what to do next", at: 4,
  }), true);
  await assert.rejects(queueDequeue(f.ctx, { pr, cwd: f.p.root, bin: f.fake.bin }), (error: unknown) =>
    error instanceof UsageError && error.message === `merge queue: cannot move pr ${pr} from integrating to dequeued: incident`);
  assert.equal(f.p.store.mergeQueue.get(entry.id)?.state, "integrating");
  const open = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.equal(open?.members.some(member => member.entry_id === entry.id), true);
  assert.equal((open as { removal_entry_id?: number } | undefined)?.removal_entry_id, undefined);
});

test("S4: queueDequeue of an in-flight batch member restacks the survivors", async t => {
  const { f, batch, removed, survivor, trees } = stackedPair(t);
  const result = await queueDequeue(f.ctx, { pr: removed.pr, cwd: removed.path, bin: f.fake.bin });
  assert.equal(result.entry.state, "dequeued");
  assert.equal(result.entry.reason, undefined);
  assert.equal(f.p.store.mergeQueue.batches.forEntry(removed.entry.id), batch.id);
  const open = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.ok(open);
  assert.equal(open.needs_retest, 1);
  assert.equal(open.removal_entry_id, undefined);
  assert.equal(open.qa_class, undefined);
  assert.equal(open.qa_run_id, undefined);
  assert.equal(open.members.some(member => member.entry_id === removed.entry.id), false);
  assert.equal(f.p.store.mergeQueue.get(survivor.entry.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.get(survivor.entry.id)?.reason, `restacked after PR #${removed.pr} removal; new QA required`);
  assert.notEqual(open.members.find(member => member.entry_id === survivor.entry.id)?.expected_tree, trees[1]!.expected_tree);
});

test("S4: queueDequeue leaves the restack pending while a live driver owns the stack", async t => {
  const { f, batch, stackPath, removed, survivor, trees } = stackedPair(t);
  const headBefore = f.git(stackPath, "rev-parse", "HEAD");
  const seen: { pid: number; start: string }[] = [];
  // A stale heartbeat with a confirmed-alive pid is busy, and that process can still be in git.
  f.p.store.mergeQueue.setLock({
    driver_id: "f7-driver", generation: 3, state: "running", run_id: "queue-run",
    heartbeat_at: 1, driver_pid: 4242, driver_start: "start-4242",
  });
  const result = await queueDequeue(f.ctx, { pr: removed.pr, cwd: removed.path, bin: f.fake.bin }, {
    processAlive: async (pid, start) => { seen.push({ pid, start }); return true; },
  });
  assert.deepEqual(seen, [{ pid: 4242, start: "start-4242" }]);
  assert.equal(result.entry.state, "dequeued");
  assert.equal(result.entry.reason, undefined);
  assert.equal(f.git(stackPath, "rev-parse", "HEAD"), headBefore, "dequeue must not check out the driver's stack");
  const open = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.ok(open);
  assert.equal(open.removal_entry_id, removed.entry.id);
  assert.equal(open.needs_retest, 0);
  assert.equal(open.members.some(member => member.entry_id === removed.entry.id), false);
  assert.equal(f.p.store.mergeQueue.get(survivor.entry.id)?.state, "integrating");
  assert.equal(f.p.store.mergeQueue.get(survivor.entry.id)?.reason, undefined);
  assert.equal(open.members.find(member => member.entry_id === survivor.entry.id)?.expected_tree, trees[1]!.expected_tree);
});

test("S4: queueDequeue restacks in-process when the locked driver process is gone", async t => {
  const { f, batch, stackPath, removed, survivor, trees } = stackedPair(t);
  const headBefore = f.git(stackPath, "rev-parse", "HEAD");
  f.p.store.mergeQueue.setLock({
    driver_id: "f7-driver", generation: 3, state: "running", run_id: "queue-run",
    heartbeat_at: Date.now(), driver_pid: 4242, driver_start: "start-4242",
  });
  const result = await queueDequeue(f.ctx, { pr: removed.pr, cwd: removed.path, bin: f.fake.bin }, {
    processAlive: async () => false,
  });
  assert.equal(result.entry.state, "dequeued");
  assert.notEqual(f.git(stackPath, "rev-parse", "HEAD"), headBefore);
  const open = f.p.store.mergeQueue.batches.readOpen({ id: batch.id });
  assert.ok(open);
  assert.equal(open.needs_retest, 1);
  assert.equal(open.removal_entry_id, undefined);
  assert.equal(f.p.store.mergeQueue.get(survivor.entry.id)?.reason, `restacked after PR #${removed.pr} removal; new QA required`);
  assert.notEqual(open.members.find(member => member.entry_id === survivor.entry.id)?.expected_tree, trees[1]!.expected_tree);
});

function stackedPair(t: { after(fn: () => void): void }) {
  const f = dequeueProject(t);
  const baseTree = f.git(f.p.root, "rev-parse", "HEAD^{tree}");
  f.git(f.p.root, "update-ref", "refs/remotes/origin/main", "HEAD");
  f.git(f.p.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const owners = ["f7-dequeue-owner-a", "f7-dequeue-owner-b"].map((branch, index) => {
    const path = join(f.p.root, ".maestro", "worktrees", branch);
    mkdirSync(dirname(path), { recursive: true });
    f.git(f.p.root, "worktree", "add", "-qb", branch, path);
    writeFileSync(join(path, `${branch}.txt`), `${branch}\n`);
    f.git(path, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
    f.git(path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", branch);
    const pr = 920 + index;
    f.seed(pr, branch, path);
    const entry = f.p.store.mergeQueue.insert({
      pr, branch, worktree: path, report_to: "controller", enqueued_at: index + 1, state: "integrating", updated_at: index + 1,
    });
    return { pr, branch, path, entry };
  });
  const batch = f.p.store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: owners.map(owner => owner.entry.id), at: 3 });
  const stackPath = canonicalPath(batch.id, f.p.root);
  const stack = createStackGitBoundary({
    repo: f.p.root, mainRef: "origin/main", currentRun: { id: "dequeue-test", emptySandboxStubs: [] }, env: f.ctx.env,
  });
  t.after(() => { try { stack.removeStack(batch.id, stackPath); } catch { /* the stack was never prepared, or removal already dropped it */ } });
  stack.prepareStack(batch.id, stackPath, baseTree);
  const trees = owners.map(owner => {
    const applied = stack.apply({ id: owner.entry.id, branch: owner.branch, worktree: owner.path }, stackPath);
    assert.equal(applied.class, "clean");
    if (applied.class !== "clean") throw new Error("expected a clean stack apply");
    return { entry_id: owner.entry.id, expected_tree: applied.tree };
  });
  assert.equal(f.p.store.mergeQueue.batches.setStack(batch.id, { stack_worktree: stackPath, base_tree: baseTree, updated_at: 4 }), true);
  assert.equal(f.p.store.mergeQueue.batches.setExpectedTrees(batch.id, trees, 5), true);
  assert.equal(f.p.store.mergeQueue.batches.recordQa(batch.id, {
    qa_class: "green", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: "qa-old", updated_at: 6,
  }), true);
  return { f, batch, stackPath, removed: owners[0]!, survivor: owners[1]!, trees };
}

function dequeueProject(t: { after(fn: () => void): void }) {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(p.root, "branch", "-M", "main");
  const fake = fakeGh(join(p.root, "ghbin"));
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  return {
    p, git, fake, ctx: p.ctx({ env }),
    seed(pr: number, branch: string, worktree: string) {
      writePr(p.store, worktree, { number: pr, url: `https://github.com/o/r/pull/${pr}`, branch, base: "main", rounds: 0, reruns: {} });
      fake.set({ pulls: [...(fake.state().pulls ?? []), { number: pr, head: branch, base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: ["merge-queue", "merge-queue:on-deck"] }] });
    },
  };
}

function tmpStore(): Store {
  return openStore(join(tempDir("maestro-queue-"), "db.sqlite"));
}

function req(pr: number, overrides: Partial<{ branch: string; worktree: string; report_to: string }> = {}) {
  return { pr, branch: overrides.branch ?? `b${pr}`, worktree: overrides.worktree ?? `/w/${pr}`, report_to: overrides.report_to ?? "controller" };
}

test("enqueue creates a queued entry at position 1", () => {
  const store = tmpStore();
  const { entry, created, position } = enqueueEntry(store, 100, req(1));
  assert.equal(created, true);
  assert.equal(entry.pr, 1);
  assert.equal(entry.state, "queued");
  assert.equal(entry.enqueued_at, 100);
  assert.equal(position, 1);
  store.close();
});

test("enqueue of a queued pr is idempotent", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  const second = enqueueEntry(store, 200, req(1));
  assert.equal(second.created, false);
  assert.equal(second.entry.id, first.entry.id);
  assert.equal(second.entry.enqueued_at, 100);
  store.close();
});

test("re-enqueue of a bounced pr keeps enqueued_at and sorts before later entries", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "bounced", { reason: "conflict" });

  const second = enqueueEntry(store, 200, req(2));

  const reenqueued = enqueueEntry(store, 300, req(1));
  assert.equal(reenqueued.created, false);
  assert.equal(reenqueued.entry.id, first.entry.id);
  assert.equal(reenqueued.entry.state, "queued");
  assert.equal(reenqueued.entry.enqueued_at, 100);

  const claimed = claimNext(store, 400);
  assert.equal(claimed?.pr, 1);
  store.close();
});

test("re-enqueue of a bounced pr clears reason and tested_tree", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "testing");
  transition(store, 103, 1, "reviewing", { tested_tree: "tree-abc" });
  transition(store, 104, 1, "bounced", { reason: "review findings" });

  const reenqueued = enqueueEntry(store, 300, req(1));
  assert.equal(reenqueued.entry.reason, undefined);
  assert.equal(reenqueued.entry.tested_tree, undefined);
  store.close();
});

test("enqueue of an active pr is a no-op returning the entry", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  claimNext(store, 101);

  const again = enqueueEntry(store, 200, req(1));
  assert.equal(again.created, false);
  assert.equal(again.entry.id, first.entry.id);
  assert.equal(again.entry.state, "integrating");
  assert.equal(again.entry.enqueued_at, 100);
  store.close();
});

test("#410: re-enqueue of an active pr refreshes only report_to", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "testing");

  const again = enqueueEntry(store, 200, req(1, { worktree: "/w/other", branch: "other", report_to: "controller-6f" }));
  assert.equal(again.created, false);
  assert.equal(again.entry.id, first.entry.id);
  assert.equal(again.entry.state, "testing");
  assert.equal(again.entry.report_to, "controller-6f");
  assert.equal(again.entry.worktree, "/w/1");
  assert.equal(again.entry.branch, "b1");
  assert.equal(again.entry.updated_at, 102);
  store.close();
});

test("transition throws when the entry changed underneath", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);

  const flaky: Store = { ...store, mergeQueue: { ...store.mergeQueue, cas: () => false } };
  assert.throws(() => transition(flaky, 200, 1, "testing"), (err: unknown) => {
    assert.ok(err instanceof QueueError);
    assert.equal(err.code, "illegal_transition");
    return true;
  });
  store.close();
});

test("claimNext returns null when the claiming cas loses a race", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));

  const flaky: Store = { ...store, mergeQueue: { ...store.mergeQueue, cas: () => false } };
  assert.equal(claimNext(flaky, 200), null);
  store.close();
});

test("re-enqueue updates report_to and worktree", () => {
  const store = tmpStore();
  const first = enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "bounced", { reason: "conflict" });

  const reenqueued = enqueueEntry(store, 300, req(1, { worktree: "/w/new", report_to: "new-controller" }));
  assert.equal(reenqueued.entry.id, first.entry.id);
  assert.equal(reenqueued.entry.worktree, "/w/new");
  assert.equal(reenqueued.entry.report_to, "new-controller");
  store.close();
});

test("claimNext returns the oldest queued entry as integrating", () => {
  const store = tmpStore();
  enqueueEntry(store, 200, req(2));
  enqueueEntry(store, 100, req(1));
  const claimed = claimNext(store, 300);
  assert.equal(claimed?.pr, 1);
  assert.equal(claimed?.state, "integrating");
  store.close();
});

test("claimNext returns null while another entry is active", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  enqueueEntry(store, 200, req(2));
  claimNext(store, 300);
  const second = claimNext(store, 400);
  assert.equal(second, null);
  store.close();
});

test("transition rejects an illegal move with code illegal_transition", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  assert.throws(() => transition(store, 200, 1, "merged"), (err: unknown) => {
    assert.ok(err instanceof QueueError);
    assert.equal(err.code, "illegal_transition");
    return true;
  });
  store.close();
});

test("transition records tested_tree and reason", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  const tested = transition(store, 102, 1, "testing");
  assert.equal(tested.state, "testing");
  const reviewing = transition(store, 103, 1, "reviewing", { tested_tree: "tree-abc" });
  assert.equal(reviewing.tested_tree, "tree-abc");
  const bounced = transition(store, 104, 1, "bounced", { reason: "review findings" });
  assert.equal(bounced.state, "bounced");
  assert.equal(bounced.reason, "review findings");
  store.close();
});

test("dequeue refuses while merging with code merging", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  claimNext(store, 101);
  transition(store, 102, 1, "testing");
  transition(store, 103, 1, "reviewing");
  transition(store, 104, 1, "merging");
  assert.throws(() => dequeueEntry(store, 200, 1), (err: unknown) => {
    assert.ok(err instanceof QueueError);
    assert.equal(err.code, "merging");
    return true;
  });
  store.close();
});

test("terminal transitions require their result in the same write", () => {
  const store = tmpStore();
  for (const [pr, state] of [[1, "merged"], [2, "bounced"], [3, "failed"]] as const) {
    enqueueEntry(store, 100 + pr, req(pr));
    claimNext(store, 200 + pr);
    if (state === "merged") {
      transition(store, 300, pr, "reviewing");
      transition(store, 301, pr, "merging");
    }
    assert.throws(() => transition(store, 302, pr, state), QueueError);
    assert.notEqual(store.mergeQueue.open(pr)?.state, state);
    transition(store, 303, pr, state, state === "merged" ? { merge_sha: `sha-${pr}` } : { reason: "checks" });
  }
  store.close();
});

test("resetActive returns active entries to queued with their position kept", () => {
  const store = tmpStore();
  enqueueEntry(store, 100, req(1));
  enqueueEntry(store, 200, req(2));
  claimNext(store, 300);

  const reset = resetActive(store, 400);
  assert.equal(reset.length, 1);
  assert.equal(reset[0]?.pr, 1);
  assert.equal(reset[0]?.state, "queued");
  assert.equal(reset[0]?.enqueued_at, 100);

  const claimed = claimNext(store, 500);
  assert.equal(claimed?.pr, 1);
  store.close();
});
