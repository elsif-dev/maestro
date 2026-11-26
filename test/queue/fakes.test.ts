import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { enqueueEntry, claimNext, transition } from "../../src/queue/queue.ts";
import { MERGE_QUEUE_LEASE_PRIORITY } from "../../src/dispatch/launch.ts";
import { tempDir } from "../helpers/tmp.ts";
import type { MergeResult } from "../../src/pr/merge.ts";
import type { Gate } from "../../src/pr/gates.ts";

const checksRed: MergeResult = { mergeable: false, merged: false, kind: "backend", pr: 7, url: "https://github.com/o/r/pull/7", head: "head-sha-7", gates: [{ name: "checks", ok: false, detail: "ci red" } satisfies Gate] };
const mergedOk: MergeResult = { mergeable: true, merged: true, kind: "backend", pr: 7, url: "https://github.com/o/r/pull/7", head: "head-sha-7", gates: [{ name: "checks", ok: true, detail: "green" }, { name: "reviewer", ok: true, detail: "reviewer approved this tree" }], merge_sha: "merge-sha-1" };

const require = createRequire(import.meta.url);
function guard<T>(fn: (hits: string[]) => T): T {
  const hits: string[] = [];
  const child = require("node:child_process");
  const net = require("node:net");
  const dns = require("node:dns");
  const tls = require("node:tls");
  const spy = (object: object, method: string) => mock.method(object, method as never, (() => { hits.push(method); throw Error("guard"); }) as never);
  for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) spy(child, method);
  for (const method of ["connect", "createConnection"]) spy(net, method);
  spy(dns, "lookup");
  spy(tls, "connect");
  if (typeof dns.promises.lookup === "function") spy(dns.promises, "lookup");
  spy(globalThis, "fetch");
  syncBuiltinESMExports();
  const originalEnv = process.env;
  const copy = { ...originalEnv };
  delete copy.GH_TOKEN;
  delete copy.GITHUB_TOKEN;
  copy.PATH = tempDir("maestro-f13-path-");
  process.env = new Proxy(copy, { get(target, key, receiver) { if (key === "GH_TOKEN" || key === "GITHUB_TOKEN") hits.push(String(key)); return Reflect.get(target, key, receiver); } });
  try { return fn(hits); }
  finally { process.env = originalEnv; mock.restoreAll(); syncBuiltinESMExports(); }
}

test("S7 guard catches ESM child process calls", () => {
  guard(hits => { assert.throws(() => execFileSync("true", []), /guard/); assert.deepEqual(hits, ["execFileSync"]); });
});

test("S7 guard catches token reads", () => {
  guard(hits => { assert.equal(process.env.GH_TOKEN, undefined); assert.deepEqual(hits, ["GH_TOKEN"]); });
});

test("S2 classifies structured QA totals and errors", async () => {
  const { classifyQa } = await import("../../src/queue/boundaries.ts");
  assert.deepEqual(classifyQa({ tests_run: 3, failures: 0 }), { class: "green", tests_run: 3, failures: 0, failure_names: [] });
  assert.equal(classifyQa({ tests_run: 3, failures: 0, prose: "1 failed", class: "real_red" }).class, "green");
  assert.deepEqual(classifyQa({ tests_run: 3, failures: 0, failure_names: ["stray"] }), { class: "green", tests_run: 3, failures: 0, failure_names: ["stray"] });
  assert.deepEqual(classifyQa({ tests_run: 4, failures: 2, failure_names: ["a", "b"], prose: "passed", class: "green" }), { class: "real_red", tests_run: 4, failures: 2, failure_names: ["a", "b"] });
  for (const input of [{ tests_run: 4, failures: 2, failure_names: ["only-one"] }, { tests_run: 2, failures: 1 }, { tests_run: 2, failures: 1, failure_names: [""] }]) assert.deepEqual(classifyQa(input), { class: "inconclusive", reason: "name_count" });
  for (const input of [{ failures: 0 }, { tests_run: 1 }, {}]) assert.deepEqual(classifyQa(input), { class: "inconclusive", reason: "missing_totals" });
  for (const tests_run of [-1, 1.5, Infinity, NaN, "3", true]) assert.deepEqual(classifyQa({ tests_run, failures: 0 }), { class: "inconclusive", reason: "invalid_totals" });
  for (const failure_names of ["bad", [1]]) assert.deepEqual(classifyQa({ tests_run: 1, failures: 0, failure_names }), { class: "inconclusive", reason: "invalid_totals" });
  for (const error of ["dispatch", "lease", "sandbox", "timeout"]) {
    assert.deepEqual(classifyQa({ error, tests_run: 2, failures: 0 }), { class: "inconclusive", reason: error });
    assert.deepEqual(classifyQa({ error }), { class: "inconclusive", reason: error });
  }
  assert.deepEqual(classifyQa({ error: "red" }), { class: "inconclusive", reason: "invalid_totals" });
});

