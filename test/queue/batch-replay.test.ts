import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { BatchMergeDeps, MergeBoundary } from "../../src/queue/boundaries.ts";
import { createHeadManifest } from "../../src/queue/head-manifest.ts";
import { claimBatch, claimNext } from "../../src/queue/queue.ts";
import { buildStack } from "../../src/queue/stack.ts";
import { createStackGitBoundary } from "../../src/queue/stack-git.ts";
import { createFakeDrain } from "../helpers/fake-drain.ts";
import { tempDir } from "../helpers/tmp.ts";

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
