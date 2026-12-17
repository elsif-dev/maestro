import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { procStart } from "../../src/runner/procs.ts";
import { test } from "node:test";
import { createServer } from "../../src/mcp/tools.ts";
import { writePr } from "../../src/pr/state.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { CONFIG, commitInit, makeProject, type Project } from "../helpers/project.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

type Out = { code: number | null; stdout: string; stderr: string; json: any };

function maestro(p: Project, args: string[], o: { env?: Record<string, string>; cwd?: string } = {}): Promise<Out> {
  return new Promise((resolve, reject) => {
    const env = { ...p.ctx().env, ...o.env };
    const c = spawn(process.execPath, [MAIN, ...args], { cwd: o.cwd ?? p.root, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("error", reject);
    c.on("close", (code) => {
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code, stdout, stderr, json });
    });
    c.stdin.end("");
  });
}

test("queue status --json prints entries in order", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), {
    pulls: [{ number: 1, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }],
  });
  writePr(p.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: "main", rounds: 0, reruns: {} });
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const enqueued = await maestro(p, ["queue", "enqueue", "--report-to", "controller"], { env });
  assert.equal(enqueued.code, 0, enqueued.stderr);
  const status = await maestro(p, ["queue", "status", "--json"], { env });
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.json.entries.length, 1);
  assert.equal(status.json.entries[0].pr, 1);
  assert.equal(status.json.entries[0].state, "queued");
  assert.equal(status.json.lock, null);
  assert.equal(status.json.driver.state, "dead");
});

test("queue status without --json prints driver health before entries", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), {
    pulls: [{ number: 2, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }],
  });
  writePr(p.store, p.root, { number: 2, url: "https://github.com/o/r/pull/2", branch: "main", base: "main", rounds: 0, reruns: {} });
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  await maestro(p, ["queue", "enqueue", "--report-to", "controller"], { env });
  const status = await maestro(p, ["queue", "status"], { env });
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /^driver: dead \(no driver\); fix the cause, then run merge_queue_resume \(maestro queue resume\)\n/);
  assert.match(status.stdout, /#2 queued/);
  assert.match(status.stdout, /batch_id=projected-/);
  assert.match(status.stdout, /position=1  eta_s=1080 \(~18m\)\n$/);
});

test("S4: queue CLI subcommands print the disabled+next_step result, text and --json, when features.merge_queue is false", async t => {
  const p = makeProject(CONFIG + "features: {merge_queue: false}\nissue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), {
    pulls: [{ number: 1, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }],
  });
  writePr(p.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: "main", rounds: 0, reruns: {} });
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };

  const enqueueJson = await maestro(p, ["queue", "enqueue", "--report-to", "controller", "--json"], { env });
  assert.equal(enqueueJson.code, 0, enqueueJson.stderr);
  assert.equal(enqueueJson.json?.disabled, true, JSON.stringify(enqueueJson.json));
  assert.equal(typeof enqueueJson.json?.next_step, "string");

  const statusJson = await maestro(p, ["queue", "status", "--json"], { env });
  assert.equal(statusJson.code, 0, statusJson.stderr);
  assert.equal(statusJson.json?.driver?.state, "disabled", JSON.stringify(statusJson.json));
  assert.equal(typeof statusJson.json?.driver?.next_step, "string");
  const statusText = await maestro(p, ["queue", "status"], { env });
  assert.equal(statusText.code, 0, statusText.stderr);
  assert.match(statusText.stdout, /^driver: disabled/);

  const resumeJson = await maestro(p, ["queue", "resume", "--json"], { env });
  assert.equal(resumeJson.code, 0, resumeJson.stderr);
  assert.equal(resumeJson.json?.disabled, true, JSON.stringify(resumeJson.json));
  assert.equal(typeof resumeJson.json?.next_step, "string");

  const waitJson = await maestro(p, ["queue", "wait", "--pr", "1", "--json"], { env });
  assert.equal(waitJson.code, 0, waitJson.stderr);
  assert.equal(waitJson.json?.disabled, true, JSON.stringify(waitJson.json));
  assert.equal(typeof waitJson.json?.next_step, "string");

  const dequeueJson = await maestro(p, ["queue", "dequeue", "--pr", "1"], { env });
  assert.equal(dequeueJson.code, 0, dequeueJson.stderr);
  assert.equal(dequeueJson.json?.disabled, true, JSON.stringify(dequeueJson.json));
  assert.equal(typeof dequeueJson.json?.next_step, "string");
});