test("#329 classifyQa reads null as an absent key", async () => {
  const { classifyQa } = await import("../../src/queue/boundaries.ts");
  assert.deepEqual(classifyQa({ tests_run: 10, failures: 0, error: null }), { class: "green", tests_run: 10, failures: 0, failure_names: [] });
  assert.deepEqual(classifyQa({ tests_run: 10, failures: 0, failure_names: null, error: null }), { class: "green", tests_run: 10, failures: 0, failure_names: [] });
  assert.deepEqual(classifyQa({ tests_run: 4, failures: 1, failure_names: ["a"], error: null }), { class: "real_red", tests_run: 4, failures: 1, failure_names: ["a"] });
  assert.deepEqual(classifyQa({ tests_run: 4, failures: 1, failure_names: null }), { class: "inconclusive", reason: "name_count" });
  assert.deepEqual(classifyQa({ tests_run: null, failures: 0, error: null }), { class: "inconclusive", reason: "missing_totals" });
  assert.deepEqual(classifyQa({ tests_run: null, failures: null, failure_names: null, error: "timeout" }), { class: "inconclusive", reason: "timeout" });
});

test("S6 compares tree ids rather than commit ids", async () => {
  const { compareTrees } = await import("../../src/queue/boundaries.ts");
  assert.deepEqual(compareTrees({ commit: "aaa", tree: "t-same" }, { commit: "bbb", tree: "t-same" }), { match: true, actualTree: "t-same", expectedTree: "t-same" });
  assert.deepEqual(compareTrees({ commit: "aaa", tree: "t-actual" }, { commit: "aaa", tree: "t-expected" }), { match: false, actualTree: "t-actual", expectedTree: "t-expected" });
});

test("S1 logs dispatch arguments and exposes lease priority", async t => {
  const { createFakeDrain, FakeDrainError } = await import("../helpers/fake-drain.ts");
  const d = createFakeDrain();
  t.after(() => d.close());
  assert.deepEqual(d.dispatch({ role: "qa", brief: "b", cwd: "/stack", leasePriority: 1 }), { run_id: "fake-1" });
  assert.deepEqual(d.dispatch({ role: "merge-queue", brief: "b", cwd: "/main" }), { run_id: "fake-2" });
  assert.deepEqual(d.calls[0], { run_id: "fake-1", role: "qa", brief: "b", cwd: "/stack", leasePriority: 1 });
  assert.equal(d.calls[1]?.leasePriority, undefined);
  assert.equal(d.leasePriorityOf("fake-1"), 1);
  assert.deepEqual(d.wait({ ids: ["fake-1"] }), { reports: [{ run_id: "fake-1", role: "qa", status: "done", result: "", qa: { class: "inconclusive", reason: "dispatch" } }], pending: [], questions: [], tasks: [] });
  assert.deepEqual(d.wait({ ids: ["fake-2"] }), { reports: [{ run_id: "fake-2", role: "merge-queue", status: "done", result: "" }], pending: [], questions: [], tasks: [] });
  assert.equal(MERGE_QUEUE_LEASE_PRIORITY, d.leasePriorityOf("fake-1"));
  d.dispatch({ role: "qa", brief: "b", cwd: "/stack", leasePriority: 0 });
  assert.equal(d.calls[2]?.leasePriority, 0);
  assert.throws(() => d.leasePriorityOf("missing"), (e: unknown) => e instanceof FakeDrainError && e.code === "unknown_run");
  assert.throws(() => d.dispatch({ role: "qa", brief: "b", cwd: "/stack", leasePriority: 2 }), (e: unknown) => e instanceof FakeDrainError && e.code === "bad_priority");
  assert.throws(() => d.dispatch({ role: "qa", cwd: "/stack" } as never), (e: unknown) => e instanceof FakeDrainError && e.code === "missing_brief");
  d.dispatch({ role: "qa", brief: "b", cwd: "/stack", leasePriority: 1, test: true, setup: false, label: "batch", tags: { queue_child_of: "parent-1" }, tier: "pool", timeout_min: 30 });
  assert.deepEqual({ test: d.calls[3]?.test, setup: d.calls[3]?.setup, label: d.calls[3]?.label, tags: d.calls[3]?.tags, tier: d.calls[3]?.tier, timeout_min: d.calls[3]?.timeout_min }, { test: true, setup: false, label: "batch", tags: { queue_child_of: "parent-1" }, tier: "pool", timeout_min: 30 });
  assert.equal(d.dispatchCount("qa"), 3); assert.equal(d.dispatchCount("merge-queue"), 1);
});

