import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { BatchMergeDeps, MergeBoundary } from "../../src/queue/boundaries.ts";
import { createHeadManifest } from "../../src/queue/head-manifest.ts";
import { queueNext } from "../../src/queue/ops.ts";
import { claimBatch, claimNext } from "../../src/queue/queue.ts";
import { buildStack } from "../../src/queue/stack.ts";
import { createStackGitBoundary } from "../../src/queue/stack-git.ts";
import { SOLO_LABEL } from "../../src/queue/window.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { writePr } from "../../src/pr/state.ts";
import { dirname } from "node:path";

type QueueEntryLike = { id: number; pr: number; worktree: string; branch: string; state: string };
type BatchMember = { pr: number; worktree: string; branch: string };
type QueueNextResult = {
  entry: QueueEntryLike | null;
  batch_id?: string;
  members?: BatchMember[];
  stack_worktree?: string;
  warnings: string[];
};
type QueueNextWithDeps = (
  ctx: unknown,
  o: { session: string; bin?: string },
  deps?: { labels?: (pr: number) => Promise<readonly string[]>; stack?: unknown },
) => Promise<QueueNextResult>;
const queueNextDeps = queueNext as unknown as QueueNextWithDeps;

const durations = { setup: 60_000, qa: 300_000, check: 100_000, merge: 10_000 };
type Schedule = "serial" | "overlap";