test("F5 S6: CLI mismatch block preserves full 40/64-character tree and SHA identifiers", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const sha = "1b2c3d4e5f60718293a4b5c6d7e8f90123456789";
  const expected = "8a3f9c20d14b672e9f0c31a86bd47210c5e83f61";
  const sha256Tree = "0123456789abcdef".repeat(4);
  const a = p.store.mergeQueue.insert({ pr: 482, branch: "a", worktree: "/a", report_to: "o", enqueued_at: 1, state: "merged", merge_sha: sha, updated_at: 1 });
  const b = p.store.mergeQueue.insert({ pr: 483, branch: "b", worktree: "/b", report_to: "o", enqueued_at: 2, state: "failed", reason: `batch stopped after tree mismatch; expected_tree=${expected}; actual_tree=${sha256Tree}`, updated_at: 2 });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 3 });
  const api = p.store.mergeQueue.batches as typeof p.store.mergeQueue.batches & { recordIncident(input: { batchId: number; entryId: number; landedPr: number; mergeSha: string; expectedTree: string; actualTree: string; state: "confirmed_mismatch"; drain: "stopped"; nextStep: string; at: number }): boolean };
  assert.equal(api.recordIncident({ batchId: batch.id, entryId: a.id, landedPr: a.pr, mergeSha: sha, expectedTree: expected, actualTree: sha256Tree, state: "confirmed_mismatch", drain: "stopped", nextStep: "inspect the incident and reconcile main before deciding what to do next.", at: 4 }), true);
  const shown = await maestro(p, ["queue", "status"]);
  const json = await maestro(p, ["queue", "status", "--json"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(json.code, 0, json.stderr);
  assert.match(shown.stdout, new RegExp(`TREE MISMATCH: batch=batch-${batch.id} landed_pr=482 merge_sha=${sha}`));
  assert.match(shown.stdout, new RegExp(`expected_tree=${expected}`));
  assert.match(shown.stdout, new RegExp(`actual_tree=${sha256Tree}`));
  assert.match(shown.stdout, /DRAIN STOPPED: no further merges or automatic restack\./);
  assert.match(shown.stdout, /NEXT STEP: inspect the incident and reconcile main before deciding what to do next\./);
  assert.equal(json.json.incident.expected_tree, expected);
  assert.equal(json.json.incident.actual_tree, sha256Tree);
  assert.equal(json.json.entries[0].batch_id, `batch-${batch.id}`);
  assert.equal(json.json.entries[1].batch_id, `batch-${batch.id}`);
});

test("F5 S12: CLI green progress prints batch id and member index", async t => {
  const p = makeProject(); t.after(() => p.store.close());
  const entries = ["merged", "merging", "queued", "queued"].map((state, i) => p.store.mergeQueue.insert({
    pr: 481 + i, branch: `b${i}`, worktree: `/w/${i}`, report_to: "o", enqueued_at: i + 1,
    state: state as "merged" | "merging" | "queued", ...(i === 0 ? { merge_sha: "7aa1e31f0478c921df9673645530b513b7ecb8a1" } : {}), updated_at: i + 1,
  }));
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: entries.map(e => e.id), at: 5 });
  const shown = await maestro(p, ["queue", "status"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, new RegExp(`#481 merged: merge_sha=7aa1e31f0478c921df9673645530b513b7ecb8a1\\s+batch_id=batch-${batch.id}`));
  assert.match(shown.stdout, new RegExp(`#482 merging\\s+batch_id=batch-${batch.id}\\s+\\(2 of 4\\)`));
  const mergedLine = shown.stdout.split("\n").find(line => line.startsWith("#481 "));
  assert.ok(mergedLine);
  assert.doesNotMatch(mergedLine, /position=/);
  assert.doesNotMatch(mergedLine, /eta_s=/);
});