test("S1 supports held QA, completion, stop, unknown reports and lease waiting", async t => {
  const { createFakeDrain, FakeDrainError } = await import("../helpers/fake-drain.ts");
  const d = createFakeDrain();
  t.after(() => d.close());
  d.scriptQa({ tests_run: 1, failures: 0, pending: true });
  const id = d.dispatch({ role: "qa", brief: "b", cwd: "/stack", leasePriority: 1 }).run_id;
  assert.deepEqual(d.wait({ ids: [id] }), { reports: [], pending: [id], questions: [], tasks: [] });
  assert.deepEqual(d.wait({ ids: ["missing"] }), { reports: [{ run_id: "missing", status: "error", result: "unknown run" }], pending: [], questions: [], tasks: [] });
  assert.equal(d.complete(id), undefined);
  assert.deepEqual(d.wait({ ids: [id] }).reports[0], { run_id: id, role: "qa", status: "done", result: "", qa: { class: "green", tests_run: 1, failures: 0, failure_names: [] } });
  assert.throws(() => d.complete(id), (e: unknown) => e instanceof FakeDrainError && e.code === "unknown_run");
  d.scriptQa({ tests_run: 1, failures: 0, pending: true }); const stopped = d.dispatch({ role: "qa", brief: "b", cwd: "/stack" }).run_id;
  assert.deepEqual(d.stop({ ids: [stopped] }), { stopped: [stopped], unknown: [], already_ended: [], alive: [] });
  assert.deepEqual(d.wait({ ids: [stopped] }).reports[0], { run_id: stopped, role: "qa", status: "stopped", result: "killed: stop" });
  d.scriptQa({ tests_run: 1, failures: 0, pending: true }); const cancelled = d.dispatch({ role: "qa", brief: "b", cwd: "/stack" }).run_id;
  d.stop({ ids: [cancelled], reason: "user cancelled" }); assert.equal(d.wait({ ids: [cancelled] }).reports[0]?.result, "killed: user cancelled");
  assert.deepEqual(d.stop({ ids: ["missing"] }), { stopped: [], unknown: ["missing"], already_ended: [], alive: [] });
  assert.deepEqual(d.stop({ ids: [id] }), { stopped: [], unknown: [], already_ended: [id], alive: [] });
  assert.equal(d.dispatchCount("qa"), 3);
  const lease = createFakeDrain(); t.after(() => lease.close()); lease.scriptQa({ tests_run: 1, failures: 0, waiting_lease: true, lease_position: 2 });
  const leaseId = lease.dispatch({ role: "qa", brief: "b", cwd: "/stack", leasePriority: 1 });
  assert.deepEqual(leaseId, { run_id: "fake-1", status: "waiting_lease", lease_position: 2 });
  assert.deepEqual(lease.wait({ ids: ["fake-1"] }), { reports: [], pending: ["fake-1"], questions: [], tasks: [] });
  lease.complete("fake-1"); assert.equal(lease.wait({ ids: ["fake-1"] }).reports[0]?.status, "done");
});