async function replay(width: 1 | 4, schedule: Schedule) {
  const f = createFakeDrain();
  let now = 0;
  let setupMs = 0;
  let ciMs = 0;
  const repo = width === 4 ? tempDir("f5-replay-repo-") : undefined;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const gitEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  if (repo) {
    const origin = tempDir("f5-replay-origin-");
    git(origin, "init", "-q", "--bare");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Replay");
    git(repo, "config", "user.email", "replay@example.invalid");
    writeFileSync(join(repo, ".gitignore"), ".maestro/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-qm", "base");
    git(repo, "remote", "add", "origin", origin);
    mkdirSync(join(repo, ".maestro", "worktrees"), { recursive: true });
    f.setMain(git(repo, "rev-parse", "HEAD^{tree}"));
  }
  const entries = Array.from({ length: 8 }, (_, i) => f.store.mergeQueue.insert({
    pr: 701 + i, branch: `b${i}`, worktree: repo ? join(repo, ".maestro", "worktrees", `owner-${i}`) : `/w/${i}`, report_to: "controller",
    enqueued_at: i, state: "queued", updated_at: 0,
  }));
  const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
  try {
    for (let start = 0; start < entries.length; start += width) {
      const members = entries.slice(start, start + width);
      const base = f.mainTree();
      let trees = members.map((entry, i) => ({ entry_id: entry.id, expected_tree: `tree-${start + i + 1}` }));
      if (repo) {
        for (const entry of members) {
          git(repo, "worktree", "add", "-qb", entry.branch, entry.worktree);
          writeFileSync(join(entry.worktree, `change-${entry.id}.txt`), `${entry.pr}\n`);
          git(entry.worktree, "add", ".");
          git(entry.worktree, "commit", "-qm", `change ${entry.pr}`);
          git(entry.worktree, "push", "-q", "origin", `HEAD:refs/heads/${entry.branch}`);
          f.moveRemoteHead(entry.id, git(entry.worktree, "rev-parse", "HEAD"));
        }
      }
      f.scriptQa({ tests_run: 20, failures: 0, setup_duration_ms: durations.setup, duration_ms: durations.qa });
      if (width === 1) {
        const qaRun = f.dispatch({ role: "qa", brief: `replay ${start}`, cwd: members.at(-1)!.worktree, setup: true, test: true });
        const qaReport = f.wait({ ids: [qaRun.run_id] }).reports[0]?.qa;
        assert.equal(qaReport?.class, "green");
        setupMs += qaReport?.setup_duration_ms ?? 0;
        ciMs += durations.check;
        now += (qaReport?.setup_duration_ms ?? 0) + (qaReport?.duration_ms ?? 0) + durations.check;
        const claimed = claimNext(f.store, now, [members[0]!.worktree]);
        assert.equal(claimed?.id, members[0]!.id);
        assert.equal(f.store.mergeQueue.cas(claimed!.id, { state: "integrating" }, { state: "merged", merge_sha: `merge-${claimed!.id}`, updated_at: now }), true);
        f.setMain(trees[0]!.expected_tree);
        now += durations.merge;
        continue;
      }
      const batch = claimBatch(f.store, now, members, base, members.map(e => e.worktree));
      assert.ok(batch, `width-four batch ${start / width + 1} claimed`);
      f.store.mergeQueue.setLock({ heartbeat_at: now, generation: 1, state: "running", run_id: "queue", run_allowlist: members.map(e => e.worktree) });
      const stack = createStackGitBoundary({ repo: repo!, mainRef: "main", currentRun: { id: "queue", emptySandboxStubs: [] } });
      const boundary = { ...stack, sourceHead: (entry: typeof members[number]) => git(entry.worktree, "rev-parse", "HEAD") };
      const built = buildStack(f.store, batch.id, boundary, { run_id: "queue", generation: 1 }, repo!, { now: () => now });
      trees = built.expectedTrees;
      assert.deepEqual(batch.members.map(member => f.store.mergeQueue.batches.sourceShaOf(batch.id, member.entry_id)), members.map(entry => git(entry.worktree, "rev-parse", "HEAD")));
      const manifest = createHeadManifest({ store: f.store, stack: boundary, repo: repo!,
        remoteHead: async pr => f.remoteHeadOf(members.find(entry => entry.pr === pr)!.id)!, clock: { now: () => now }, env: gitEnv });
      const baseCommit = git(repo!, "rev-parse", "HEAD");
      for (const [i, entry] of members.entries()) {
        await manifest.pushAndRecord(built.batch, entry, i + 1, built.path, baseCommit, gitEnv);
        const head = git(entry.worktree, "rev-parse", "HEAD");
        f.moveRemoteHead(entry.id, head);
        f.scriptHeadPush(entry.id, head, trees[i]!.expected_tree, i + 1);
        assert.equal(git(entry.worktree, "rev-parse", "HEAD^{tree}"), trees[i]!.expected_tree);
      }
      assert.deepEqual(f.headPushes.slice(-members.length).map(push => push.entryId), members.map(entry => entry.id));
      const qaRun = f.dispatch({ role: "qa", brief: `replay ${start}`, cwd: built.path, setup: true, test: true });
      const qaReport = f.wait({ ids: [qaRun.run_id] }).reports[0]?.qa;
      assert.equal(qaReport?.class, "green");
      const checkMs = schedule === "overlap" ? durations.check : durations.check * members.length;
      setupMs += qaReport?.setup_duration_ms ?? 0;
      ciMs += checkMs;
      now += (qaReport?.setup_duration_ms ?? 0) + (qaReport?.duration_ms ?? 0);
      now += checkMs;
      assert.equal(f.store.mergeQueue.batches.attachQaRun(batch.id, trees, qaRun.run_id, now), true);
      for (const [i, entry] of members.entries()) {
        assert.equal(f.store.mergeQueue.batches.attachReviewRun(batch.id, entry.id, `review-${entry.id}`, now), true);
        f.scriptPrMerge({ result: { pr: entry.pr, kind: "backend", url: "", head: f.headOf(entry.id)!.sha, mergeable: true, merged: true, gates: [], merge_sha: `merge-${entry.id}` }, tree: trees[i]!.expected_tree });
      }
      assert.equal(f.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: qaRun.run_id, updated_at: now }), true);
      const deps: MergeBoundary & BatchMergeDeps = {
        store: f.store, clock: { now: () => now }, approvalOf: () => true,
        stack: boundary, diff: { patchId: (parentTree, resultTree) => `${parentTree}:${resultTree}` },
        checkoutRoot: repo!, lockIdentity: { run_id: "queue", generation: 1 }, headManifest: manifest,
        mainTree: () => f.mainTree(), prMerge: async member => f.prMerge(member.pr),
      };
      assert.deepEqual(await mergeBatch(batch, deps), { kind: "closed" });
      git(repo!, "reset", "--hard", git(built.path, "rev-parse", "HEAD"));
      now += durations.merge * members.length;
    }
    assert.deepEqual(entries.map(e => f.store.mergeQueue.get(e.id)?.state), Array(8).fill("merged"));
    return { elapsedMs: now, qaDispatches: f.calls.filter(call => call.role === "qa").length, mergesPerHour: 8 * 3_600_000 / now, setupMs, ciMs };
  } finally { f.close(); }
}

