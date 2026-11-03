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