test("S1 records each PR restack diff input without dispatching", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  d.scriptRestackDiff({ pr: 7, before: "md-before-7", after: "md-before-7" }); d.scriptRestackDiff({ pr: 8, before: "md-before-8", after: "md-after-8" });
  assert.deepEqual(d.restackDiffs, [{ pr: 7, before: "md-before-7", after: "md-before-7" }, { pr: 8, before: "md-before-8", after: "md-after-8" }]);
  assert.equal(d.dispatchCount("qa"), 0); assert.equal(d.dispatchCount("reviewer"), 0);
});

test("S2 injects structured QA results and classifies only when complete", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  d.scriptQa({ tests_run: 3, failures: 0, result: "1 failed", class: "real_red", duration_ms: 18000, setup_duration_ms: 0, diff_paths: ["src/queue/queue.ts"] });
  const id = d.dispatch({ role: "qa", brief: "b", cwd: "/stack", leasePriority: 1 }).run_id;
  assert.deepEqual(d.wait({ ids: [id] }).reports[0], { run_id: id, role: "qa", status: "done", result: "1 failed", qa: { class: "green", tests_run: 3, failures: 0, failure_names: [], duration_ms: 18000, setup_duration_ms: 0, diff_paths: ["src/queue/queue.ts"] } });
  d.scriptQa({ tests_run: 4, failures: 1, failure_names: ["boom"] }); d.dispatch({ role: "qa", brief: "b", cwd: "/stack" }); assert.equal(d.wait({ ids: ["fake-2"] }).reports[0]?.qa?.class, "real_red");
  const empty = d.dispatch({ role: "qa", brief: "b", cwd: "/stack" }); assert.deepEqual(d.wait({ ids: [empty.run_id] }).reports[0]?.qa, { class: "inconclusive", reason: "dispatch" });
  const held = createFakeDrain(); t.after(() => held.close()); held.scriptQa({ tests_run: 4, failures: 1, failure_names: ["boom"], pending: true }); const hid = held.dispatch({ role: "qa", brief: "b", cwd: "/stack" }).run_id;
  assert.deepEqual(held.wait({ ids: [hid] }), { reports: [], pending: [hid], questions: [], tasks: [] }); held.complete(hid); assert.equal(held.wait({ ids: [hid] }).reports[0]?.qa?.class, "real_red"); assert.equal(held.dispatchCount("qa"), 1);
});

test("S3 injects reviewer and merge outcomes under the process guard", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  guard(hits => {
    d.scriptReviewer("verdict: changes\n- rename the helper"); const review = d.dispatch({ role: "reviewer", brief: "b", cwd: "/wt/7", leasePriority: 1 });
    assert.deepEqual(d.wait({ ids: [review.run_id] }).reports[0], { run_id: review.run_id, role: "reviewer", status: "done", result: "verdict: changes\n- rename the helper" });
    d.scriptReviewer("verdict: approve"); const approve = d.dispatch({ role: "reviewer", brief: "b", cwd: "/wt/7" }); assert.equal(d.wait({ ids: [approve.run_id] }).reports[0]?.result, "verdict: approve");
    d.scriptPrMerge({ result: checksRed, ci_wait_ms: 240000 }); assert.deepEqual(d.prMerge(7), checksRed); assert.deepEqual(d.merges.at(-1), { pr: 7, merged: false, ci_wait_ms: 240000 });
    d.scriptPrMerge({ result: mergedOk, tree: "tree-k", ci_wait_ms: 240000 }); assert.deepEqual(d.prMerge(7), mergedOk); assert.deepEqual(d.merges.at(-1), { pr: 7, merged: true, ci_wait_ms: 240000, tree: "tree-k" }); assert.equal(d.currentMain, "tree-k"); assert.equal(d.lastVerifiedTree, "tree-k"); assert.deepEqual(hits, []);
  });
  const missing = createFakeDrain(); t.after(() => missing.close()); missing.scriptPrMerge({ result: mergedOk }); assert.throws(() => missing.prMerge(7), { code: "missing_tree" });
  const wrong = createFakeDrain(); t.after(() => wrong.close()); wrong.scriptPrMerge({ result: mergedOk, tree: "tree-k" }); assert.throws(() => wrong.prMerge(8), { code: "wrong_pr" }); assert.deepEqual(wrong.merges, []); assert.deepEqual(wrong.prMerge(7), mergedOk);
  assert.throws(() => d.dispatch({ role: "reviewer", brief: "b", cwd: "/wt" }), { code: "unscripted" }); assert.throws(() => d.prMerge(7), { code: "unscripted" });
});