test("S11: paired eight-entry replay proves width-four overlap throughput and QA count on a simulated clock", async () => {
  const solo = await replay(1, "serial");
  const batchSerial = await replay(4, "serial");
  const batchOverlap = await replay(4, "overlap");
  assert.equal(solo.qaDispatches, 8);
  assert.equal(solo.setupMs, 480_000);
  assert.equal(solo.ciMs, 800_000);
  assert.equal(batchSerial.qaDispatches, 2);
  assert.equal(batchSerial.setupMs, 120_000);
  assert.equal(batchSerial.ciMs, 800_000);
  assert.equal(batchOverlap.qaDispatches, 2);
  assert.equal(batchOverlap.setupMs, 120_000);
  assert.equal(batchOverlap.ciMs, 200_000);
  assert.equal(solo.elapsedMs, 8 * (durations.setup + durations.qa + durations.check + durations.merge));
  assert.equal(batchSerial.elapsedMs, 2 * (durations.setup + durations.qa + 4 * durations.check + 4 * durations.merge));
  assert.equal(batchOverlap.elapsedMs, 2 * (durations.setup + durations.qa + durations.check + 4 * durations.merge));
  assert.ok(batchOverlap.mergesPerHour >= 3 * solo.mergesPerHour);
  assert.ok(batchSerial.mergesPerHour < 3 * solo.mergesPerHour, "serial checks cannot substitute for overlap");
});

