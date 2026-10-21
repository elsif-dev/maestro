import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prClient } from "../../src/pr/github-pr.ts";
import { fakeGh, type FakeGhState } from "../helpers/fake-gh.ts";

function fixture(t: { after: (fn: () => void) => void }, init?: Partial<FakeGhState>) {
  const dir = mkdtempSync(join(tmpdir(), "github-pr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGh(dir, init);
  const client = prClient({ repo: "o/r", env: { PATH: process.env.PATH ?? "" }, bin: fake.bin });
  return { fake, client };
}

test("create then findOpen returns the same PR", async t => {
  const { client } = fixture(t);
  const created = await client.create({ head: "feat", base: "main", title: "t", body: "b" });
  const found = await client.findOpen("feat");
  assert.equal(found?.number, created.number);
  assert.equal(found?.url, created.url);
  assert.equal(found?.branch, "feat");
  assert.equal(found?.base, "main");
});

test("get reports merged with its merge sha", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 5, head: "feat", base: "main", title: "t", body: "b", state: "closed", merged: true, sha: "abc", mergeSha: "deadbeef" }],
  });
  const pull = await client.get(5);
  assert.equal(pull.merged, true);
  assert.equal(pull.state, "closed");
  assert.equal(pull.mergeSha, "deadbeef");
});

test("get reports a null merge sha when unset", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 6, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "abc" }],
  });
  const pull = await client.get(6);
  assert.equal(pull.mergeSha, null);
});

test("get maps draft and mergeability fields", async t => {
  const { client, fake } = fixture(t, {
    pulls: [{ number: 7, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "abc", draft: true, mergeable: false, mergeable_state: "dirty" }],
  });
  const pull = await client.get(7);
  assert.equal(pull.draft, true);
  assert.equal(pull.mergeable, false);
  assert.equal(pull.mergeableState, "dirty");
  fake.set({ pulls: [{ ...fake.state().pulls![0]!, mergeable: null, mergeable_state: "unknown" }] });
  assert.equal((await client.get(7)).mergeable, null);
});

test("reviewThreads fetches all pages and maps unresolved threads", async t => {
  const { client, fake } = fixture(t, {
    pulls: [{ number: 8, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "abc", threads: [
      { resolved: true, path: "a.ts" }, { resolved: false, path: "b.ts" }, { resolved: true },
    ] }],
  });
  assert.deepEqual(await client.reviewThreads(8), [
    { resolved: true, path: "a.ts", url: "https://github.com/o/r/pull/8#discussion_r1" },
    { resolved: false, path: "b.ts", url: "https://github.com/o/r/pull/8#discussion_r2" },
    { resolved: true, path: null, url: "https://github.com/o/r/pull/8#discussion_r3" },
  ]);
  const calls = fake.calls().filter(c => c.argv.includes("graphql") && c.argv.some(a => a.includes("reviewThreads")));
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.argv.includes("cursor=2"));
});

test("merge sends method and gated sha, then reports the merged PR", async t => {
  const { client, fake } = fixture(t, {
    pulls: [{ number: 9, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "abc" }],
  });
  assert.deepEqual(await client.merge(9, { sha: "abc", method: "merge" }), { sha: "merge-abc" });
  const pull = await client.get(9);
  assert.equal(pull.merged, true);
  assert.equal(pull.state, "closed");
  assert.equal(pull.mergeSha, "merge-abc");
  const call = fake.calls().find(c => c.argv.includes("repos/o/r/pulls/9/merge"));
  assert.ok(call?.argv.includes("PUT"));
  assert.ok(call?.argv.includes("--input"));
  assert.deepEqual(JSON.parse(call!.stdin), { merge_method: "merge", sha: "abc" });
});

test("merge rejects a stale head and an unmergeable PR", async t => {
  const { client, fake } = fixture(t, {
    pulls: [{ number: 10, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "abc" }],
  });
  await assert.rejects(client.merge(10, { sha: "old", method: "merge" }), /409/);
  fake.set({ pulls: [{ ...fake.state().pulls![0]!, mergeable: false }] });
  await assert.rejects(client.merge(10, { sha: "abc", method: "merge" }), /405/);
  assert.equal((await client.get(10)).merged, false);
});

test("checks advances the scripted snapshot", async t => {
  const { client } = fixture(t, {
    checks: {
      abc: [
        [{ name: "ci", status: "in_progress", conclusion: null, details_url: null, html_url: "url", started_at: "t1" }],
        [{ name: "ci", status: "completed", conclusion: "failure", details_url: null, html_url: "url", started_at: "t2" }],
      ],
    },
  });
  const first = await client.checks("abc");
  assert.equal(first[0]?.state, "pending");
  const second = await client.checks("abc");
  assert.equal(second[0]?.state, "fail");
  const third = await client.checks("abc");
  assert.equal(third[0]?.state, "fail");
});

test("checks merges statuses", async t => {
  const { client } = fixture(t, {
    checks: {
      sha: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]],
    },
    statuses: { sha: [{ context: "legacy", state: "error", target_url: null }] },
  });
  const result = await client.checks("sha");
  assert.equal(result.length, 2);
  assert.equal(result.filter(c => c.state === "fail").length, 1);
});

test("fetch checks ignores gh exit code semantics", async t => {
  const { client } = fixture(t, {
    checks: { sha: [[{ name: "ci", status: "queued", conclusion: null, details_url: null, html_url: "u", started_at: "t" }]] },
  });
  const result = await client.checks("sha");
  assert.equal(result[0]?.state, "pending");
});

test("jobLog returns raw text", async t => {
  const { client } = fixture(t, { jobLogs: { "789": "line1\nError: x" } });
  assert.equal(await client.jobLog(789), "line1\nError: x");
});

test("rerunFailed posts", async t => {
  const { fake, client } = fixture(t);
  await client.rerunFailed(456);
  assert.deepEqual(fake.state().reruns, [456]);
});

test("addLabels and removeLabel round-trip through labels", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 12, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "abc", labels: [] }],
  });
  await client.addLabels(12, ["merge-queue", "merge-queue:on-deck"]);
  assert.deepEqual(await client.labels(12), ["merge-queue", "merge-queue:on-deck"]);
  await client.removeLabel(12, "merge-queue:on-deck");
  assert.deepEqual(await client.labels(12), ["merge-queue"]);
});

test("labelledPrs finds open PRs with the merge-queue label", async t => {
  const { client } = fixture(t, {
    pulls: [
      { number: 20, head: "feat-a", base: "main", title: "a", body: "", state: "open", merged: false, sha: "a", labels: ["merge-queue"] },
      { number: 21, head: "feat-b", base: "main", title: "b", body: "", state: "open", merged: false, sha: "b", labels: [] },
      { number: 22, head: "feat-c", base: "main", title: "c", body: "", state: "closed", merged: true, sha: "c", labels: ["merge-queue"] },
    ],
  });
  assert.deepEqual(await client.labelledPrs(), [20]);
});

test("ensureLabel tolerates an existing label", async t => {
  const { client, fake } = fixture(t, { labels: [{ name: "merge-queue", color: "0e8a16", description: "queued" }] });
  await client.ensureLabel("merge-queue", "0e8a16", "queued");
  assert.equal(fake.state().labels.length, 1);
});

test("defaultBranch", async t => {
  const { client } = fixture(t, { defaultBranch: "trunk" });
  assert.equal(await client.defaultBranch(), "trunk");
});

test("commitSha resolves a branch", async t => {
  const { client } = fixture(t, { refs: { main: "deadbeef" } });
  assert.equal(await client.commitSha("main"), "deadbeef");
});