test("queue status exposes a retained idle lock without calling it a live driver", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  commitInit(p.root);
  p.store.mergeQueue.setLock({ heartbeat_at: Date.now(), state: "legacy", generation: 4,
    pane_ref: { pane: "retained" }, driver_pid: 41, driver_start: "start-41" });
  const result = await maestro(p, ["queue", "status", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.lock.state, "legacy");
  assert.equal(result.json.lock.driver_id, undefined);
  const text = await maestro(p, ["queue", "status"]);
  assert.equal(text.code, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /driver.*running/i);
});

test("queue enqueue requires a PR for the worktree", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"));
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const out = await maestro(p, ["queue", "enqueue", "--report-to", "controller"], { env });
  assert.equal(out.code, 2);
  assert.match(out.stderr, /no PR for this worktree/);
});

test("S32: no-mux enqueue offers foreground resume and its result is readable by queue wait", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), {
    pulls: [{ number: 32, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }],
  });
  const owner = join(p.root, ".maestro", "worktrees", "owner-32");
  mkdirSync(dirname(owner), { recursive: true });
  execFileSync("git", ["-C", p.root, "worktree", "add", "-q", "-b", "owner-32", owner]);
  writePr(p.store, owner, { number: 32, url: "https://github.com/o/r/pull/32", branch: "owner-32", base: "main", rounds: 0, reruns: {} });
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const enqueued = await maestro(p, ["queue", "enqueue", "--report-to", "controller"], { env, cwd: owner });
  assert.equal(enqueued.code, 0, enqueued.stderr);
  assert.match(enqueued.stdout, /maestro queue resume --foreground/);
  assert.equal(p.store.mergeQueue.lock(), undefined);
  const resumed = await maestro(p, ["queue", "resume", "--foreground", "--json"], { env });
  assert.equal(resumed.code, 0, resumed.stderr);
  const result = await maestro(p, ["queue", "wait", "--pr", "32", "--for", "0", "--json"], { env });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.pr, 32);
  // The fake Claude exits without a queue update. Durable terminal outcomes are covered by S29.
  assert.equal(result.json.pending, true);
  assert.ok(p.calls("claude").length >= 1);
  assert.ok(existsSync(resumed.json.log_path));
});

test("S43: queue status and resume expose driver identity, generation, recovery, and selected host", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  commitInit(p.root);
  p.store.mergeQueue.setLock({
    heartbeat_at: Date.now(),
    generation: 3,
    state: "running",
    driver_id: "driver-abc",
    driver_pid: process.pid,
    driver_start: procStart(process.pid),
    run_id: "run-xyz",
  } as any);
  p.store.mergeQueue.insert({
    pr: 43, branch: "feature", worktree: `${p.root}/.maestro/worktrees/feature`, report_to: "owner",
    enqueued_at: Date.now(), updated_at: Date.now(), state: "merged", merge_sha: "sha-43",
  } as any);
  const status = await maestro(p, ["queue", "status", "--json"]);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.json.lock.generation, 3);
  assert.equal(status.json.lock.driver_id, "driver-abc");
  assert.equal(status.json.lock.run_id, "run-xyz");
  assert.equal(status.json.entries[0].merge_sha, "sha-43");
  const resumed = await maestro(p, ["queue", "resume", "--json"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.json.generation, 3);
  assert.equal(resumed.json.driver_id, "driver-abc");
  assert.equal(resumed.json.run_id, "run-xyz");
  assert.ok("recovered" in resumed.json);
  assert.equal(resumed.json.pane_ref, undefined);
});