async function queueNextReplay(width: 1 | 4, schedule: Schedule) {
  const f = createFakeDrain();
  const project = makeProject();
  let now = 0;
  let setupMs = 0;
  let ciMs = 0;
  let qaDispatches = 0;
  const repo = tempDir("s17-replay-repo-");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const gitEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const origin = tempDir("s17-replay-origin-");
  git(origin, "init", "-q", "--bare");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Replay");
  git(repo, "config", "user.email", "replay@example.invalid");
  writeFileSync(join(repo, ".gitignore"), ".maestro/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", origin);
  mkdirSync(join(repo, ".maestro", "worktrees"), { recursive: true });
  f.setMain(git(repo, "rev-parse", "HEAD^{tree}"));

  const entries = Array.from({ length: 8 }, (_, i) => f.store.mergeQueue.insert({
    pr: 801 + i, branch: `s17-b${i}`, worktree: join(repo, ".maestro", "worktrees", `s17-owner-${i}`), report_to: "controller",
    enqueued_at: i, state: "queued", updated_at: 0,
  }));
  const fake = fakeGh(join(repo, "ghbin"));
  for (const entry of entries) {
    git(repo, "worktree", "add", "-qb", entry.branch, entry.worktree);
    writeFileSync(join(entry.worktree, `change-${entry.id}.txt`), `${entry.pr}\n`);
    git(entry.worktree, "add", ".");
    git(entry.worktree, "commit", "-qm", `change ${entry.pr}`);
    git(entry.worktree, "push", "-q", "origin", `HEAD:refs/heads/${entry.branch}`);
    f.moveRemoteHead(entry.id, git(entry.worktree, "rev-parse", "HEAD"));
    writePr(f.store, entry.worktree, { number: entry.pr, url: `https://github.com/o/r/pull/${entry.pr}`, branch: entry.branch, base: "main", rounds: 0, reruns: {} });
    fake.set({ pulls: [...(fake.state().pulls ?? []), { number: entry.pr, head: entry.branch, base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }] });
  }
  f.store.mergeQueue.setLock({
    heartbeat_at: now, generation: 1, state: "running", run_id: "s17-session",
    run_allowlist: entries.map(e => e.worktree),
  });
  const baseEnv = project.ctx().env;
  const ctx = project.ctx({ store: f.store, now: () => now, env: { ...baseEnv, PATH: `${dirname(fake.bin)}:${baseEnv.PATH}` } });
  ctx.cfg.issue_tracker = { kind: "github", repo: "o/r" };
  ctx.cfg.merge_queue.batch_size = width;
  const stack = createStackGitBoundary({ repo, mainRef: "main", currentRun: { id: "s17-session", emptySandboxStubs: [] } });
  const boundary = { ...stack, sourceHead: (entry: { worktree: string }) => git(entry.worktree, "rev-parse", "HEAD") };

  const settled = new Set<number>();
  let guard = 0;
  while (settled.size < entries.length) {
    if (++guard > 20) throw new Error("S17 replay did not converge within the claim-loop guard");
    const result = await queueNextDeps(ctx, { session: "s17-session", bin: fake.bin }, { labels: async () => [], stack: boundary });

    if (result.members && result.members.length) {
      const members = result.members.map(m => entries.find(e => e.pr === m.pr)!);
      const numericBatchId = Number(result.batch_id!.replace(/^batch-/, ""));
      const openBatch = f.store.mergeQueue.batches.readOpen({ id: numericBatchId })!;
      const trees = openBatch.members.map(m => ({ entry_id: m.entry_id, expected_tree: m.expected_tree! }));
      const manifest = createHeadManifest({
        store: f.store, stack: boundary, repo,
        remoteHead: async pr => f.remoteHeadOf(members.find(entry => entry.pr === pr)!.id)!,
        clock: { now: () => now }, env: gitEnv,
      });
      const baseCommit = git(repo, "rev-parse", "HEAD");
      for (const [i, entry] of members.entries()) {
        await manifest.pushAndRecord(openBatch, entry, i + 1, result.stack_worktree!, baseCommit, gitEnv);
        const head = git(entry.worktree, "rev-parse", "HEAD");
        f.moveRemoteHead(entry.id, head);
        f.scriptHeadPush(entry.id, head, trees[i]!.expected_tree, i + 1);
      }
      f.scriptQa({ tests_run: 20, failures: 0, setup_duration_ms: durations.setup, duration_ms: durations.qa, diff_paths: ["package-lock.json"] });
      const qaRun = f.dispatch({ role: "qa", brief: "s17 batch", cwd: result.stack_worktree!, setup: true, test: true });
      qaDispatches++;
      const qaReport = f.wait({ ids: [qaRun.run_id] }).reports[0]?.qa;
      assert.equal(qaReport?.class, "green");
      const checkMs = schedule === "overlap" ? durations.check : durations.check * members.length;
      setupMs += qaReport?.setup_duration_ms ?? 0;
      ciMs += checkMs;
      now += (qaReport?.setup_duration_ms ?? 0) + (qaReport?.duration_ms ?? 0) + checkMs;
      assert.equal(f.store.mergeQueue.batches.attachQaRun(numericBatchId, trees, qaRun.run_id, now), true);
      for (const [i, entry] of members.entries()) {
        assert.equal(f.store.mergeQueue.batches.attachReviewRun(numericBatchId, entry.id, `review-${entry.id}`, now), true);
        f.scriptPrMerge({
          result: { pr: entry.pr, kind: "backend", url: "", head: f.headOf(entry.id)!.sha, mergeable: true, merged: true, gates: [], merge_sha: `merge-${entry.id}` },
          tree: trees[i]!.expected_tree,
        });
      }
      assert.equal(f.store.mergeQueue.batches.recordQa(numericBatchId, {
        qa_class: "green", tested_tree: trees.at(-1)!.expected_tree, qa_run_id: qaRun.run_id, updated_at: now,
      }), true);
      const { mergeBatch } = await import("../../src/queue/batch-merge.ts");
      const deps: MergeBoundary & BatchMergeDeps = {
        store: f.store, clock: { now: () => now }, approvalOf: () => true,
        stack: boundary, diff: { patchId: (parentTree, resultTree) => `${parentTree}:${resultTree}` },
        checkoutRoot: repo, lockIdentity: { run_id: "s17-session", generation: 1 }, headManifest: manifest,
        mainTree: () => f.mainTree(), prMerge: async member => f.prMerge(member.pr),
      };
      assert.deepEqual(await mergeBatch(openBatch, deps), { kind: "closed" });
      for (const entry of members) settled.add(entry.id);
      git(repo, "reset", "--hard", git(result.stack_worktree!, "rev-parse", "HEAD"));
      now += durations.merge * members.length;
      continue;
    }

    if (!result.entry) throw new Error("S17 replay: queueNext returned neither an entry nor a batch");
    const claimed = result.entry;
    f.scriptQa({ tests_run: 20, failures: 0, setup_duration_ms: durations.setup, duration_ms: durations.qa, diff_paths: ["package-lock.json"] });
    const qaRun = f.dispatch({ role: "qa", brief: "s17 solo", cwd: claimed.worktree, setup: true, test: true });
    qaDispatches++;
    const qaReport = f.wait({ ids: [qaRun.run_id] }).reports[0]?.qa;
    assert.equal(qaReport?.class, "green");
    setupMs += qaReport?.setup_duration_ms ?? 0;
    ciMs += durations.check;
    now += (qaReport?.setup_duration_ms ?? 0) + (qaReport?.duration_ms ?? 0) + durations.check;
    assert.equal(f.store.mergeQueue.cas(claimed.id, { state: "integrating" }, { state: "merged", merge_sha: `merge-${claimed.id}`, updated_at: now }), true);
    settled.add(claimed.id);
    now += durations.merge;
  }

  f.close();
  return { elapsedMs: now, qaDispatches, mergesPerHour: 8 * 3_600_000 / now, setupMs, ciMs };
}

