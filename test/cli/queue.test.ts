import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { procStart } from "../../src/runner/procs.ts";
import { test } from "node:test";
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
  assert.match(status.stdout, /^driver: dead \(no driver\); .*maestro queue resume\)\n#2 queued\n$/);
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