test("S33: CLI help documents queue resume, wait, and foreground manual operation", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const help = await maestro(p, ["--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /queue resume/);
  assert.match(help.stdout, /--foreground/);
  assert.match(help.stdout, /queue wait/);
  assert.match(help.stdout, /merge_queue_wait/);
});

test("F1 S9 qa JSON is classified and the session is forwarded", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n"); t.after(() => p.store.close()); commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin")); const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const entry = p.store.mergeQueue.insert({ pr: 201, branch: "b201", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  writePr(p.store, p.root, { number: 201, url: "https://github.com/o/r/pull/201", branch: "b201", base: "main", rounds: 0, reruns: {} });
  p.store.mergeQueue.setLock({ heartbeat_at: Date.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session", run_allowlist: [p.root] });
  const out = await maestro(p, ["queue", "update", "--pr", "201", "--session", "queue-session", "--base-tree", "base-1", "--qa", '{"tests_run":1,"failures":0}'], { env });
  assert.equal(out.code, 0, out.stderr); assert.equal(p.store.mergeQueue.get(entry.id)?.state, "testing");
  const batch = p.store.mergeQueue.batches.readOpen({ entry_id: entry.id }); assert.equal(batch?.qa_class, "green"); assert.equal(batch?.base_tree, "base-1");
});

test("F1 S9 invalid totals classify as inconclusive", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n"); t.after(() => p.store.close()); commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin")); const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const entry = p.store.mergeQueue.insert({ pr: 202, branch: "b202", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  writePr(p.store, p.root, { number: 202, url: "https://github.com/o/r/pull/202", branch: "b202", base: "main", rounds: 0, reruns: {} });
  p.store.mergeQueue.setLock({ heartbeat_at: Date.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session", run_allowlist: [p.root] });
  const out = await maestro(p, ["queue", "update", "--pr", "202", "--session", "queue-session", "--base-tree", "base-1", "--qa", '{"tests_run":1,"failures":1.5}'], { env });
  assert.equal(out.code, 0, out.stderr); assert.equal(p.store.mergeQueue.get(entry.id)?.state, "failed"); assert.equal(p.store.mergeQueue.get(entry.id)?.reason, "invalid_totals");
  assert.equal(p.store.mergeQueue.batches.readOpen({ entry_id: entry.id })?.qa_class, "inconclusive");
});

test("F1 S9 malformed qa is a usage error", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n"); t.after(() => p.store.close()); commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin")); const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const entry = p.store.mergeQueue.insert({ pr: 203, branch: "b203", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  writePr(p.store, p.root, { number: 203, url: "https://github.com/o/r/pull/203", branch: "b203", base: "main", rounds: 0, reruns: {} });
  p.store.mergeQueue.setLock({ heartbeat_at: Date.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session", run_allowlist: [p.root] });
  for (const [arg, pattern] of [["{", /not valid JSON/], ["[1]", /must be a JSON object/], ['"no"', /must be a JSON object/], ['{"tests_run":1,"failures":1,"failure_names":["a"],"class":"green"}', /unknown key/]] as const) {
    const bad = await maestro(p, ["queue", "update", "--pr", "203", "--session", "queue-session", "--base-tree", "base-1", "--qa", arg], { env });
    assert.equal(bad.code, 2); assert.match(bad.stderr, pattern);
  }
  assert.equal(p.store.mergeQueue.get(entry.id)?.state, "testing"); assert.equal(p.store.mergeQueue.batches.readOpen({ entry_id: entry.id }), undefined);
});

test("F1 S9 omitted session fails closed", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n"); t.after(() => p.store.close()); commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin")); const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const entry = p.store.mergeQueue.insert({ pr: 206, branch: "b206", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  writePr(p.store, p.root, { number: 206, url: "https://github.com/o/r/pull/206", branch: "b206", base: "main", rounds: 0, reruns: {} });
  p.store.mergeQueue.setLock({ heartbeat_at: Date.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session", run_allowlist: [p.root] });
  const out = await maestro(p, ["queue", "update", "--pr", "206", "--base-tree", "base-1", "--qa", '{"tests_run":1,"failures":0}'], { env });
  assert.equal(out.code, 2); assert.match(out.stderr, /stale_queue_run/);
  assert.equal(p.store.mergeQueue.get(entry.id)?.state, "testing"); assert.equal(p.store.mergeQueue.batches.readOpen({ entry_id: entry.id }), undefined);
});

test("F1 S9 update without qa or session fails closed", async t => {
  const p = makeProject(); t.after(() => p.store.close()); commitInit(p.root);
  const entry = p.store.mergeQueue.insert({ pr: 204, branch: "b204", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  const out = await maestro(p, ["queue", "update", "--pr", "204", "--state", "reviewing"]);
  assert.equal(out.code, 2); assert.match(out.stderr, /stale_queue_run/); assert.equal(p.store.mergeQueue.get(entry.id)?.state, "testing");
});

test("F1 S9 non-qa update with session reaches the transition", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n"); t.after(() => p.store.close()); commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin")); const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const entry = p.store.mergeQueue.insert({ pr: 205, branch: "b205", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "testing", updated_at: 1 });
  writePr(p.store, p.root, { number: 205, url: "https://github.com/o/r/pull/205", branch: "b205", base: "main", rounds: 0, reruns: {} });
  p.store.mergeQueue.setLock({ heartbeat_at: Date.now(), generation: 1, state: "running", driver_id: "driver", run_id: "queue-session", run_allowlist: [p.root] });
  const out = await maestro(p, ["queue", "update", "--pr", "205", "--state", "reviewing", "--session", "queue-session"], { env });
  assert.equal(out.code, 0, out.stderr); assert.equal(p.store.mergeQueue.get(entry.id)?.state, "reviewing");
});

const MERGED_SHA = "7aa1e31f0478c921df9673645530b513b7ecb8a1";
const DEAD_DRIVER = "driver: dead (no driver); fix the cause, then run merge_queue_resume (maestro queue resume)";

function runningLock(p: Project): void {
  p.store.mergeQueue.setLock({ heartbeat_at: Date.now(), generation: 4, state: "running", driver_id: "driver", run_id: "queue-session" });
}

function insertQueued(p: Project, pr: number, state: "queued" | "merging" | "merged", at: number, mergeSha?: string) {
  return p.store.mergeQueue.insert({
    pr, branch: `feat-${pr}`, worktree: `/work/pr-${pr}`, report_to: "controller",
    enqueued_at: at, state, updated_at: at, ...(mergeSha ? { merge_sha: mergeSha } : {}),
  });
}

function classedDuration(p: Project, pr: number, claimedAt: number, durationMs: number): number {
  const entry = p.store.mergeQueue.insert({
    pr, branch: `hist-${pr}`, worktree: `/w/${pr}`, report_to: "o", enqueued_at: claimedAt, state: "merged",
    merge_sha: `sha-${pr}`, updated_at: claimedAt,
  });
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: claimedAt });
  assert.equal(p.store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", qa_run_id: `qa-${pr}`, updated_at: claimedAt + 1 }), true);
  assert.equal(p.store.mergeQueue.batches.closeTerminal(batch.id, claimedAt + durationMs), true);
  return entry.id;
}

function hideQueueRows(p: Project, entryIds: readonly number[]): void {
  const db = new DatabaseSync(join(p.root, ".maestro", "maestro.db"));
  const members = db.prepare("DELETE FROM merge_queue_batch_members WHERE entry_id = ?");
  const rows = db.prepare("DELETE FROM merge_queue WHERE id = ?");
  for (const id of entryIds) {
    members.run(id);
    rows.run(id);
  }
  db.close();
}

function classedSamples(p: Project): number[] {
  const db = new DatabaseSync(join(p.root, ".maestro", "maestro.db"), { readOnly: true });
  const rows = db.prepare(`SELECT duration_ms FROM merge_queue_batches
    WHERE state = 'closed' AND duration_ms IS NOT NULL AND duration_ms >= 0 AND qa_class IS NOT NULL
    ORDER BY closed_at DESC, id DESC`).all() as { duration_ms: number }[];
  db.close();
  return rows.map(row => Number(row.duration_ms));
}

function depth1(t: { after(fn: () => void): void }, config = CONFIG) {
  const p = makeProject(config);
  t.after(() => p.store.close());
  const entry = insertQueued(p, 2, "queued", 1);
  return { p, entry };
}

function claimedFixture(t: { after(fn: () => void): void }) {
  const p = makeProject();
  t.after(() => p.store.close());
  const history = [classedDuration(p, 9001, 1_000_000, 10_000), classedDuration(p, 9002, 2_000_000, 30_000)];
  hideQueueRows(p, history);
  assert.deepEqual(classedSamples(p), [30_000, 10_000]);
  assert.deepEqual(p.store.mergeQueue.list({ all: true }).map(entry => entry.pr), []);
  const merging = insertQueued(p, 482, "merging", 10);
  const mate = insertQueued(p, 483, "queued", 20);
  const third = insertQueued(p, 490, "queued", 30);
  const fourth = insertQueued(p, 491, "queued", 40);
  const batch = p.store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merging.id, mate.id], at: 50 });
  runningLock(p);
  assert.deepEqual(p.store.mergeQueue.list({ all: true }).map(entry => entry.pr), [482, 483, 490, 491]);
  return { p, batch, merging, mate, third, fourth };
}