test("S17: queueNext-driven eight-entry replay claims batches and meets the overlap throughput gate", async () => {
  const solo = await queueNextReplay(1, "serial");
  const batchSerial = await queueNextReplay(4, "serial");
  const batchOverlap = await queueNextReplay(4, "overlap");

  assert.equal(solo.qaDispatches, 8);
  assert.equal(batchSerial.qaDispatches, 2);
  assert.equal(batchOverlap.qaDispatches, 2);
  assert.ok(batchOverlap.mergesPerHour >= 3 * solo.mergesPerHour, "overlap must clear the 3x gate over solo");
  assert.ok(batchSerial.mergesPerHour < 3 * solo.mergesPerHour, "serial checks cannot substitute for overlap");
});

function s18Fixture(entryCount: 1 | 2) {
  const f = createFakeDrain();
  const project = makeProject();
  const repo = tempDir("s18-repo-");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Replay");
  git(repo, "config", "user.email", "replay@example.invalid");
  writeFileSync(join(repo, ".gitignore"), ".maestro/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-qm", "base");
  mkdirSync(join(repo, ".maestro", "worktrees"), { recursive: true });
  const fake = fakeGh(join(repo, "ghbin"));
  const entries = Array.from({ length: entryCount }, (_, i) => {
    const worktree = join(repo, ".maestro", "worktrees", `s18-owner-${i}`);
    const branch = `s18-b${i}`;
    git(repo, "worktree", "add", "-qb", branch, worktree);
    const entry = f.store.mergeQueue.insert({
      pr: 901 + i, branch, worktree, report_to: "controller", enqueued_at: i + 1, state: "queued", updated_at: 0,
    });
    writePr(f.store, worktree, { number: entry.pr, url: `https://github.com/o/r/pull/${entry.pr}`, branch, base: "main", rounds: 0, reruns: {} });
    fake.set({ pulls: [...(fake.state().pulls ?? []), { number: entry.pr, head: branch, base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }] });
    return entry;
  });
  f.store.mergeQueue.setLock({
    heartbeat_at: 0, generation: 1, state: "running", run_id: "s18-session", run_allowlist: entries.map(e => e.worktree),
  });
  const baseEnv = project.ctx().env;
  const ctx = project.ctx({ store: f.store, now: () => 0, env: { ...baseEnv, PATH: `${dirname(fake.bin)}:${baseEnv.PATH}` } });
  ctx.cfg.issue_tracker = { kind: "github", repo: "o/r" };
  ctx.cfg.merge_queue.batch_size = 4;
  return { f, entries, ctx, fake };
}

test("S18: a depth-1 queue stays on the solo sequence through queueNext", async () => {
  const { f, entries, ctx, fake } = s18Fixture(1);
  const entry = entries[0]!;
  let labelCalls = 0;
  const result = await queueNextDeps(ctx, { session: "s18-session", bin: fake.bin }, { labels: async () => { labelCalls++; return []; } });

  assert.equal(result.entry?.id, entry.id);
  assert.equal("members" in result, false);
  assert.equal(result.batch_id, undefined);
  assert.equal(result.stack_worktree, undefined);

  f.scriptQa({ tests_run: 5, failures: 0 });
  f.scriptReviewer("verdict: approve");
  const qaRun = f.dispatch({ role: "qa", brief: "s18 solo qa", cwd: entry.worktree, setup: false, test: true });
  const reviewRun = f.dispatch({ role: "reviewer", brief: "s18 solo review", cwd: entry.worktree });
  const [qaReport] = f.wait({ ids: [qaRun.run_id] }).reports;
  assert.equal(qaReport?.qa?.class, "green");
  f.scriptPrMerge({ result: { pr: entry.pr, kind: "backend", url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: "merge-solo" }, tree: "solo-tree" });
  const merged = await f.prMerge(entry.pr);
  assert.equal(merged.merged, true);
  assert.equal(reviewRun.run_id.length > 0, true);
  f.close();
});

test("S18: a solo-labelled head stays on the solo sequence and the queue reads labels for it", async () => {
  const { f, entries, ctx, fake } = s18Fixture(2);
  const [head, behind] = entries as [typeof entries[number], typeof entries[number]];
  const labelCallsFor: number[] = [];
  const result = await queueNextDeps(ctx, { session: "s18-session", bin: fake.bin }, {
    labels: async pr => { labelCallsFor.push(pr); return pr === head.pr ? [SOLO_LABEL] : []; },
  });

  assert.equal(result.entry?.id, head.id);
  assert.equal("members" in result, false);
  assert.equal(f.store.mergeQueue.get(behind.id)?.state, "queued");
  assert.ok(labelCallsFor.includes(head.pr), "queueNext must read the injected labels for the solo-head claim");
  f.close();
});