test("S4 distinguishes verified merges from external main moves", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  assert.equal(d.currentMain, null); assert.equal(d.lastVerifiedTree, null); assert.equal(d.externalMove, false);
  d.setMain("tree-base"); assert.equal(d.lastVerifiedTree, null); assert.equal(d.currentMain, "tree-base"); assert.equal(d.externalMove, true);
  d.scriptPrMerge({ result: mergedOk, tree: "tree-k" }); const result = d.prMerge(7); assert.equal("tree" in result, false); assert.equal(d.externalMove, false);
  d.moveMain("tree-external"); assert.equal(d.currentMain, "tree-external"); assert.equal(d.lastVerifiedTree, "tree-k"); assert.equal(d.externalMove, true);
  d.scriptPrMerge({ result: { ...mergedOk, merge_sha: "merge-sha-2" }, tree: "tree-k2" }); d.prMerge(7); assert.equal(d.currentMain, "tree-k2"); assert.equal(d.lastVerifiedTree, "tree-k2"); assert.equal(d.externalMove, false);
});

test("S5 close and reopen persists queue state in a file store", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  const queued = enqueueEntry(d.store, 100, { pr: 7, branch: "b7", worktree: "/wt/7", report_to: "controller" });
  claimNext(d.store, 101); const testing = transition(d.store, 102, 7, "testing"); const entry = transition(d.store, 103, 7, "reviewing", { tested_tree: "tree-tested" });
  assert.equal(testing.state, "testing"); const id = queued.entry.id;
  assert.ok(d.dbPath.endsWith("maestro.db")); assert.ok(existsSync(d.dbPath)); assert.equal(join(d.dbPath), d.dbPath);
  const old = d.store; const reopened = d.reopen(); assert.notEqual(reopened, old); assert.throws(() => old.mergeQueue.list({}));
  assert.deepEqual({ id: reopened.mergeQueue.get(id)?.id, pr: reopened.mergeQueue.get(id)?.pr, state: reopened.mergeQueue.get(id)?.state, tested_tree: reopened.mergeQueue.get(id)?.tested_tree }, { id, pr: 7, state: "reviewing", tested_tree: "tree-tested" });
  enqueueEntry(reopened, 104, { pr: 8, branch: "b8", worktree: "/wt/8", report_to: "controller" }); d.reopen();
  assert.equal(d.store.mergeQueue.get(id)?.state, "reviewing"); assert.equal(d.store.mergeQueue.list({}).length, 2); assert.equal(entry.tested_tree, "tree-tested");
});

test("S6 harness comparison delegates under the no-process guard", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  guard(hits => { assert.deepEqual(d.compare({ commit: "aaa", tree: "t-same" }, { commit: "bbb", tree: "t-same" }), { match: true, actualTree: "t-same", expectedTree: "t-same" }); assert.deepEqual(d.compare({ commit: "aaa", tree: "t-actual" }, { commit: "aaa", tree: "t-expected" }), { match: false, actualTree: "t-actual", expectedTree: "t-expected" }); assert.deepEqual(hits, []); });
});