function comparable(value: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(value)) as { driver?: { heartbeat_age_ms?: number } };
  if (copy.driver) delete copy.driver.heartbeat_age_ms;
  return copy;
}

function assertCompact(out: Out, label: string): void {
  assert.equal(out.code, 0, `${label} ${out.stderr}`);
  assert.equal(out.stdout, JSON.stringify(out.json) + "\n", label);
  assert.equal(out.stdout.includes("(~"), false, label);
}

async function mcpCall(p: Project, name: string, args: Record<string, unknown> = {}): Promise<{ structuredContent: any; content?: { text: string }[] }> {
  const server = createServer(() => p.ctx(), p.root, p.ctx().env);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => { if (message && "id" in message) pending.get(Number(message.id))?.(message); };
  await server.connect(transport);
  await client.start();
  let id = 0;
  const request = (method: string, params: unknown): Promise<any> => new Promise(resolve => {
    const next = ++id;
    pending.set(next, resolve);
    void client.send({ jsonrpc: "2.0", id: next, method, params });
  });
  try {
    assert.ok((await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result);
    await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const result = (await request("tools/call", { name, arguments: args })).result;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return result;
  } finally {
    await client.close();
  }
}

test("F9 S7: queue wait with and without --json is one compact JSON line with eta_s and batch_id and without a human hint", async t => {
  const { p, entry } = depth1(t);
  runningLock(p);
  const plain = await maestro(p, ["queue", "wait", "--pr", "2", "--for", "0"]);
  const json = await maestro(p, ["queue", "wait", "--pr", "2", "--for", "0", "--json"]);
  assertCompact(plain, "plain wait");
  assertCompact(json, "json wait");
  assert.deepEqual(plain.json, json.json);
  assert.equal(plain.json.pending, true);
  assert.equal(plain.json.state, "queued");
  assert.equal(plain.json.position, 1);
  assert.equal(plain.json.batch_id, `projected-${entry.id}`);
  assert.equal(plain.json.eta_s, 1080);
  assert.equal(Number.isInteger(plain.json.eta_s), true);
  assert.equal(plain.json.entry_id, entry.id);
});

test("F9 S9: depth-1 text contains batch_id=projected-, position=1, and eta_s=1080 (~18m), and the #2 queued line keeps that suffix", async t => {
  const { p, entry } = depth1(t);
  runningLock(p);
  const status = await maestro(p, ["queue", "status"]);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.includes("\u001b"), false);
  assert.match(status.stdout, new RegExp(`#2 queued\\s+batch_id=projected-${entry.id}  position=1  eta_s=1080 \\(~18m\\)\\n$`));
});