test("S7 guarded harness operations have no process, network or token dependencies", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  guard(hits => {
    d.scriptPrMerge({ result: mergedOk, tree: "tree-k" }); const merged = d.prMerge(7);
    const e = enqueueEntry(d.store, 100, { pr: 7, branch: "b7", worktree: "/wt/7", report_to: "controller" }); claimNext(d.store, 101);
    transition(d.store, 102, 7, "testing"); transition(d.store, 103, 7, "reviewing"); transition(d.store, 104, 7, "merging");
    const terminal = transition(d.store, 105, 7, "merged", { merge_sha: merged.merge_sha }); assert.equal(terminal.state, "merged"); assert.equal(terminal.merge_sha, "merge-sha-1"); assert.equal(e.entry.pr, 7);
    d.compare({ commit: "a", tree: "different" }, { commit: "b", tree: "expected" }); assert.deepEqual(hits, []);
  });
  const boundaries = readFileSync(new URL("../../src/queue/boundaries.ts", import.meta.url), "utf8");
  const harness = readFileSync(new URL("../helpers/fake-drain.ts", import.meta.url), "utf8");
  const source = (await import("../helpers/fake-drain.ts")).createFakeDrain.toString();
  const queueSource = (await import("../helpers/fake-queue.ts")).openQueueFileStore.toString();
  assert.match(boundaries, /import type \{ MergeResult \} from "\.\.\/pr\/merge\.ts"/); assert.match(boundaries, /import type \{ Gate, GateName \} from "\.\.\/pr\/gates\.ts"/);
  const forbidden = /makeProject|child_process|execFile|spawn|GH_TOKEN|GITHUB_TOKEN|process\.env|node:net|node:dns|fetch|(?:from\s+["'][^"']*(?:\.\.\/pr\/|src\/pr\/)|require\s*\(\s*["'][^"']*(?:\.\.\/pr\/|src\/pr\/))/;
  const stripTypes = (text: string) => text.split("\n").filter(line => !/^\s*import\s+type\b/.test(line)).join("\n");
  for (const text of [stripTypes(boundaries), stripTypes(harness), source, queueSource]) assert.doesNotMatch(text, forbidden);
});

test("S8 conflict fixtures remain structured inputs", async t => {
  const { createFakeDrain } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  assert.deepEqual(d.conflict({ class: "clean", paths: [] }), { class: "clean", paths: [] });
  assert.deepEqual(d.conflict({ class: "trivial", paths: ["package-lock.json", "src/store/migrations.ts", "src/queue/labels.ts", "docs/setup.md"] }), { class: "trivial", paths: ["package-lock.json", "src/store/migrations.ts", "src/queue/labels.ts", "docs/setup.md"] });
  assert.deepEqual(d.conflict({ class: "non_trivial", paths: ["src/queue/queue.ts"] }), { class: "non_trivial", paths: ["src/queue/queue.ts"] });
  assert.deepEqual(d.conflict({ class: "non_trivial", paths: ["package-lock.json"] }), { class: "non_trivial", paths: ["package-lock.json"] });
  assert.deepEqual(d.conflict({ class: "trivial", paths: ["src/queue/queue.ts"] }), { class: "trivial", paths: ["src/queue/queue.ts"] });
});

test("S9 restack diff compares injected per-PR ids and rejects missing fixtures", async t => {
  const { createFakeDrain, FakeDrainError } = await import("../helpers/fake-drain.ts"); const d = createFakeDrain(); t.after(() => d.close());
  d.scriptRestackDiff({ pr: 7, before: "md-same", after: "md-same" }); d.scriptRestackDiff({ pr: 8, before: "md-old", after: "md-new" });
  guard(hits => { assert.deepEqual(d.restackDiff(7), { pr: 7, before: "md-same", after: "md-same", changed: false }); assert.deepEqual(d.restackDiff(8), { pr: 8, before: "md-old", after: "md-new", changed: true }); assert.throws(() => d.restackDiff(9), (e: unknown) => e instanceof FakeDrainError && e.code === "unscripted"); assert.deepEqual(hits, []); });
  assert.equal(d.dispatchCount("reviewer"), 0); assert.equal(d.dispatchCount("qa"), 0); assert.deepEqual(d.restackDiffs, [{ pr: 7, before: "md-same", after: "md-same" }, { pr: 8, before: "md-old", after: "md-new" }]);
});