test("F9 S11: dead driver text keeps the resume sentence and the ETA suffix", async t => {
  const { p, entry } = depth1(t);
  const status = await maestro(p, ["queue", "status"]);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`^${DEAD_DRIVER.replace(/[()]/g, "\\$&")}\\n#2 queued\\s+batch_id=projected-${entry.id}  position=1  eta_s=1080 \\(~18m\\)\\n$`));
});

test("F9 S12: claimed batch and projected entries match status text and JSON", async t => {
  const { p, batch, merging, third } = claimedFixture(t);
  const shown = await maestro(p, ["queue", "status"]);
  const json = await maestro(p, ["queue", "status", "--json"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(shown.stdout.includes("\u001b"), false);
  assert.equal(JSON.stringify(json.json).includes("(~"), false);
  assert.equal(json.stdout, JSON.stringify(json.json) + "\n");
  assert.deepEqual(json.json.entries, json.json.queue);
  assert.deepEqual(json.json.entries[0].batch_progress, { member_index: 1, total: 2, merged: 0 });
  assert.equal(json.json.driver.state, "running");
  assert.equal(json.json.lock.driver_pid, undefined);
  assert.equal(json.json.entries[0].id, merging.id);
  assert.match(shown.stdout, new RegExp(`#482 merging\\s+batch_id=batch-${batch.id}\\s+\\(1 of 2\\)  position=1  eta_s=20 \\(~20s\\)`));
  assert.match(shown.stdout, new RegExp(`#483 queued\\s+batch_id=batch-${batch.id}  position=2  eta_s=20 \\(~20s\\)`));
  assert.match(shown.stdout, new RegExp(`#490 queued\\s+batch_id=projected-${third.id}  position=3  eta_s=40 \\(~40s\\)`));
  assert.match(shown.stdout, new RegExp(`#491 queued\\s+batch_id=projected-${third.id}  position=4  eta_s=40 \\(~40s\\)`));
  assert.equal(json.json.entries[0].batch_id, `batch-${batch.id}`);
  assert.equal(json.json.entries[0].position, 1);
  assert.equal(json.json.entries[0].eta_s, 20);
  assert.equal(json.json.entries[1].batch_id, `batch-${batch.id}`);
  assert.equal(json.json.entries[1].position, 2);
  assert.equal(json.json.entries[1].eta_s, 20);
  assert.equal(json.json.entries[2].batch_id, `projected-${third.id}`);
  assert.equal(json.json.entries[2].position, 3);
  assert.equal(json.json.entries[2].eta_s, 40);
  assert.equal(json.json.entries[3].batch_id, `projected-${third.id}`);
  assert.equal(json.json.entries[3].position, 4);
  assert.equal(json.json.entries[3].eta_s, 40);
  const mcp = await mcpCall(p, "merge_queue_status");
  assert.deepEqual(comparable(mcp.structuredContent), comparable(json.json));
  const waited = await maestro(p, ["queue", "wait", "--pr", "482", "--for", "0"]);
  assertCompact(waited, "claimed wait");
  assert.equal(waited.json.eta_s, 20);
  assert.equal(waited.json.batch_id, `batch-${batch.id}`);
  const mcpWait = await mcpCall(p, "merge_queue_wait", { pr: 482, for: 0 });
  assert.deepEqual(mcpWait.structuredContent, waited.json);
});

test("F9 S13: depth-1 fallback status, JSON, and for-0 wait", async t => {
  const { p, entry } = depth1(t);
  runningLock(p);
  const runs = p.store.listRuns({});
  const shown = await maestro(p, ["queue", "status"]);
  const json = await maestro(p, ["queue", "status", "--json"]);
  const waited = await maestro(p, ["queue", "wait", "--pr", "2", "--for", "0"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, new RegExp(`batch_id=projected-${entry.id}  position=1  eta_s=1080 \\(~18m\\)\\n$`));
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.json.entries[0].eta_s, 1080);
  assert.equal(Number.isInteger(json.json.entries[0].eta_s), true);
  assert.equal(json.json.entries[0].batch_id, `projected-${entry.id}`);
  assert.equal(JSON.stringify(json.json).includes("(~"), false);
  assert.deepEqual(json.json.entries, json.json.queue);
  assertCompact(waited, "depth-1 wait");
  assert.equal(waited.json.position, 1);
  assert.equal(waited.json.batch_id, `projected-${entry.id}`);
  assert.equal(waited.json.eta_s, 1080);
  const mcpStatus = await mcpCall(p, "merge_queue_status");
  assert.deepEqual(comparable(mcpStatus.structuredContent), comparable(json.json));
  const mcpWait = await mcpCall(p, "merge_queue_wait", { pr: 2, for: 0 });
  assert.deepEqual(mcpWait.structuredContent, waited.json);
  assert.deepEqual(p.store.listRuns({}), runs);
  assert.deepEqual(p.store.mergeQueue.batches.listOpen(), []);
  assert.equal(p.calls("claude").length, 0);
  assert.equal(p.calls("codex").length, 0);
  assert.equal(p.calls("opencode").length, 0);
});

test("F9 S14: empty queue prints driver: idle and no entry row", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const shown = await maestro(p, ["queue", "status"]);
  const json = await maestro(p, ["queue", "status", "--json"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(shown.stdout, "driver: idle\n");
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.stdout, JSON.stringify(json.json) + "\n");
  assert.deepEqual(json.json, { entries: [], queue: [], lock: null, driver: { state: "idle" }, incident: null });
});

test("F9 S15: pending wait for the active-batch member is one JSON line and a second poll keeps eta_s", async t => {
  const { p, batch } = claimedFixture(t);
  const first = await maestro(p, ["queue", "wait", "--pr", "482", "--for", "0"]);
  const second = await maestro(p, ["queue", "wait", "--pr", "482", "--for", "0"]);
  const status = await maestro(p, ["queue", "status", "--json"]);
  assertCompact(first, "first active wait");
  assertCompact(second, "second active wait");
  assert.equal(first.json.pending, true);
  assert.equal(first.json.state, "merging");
  assert.equal(first.json.position, 1);
  assert.equal(first.json.batch_id, `batch-${batch.id}`);
  assert.equal(first.json.eta_s, 20);
  assert.equal(Number.isInteger(first.json.eta_s), true);
  assert.equal(second.json.eta_s, first.json.eta_s);
  assert.equal(status.json.entries[0].eta_s, first.json.eta_s);
  assert.equal(status.json.entries[0].batch_id, first.json.batch_id);
  assert.equal(status.json.entries[0].position, first.json.position);
});

test("F9 S16: pending wait for the projected entry", async t => {
  const { p, third } = claimedFixture(t);
  const first = await maestro(p, ["queue", "wait", "--pr", "490", "--for", "0"]);
  const second = await maestro(p, ["queue", "wait", "--pr", "490", "--for", "0"]);
  assertCompact(first, "first projected wait");
  assertCompact(second, "second projected wait");
  assert.equal(first.json.pending, true);
  assert.equal(first.json.state, "queued");
  assert.equal(first.json.position, 3);
  assert.equal(first.json.batch_id, `projected-${third.id}`);
  assert.equal(first.json.eta_s, 40);
  assert.equal(Number.isInteger(first.json.eta_s), true);
  assert.equal(second.json.eta_s, 40);
});

test("F9 S17: merged wait line has entry_id, pr, state, and merge_sha only", async t => {
  const p = makeProject();
  t.after(() => p.store.close());
  const entry = insertQueued(p, 482, "merged", 1, MERGED_SHA);
  const waited = await maestro(p, ["queue", "wait", "--pr", "482", "--for", "0"]);
  assertCompact(waited, "merged wait");
  assert.deepEqual(waited.json, { entry_id: entry.id, pr: 482, state: "merged", merge_sha: MERGED_SHA });
  assert.deepEqual(Object.keys(waited.json).sort(), ["entry_id", "merge_sha", "pr", "state"]);
});

test("F9 S18: dead driver keeps the resume sentence and the depth-1 ETA suffix", async t => {
  const { p, entry } = depth1(t);
  const status = await maestro(p, ["queue", "status"]);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.split("\n")[0], DEAD_DRIVER);
  assert.match(status.stdout, new RegExp(`#2 queued\\s+batch_id=projected-${entry.id}  position=1  eta_s=1080 \\(~18m\\)\\n$`));
  assert.equal(status.stdout.includes("\u001b"), false);
});

test("F9 S19: eta_fallback_s 10 renders eta_s 10 and (~10s) in status text only", async t => {
  const { p, entry } = depth1(t, CONFIG + "merge_queue: {eta_fallback_s: 10}\n");
  runningLock(p);
  const shown = await maestro(p, ["queue", "status"]);
  const json = await maestro(p, ["queue", "status", "--json"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, new RegExp(`batch_id=projected-${entry.id}  position=1  eta_s=10 \\(~10s\\)\\n$`));
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.json.entries[0].eta_s, 10);
  assert.equal(Number.isInteger(json.json.entries[0].eta_s), true);
  assert.equal(JSON.stringify(json.json).includes("(~"), false);
  assert.equal(json.stdout.includes("(~"), false);
});
