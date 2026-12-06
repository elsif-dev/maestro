import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Writable } from "node:stream";
import { openStore } from "../../src/store/sqlite.ts";
import type { Attempt, Run, Store } from "../../src/store/store.ts";
import { runAttempt, reportCrash, lifecycleEvents } from "../../src/runner/run.ts";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { procStart, signalGroup, stopAttempt } from "../../src/runner/procs.ts";
import { fakeBin, type FakeConfig } from "../helpers/fake-bin.ts";
import { fakeCmux } from "../helpers/fake-cmux.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
import { cmuxMux } from "../../src/mux/cmux.ts";
import { herdrMux, type HerdrRef } from "../../src/mux/herdr.ts";
import { askQuestion, answer } from "../../src/inbox/inbox.ts";
import { tempDir } from "../helpers/tmp.ts";

test("lifecycleEvents handles grok Claude-style event names", () => {
  assert.deepEqual(lifecycleEvents("grok" as "claude"), lifecycleEvents("claude"));
});

test("F8 S10 runner captures failure load through injected HostProbe and stored threshold", async () => {
  const s = setup({ sleep: "forever" }, { run: { deadline_at: Date.now() - 1 }, attempt: { load_threshold: 1 } as any });
  let calls = 0;
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, hostProbe: { load1: () => { calls++; return 2; } } } as any);
  const attempt = s.store.getAttempt("r1", 1)! as any;
  assert.ok(calls > 0);
  assert.equal(attempt.failure_reading_valid, true);
  assert.equal(attempt.failure_threshold, 1);
});

type Setup = { dir: string; store: Store; dbPath: string; bin: string; log: string };

function setup(cfg: FakeConfig, over: { run?: Partial<Run>; attempt?: Partial<Attempt> } = {}): Setup {
  const dir = tempDir("maestro-runner-");
  const dbPath = join(dir, "maestro.db");
  const store = openStore(dbPath);
  fakeBin(dir, "fake", cfg);
  const bin = join(dir, "fake");
  const log = join(dir, "r1.1.jsonl");
  store.insertRun({
    id: "r1", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md",
    checkout: dir, cwd: dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(),
    status: "pending", ...over.run,
  });
  store.insertAttempt({
    run_id: "r1", n: 1, tier: "t", runtime: "claude", model: "m", argv: [bin, "a", "b"],
    env: { PATH: process.env.PATH ?? "", FOO: "bar" }, mux: "none", launched_at: Date.now(),
    log_path: log, ...over.attempt,
  });
  return { dir, store, dbPath, bin, log };
}

const calls = (s: Setup) =>
  readFileSync(join(s.dir, "fake.calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** Hard cap on a wait bounded by a worker lifecycle promise, in case the runner itself stalls. */
const LIFECYCLE_WAIT_MS = 60_000;

/** Polls fn() until truthy. bound is a ms budget, or a worker lifecycle promise: fail once it settles, capped at LIFECYCLE_WAIT_MS. */
async function until<T>(fn: () => T | undefined | false, bound: number | Promise<unknown> = 5000): Promise<T> {
  let settled = false;
  const deadline = Date.now() + (typeof bound === "number" ? bound : LIFECYCLE_WAIT_MS);
  if (typeof bound !== "number") bound.then(() => { settled = true; }, () => { settled = true; });
  for (;;) {
    const v = fn();
    if (v) return v;
    if (settled) {
      const afterSettle = fn();
      if (afterSettle) return afterSettle;
      throw new Error("worker ended before condition was met");
    }
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("until applies a hard deadline to an unsettled lifecycle promise", async () => {
  const originalNow = Date.now;
  let now = 0;
  Date.now = () => (now += 30_000);
  try {
    await assert.rejects(
      until(() => false, new Promise(() => {})),
      { message: "condition not met in time" },
    );
  } finally {
    Date.now = originalNow;
  }
});

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test("S50: runs argv in cwd with exactly the attempt env, as group leader", async () => {
  const s = setup({ stdout: "hello" });
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(code, 0);
  const [c] = calls(s);
  assert.deepEqual(c.argv, ["a", "b"]);
  assert.equal(c.cwd, s.dir);
  assert.deepEqual(c.env, { PATH: process.env.PATH, FOO: "bar" });
  assert.equal(c.pgid, c.pid);
  const a = s.store.getAttempt("r1", 1)!;
  assert.equal(a.pid, c.pid);
  assert.equal(a.pgid, c.pid);
  assert.equal(typeof a.pid_start, "number");
  assert.equal(typeof a.started_at, "number");
  assert.equal(a.exit_code, 0);
  assert.equal(typeof a.ended_at, "number");
});

test("log bytes equal stdout", async () => {
  const s = setup({ stdout: "out-bytes\n" });
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(readFileSync(s.log, "utf8"), "out-bytes\n");
});

test("nonzero exit code is recorded and returned", async () => {
  const s = setup({ status: 7 });
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now }), 7);
  assert.equal(s.store.getAttempt("r1", 1)!.exit_code, 7);
});

/** `s.store`, but the first `times` writes whose set has `field` fail as SQLite does past its busy timeout. */
function busyFor(s: Setup, field: "pid" | "exit_code", times: number): Store {
  let left = times;
  return {
    ...s.store,
    casAttempt(run, n, where, set) {
      if (field in set && left > 0) {
        left--;
        throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
      }
      return s.store.casAttempt(run, n, where, set);
    },
  };
}

test("#424 a busy store when recording the worker's pid does not kill the runner", async () => {
  const s = setup({ sleep: 300, status: 3 });
  assert.equal(await runAttempt({ store: busyFor(s, "pid", 2), runId: "r1", n: 1, now: Date.now }), 3);
  const a = s.store.getAttempt("r1", 1)!;
  assert.ok(a.pid !== undefined, "the pid is recorded once the store frees up, so wait does not end the run as never started");
  assert.equal(a.exit_code, 3);
});

test("#424 a pid the store stays too busy to record ends the worker instead of orphaning it", async () => {
  const s = setup({ sleep: "forever" });
  const hung = new Promise<"hung">((r) => setTimeout(() => r("hung"), 10_000).unref());
  const code = await Promise.race([runAttempt({ store: busyFor(s, "pid", Infinity), runId: "r1", n: 1, now: Date.now, busyRetryMs: 200 }), hung]);
  assert.equal(code, 137, "the runner gives up on the pid and kills its forever worker");
  const a = s.store.getAttempt("r1", 1)!;
  assert.equal(a.pid, undefined);
  assert.equal(a.exit_code, 137, "the killed worker's exit is recorded, so wait concludes the run");
  if (existsSync(join(s.dir, "fake.child"))) {
    const grandchild = Number(readFileSync(join(s.dir, "fake.child"), "utf8"));
    await until(() => !alive(grandchild));
  }
});

test("#424 a busy store when recording the exit still records it", async () => {
  const s = setup({ status: 4 });
  assert.equal(await runAttempt({ store: busyFor(s, "exit_code", 2), runId: "r1", n: 1, now: Date.now }), 4);
  assert.equal(s.store.getAttempt("r1", 1)!.exit_code, 4);
});

test("Claude result ends a lingering worker and its background child normally", async () => {
  const line = JSON.stringify({ type: "result", is_error: false, result: "ok" }) + "\n";
  const s = setup({ stdout: line, sleep: "forever" }, { run: { deadline_at: Date.now() + 8_000 } });
  const started = Date.now();
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.ok(Date.now() - started < 5_000, "result should end the attempt before its deadline");
  assert.equal(code, 0);
  const attempt = s.store.getAttempt("r1", 1)!;
  assert.equal(attempt.exit_code, 0);
  assert.equal(attempt.stop_reason, undefined);
  const grandchild = Number(readFileSync(join(s.dir, "fake.child"), "utf8"));
  await until(() => !alive(grandchild));
});

test("Claude worker exiting after its result keeps its own exit code", async () => {
  const s = setup({ stdout: JSON.stringify({ type: "result", result: "ok" }) + "\n", sleep: 100, status: 7 });
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now }), 7);
  assert.equal(s.store.getAttempt("r1", 1)!.exit_code, 7);
});

test("a user stop during Claude's result grace keeps the stop outcome", async () => {
  const s = setup({ stdout: JSON.stringify({ type: "result", result: "ok" }) + "\n", sleep: "forever" });
  const other = openStore(s.dbPath);
  const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  await until(() => {
    try { return readFileSync(s.log, "utf8").includes('"type":"result"'); } catch { return false; }
  });
  assert.ok(other.casAttempt("r1", 1, { stop_requested_at: undefined },
    { stop_requested_at: Date.now(), stop_reason: "user" }));
  assert.notEqual(await done, 0);
  assert.equal(other.getAttempt("r1", 1)!.stop_reason, "user");
});

test("#352 a Claude result with background tasks pending does not end the session", async () => {
  const lines = [
    { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash" }] },
    { type: "result", is_error: false, num_turns: 9, result: "I'll wait for the background task notification." },
  ].map((e) => JSON.stringify(e) + "\n").join("");
  const s = setup({ stdout: lines, sleep: 2600, status: 7 }, { run: { deadline_at: Date.now() + 8_000 } });
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now }), 7);
  assert.equal(s.store.getAttempt("r1", 1)!.stop_reason, undefined);
});

test("#352 a resumed Claude session's zero-turn replay result does not end the session", async () => {
  const line = JSON.stringify({ type: "result", is_error: false, num_turns: 0, duration_api_ms: 0, result: "" }) + "\n";
  const s = setup({ stdout: line, sleep: 2600, status: 7 }, { run: { deadline_at: Date.now() + 8_000 } });
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now }), 7);
  assert.equal(s.store.getAttempt("r1", 1)!.stop_reason, undefined);
});

test("other runtimes do not end on a result-shaped line", async () => {
  const s = setup({ stdout: JSON.stringify({ type: "result", result: "ok" }) + "\n", sleep: 2600, status: 7 },
    { attempt: { runtime: "codex" }, run: { deadline_at: Date.now() + 8_000 } });
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now }), 7);
  assert.equal(s.store.getAttempt("r1", 1)!.stop_reason, undefined);
});

test("stdin file next to the log is piped to the child", async () => {
  const s = setup({});
  writeFileSync(join(s.dir, "r1.1.stdin"), "the brief");
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(calls(s)[0].stdin, "the brief");
});

test("no stdin file: stdin is empty", async () => {
  const s = setup({});
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(calls(s)[0].stdin, "");
});

test("S48/S43: an elapsed deadline kills a TERM-trapping group within 1.5 s", async () => {
  // The deadline is far enough out for the fake to install its trap and start its grandchild.
  const deadline = Date.now() + 1500;
  const s = setup({ sleep: "forever", trapTerm: true }, { run: { deadline_at: deadline } });
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.ok(Date.now() - deadline < 1500, `took ${Date.now() - deadline} ms past the deadline`);
  assert.notEqual(code, 0);
  const a = s.store.getAttempt("r1", 1)!;
  assert.equal(a.stop_reason, "timeout");
  assert.equal(typeof a.stop_requested_at, "number");
  assert.equal(a.exit_code, code);
  const grandchild = Number(readFileSync(join(s.dir, "fake.child"), "utf8"));
  await until(() => !alive(grandchild));
});

test("a deadline already in the past times out promptly", async () => {
  const s = setup({ sleep: "forever" }, { run: { deadline_at: Date.now() - 1000 } });
  const t0 = Date.now();
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(s.store.getAttempt("r1", 1)!.stop_reason, "timeout");
});

test("S52: stop_requested_at set elsewhere kills the group and keeps stop_reason", async () => {
  const s = setup({ sleep: "forever" });
  const other = openStore(s.dbPath);
  const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  const pid = await until(() => other.getAttempt("r1", 1)!.pid);
  // Wait for the grandchild to exist before requesting the stop, so the group
  // kill is guaranteed to have something to kill (matches the SIGHUP/SIGINT cases).
  const grandchild = await until(() => {
    try { return Number(readFileSync(join(s.dir, "fake.child"), "utf8")); } catch { return undefined; }
  });
  assert.ok(other.casAttempt("r1", 1, { stop_requested_at: undefined }, { stop_requested_at: Date.now(), stop_reason: "user" }));
  const code = await done;
  assert.notEqual(code, 0);
  assert.equal(other.getAttempt("r1", 1)!.stop_reason, "user");
  await until(() => !alive(pid));
  await until(() => !alive(grandchild));
});

test("S52: SIGHUP to the runner process kills the whole group, including the worker's child", async () => {
  const s = setup({ sleep: "forever" });
  const runner = spawn(process.execPath, [join(import.meta.dirname, "harness.ts"), s.dbPath, "r1", "1"], { stdio: "inherit" });
  const exited = new Promise<void>((r) => runner.on("exit", () => r()));
  const pid = await until(() => s.store.getAttempt("r1", 1)!.pid);
  assert.ok(alive(pid));
  const grandchild = await until(() => {
    try { return Number(readFileSync(join(s.dir, "fake.child"), "utf8")); } catch { return undefined; }
  });
  runner.kill("SIGHUP");
  await exited;
  await until(() => !alive(pid));
  await until(() => !alive(grandchild));
  const a = s.store.getAttempt("r1", 1)!;
  assert.equal(typeof a.exit_code, "number");
  assert.equal(typeof a.stop_requested_at, "number");
});

test("S52: SIGINT to the runner process kills the whole worker group, including its child", async () => {
  const s = setup({ sleep: "forever" });
  const runner = spawn(process.execPath, [join(import.meta.dirname, "harness.ts"), s.dbPath, "r1", "1"], { stdio: "inherit" });
  const exited = new Promise<void>((r) => runner.on("exit", () => r()));
  const pid = await until(() => s.store.getAttempt("r1", 1)!.pid);
  assert.ok(alive(pid));
  const grandchild = await until(() => {
    try { return Number(readFileSync(join(s.dir, "fake.child"), "utf8")); } catch { return undefined; }
  });
  runner.kill("SIGINT");
  await exited;
  await until(() => !alive(pid));
  await until(() => !alive(grandchild));
  const a = s.store.getAttempt("r1", 1)!;
  assert.equal(typeof a.exit_code, "number");
  assert.equal(a.stop_reason, "signal:SIGINT");
});

test("minor: the runner skips spawning when a stop is already recorded (e.g. never_started by `wait`)", async () => {
  const s = setup({ sleep: "forever", trapTerm: true }, { attempt: { stop_requested_at: Date.now(), stop_reason: "never started" } });
  const t0 = Date.now();
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.ok(Date.now() - t0 < 500, `expected an immediate return, took ${Date.now() - t0}ms`);
  assert.notEqual(code, 0);
  assert.equal(existsSync(join(s.dir, "fake.calls")), false, "the worker binary is never spawned");
});

test("minor: the runner returns a stored exit code without spawning when one is already recorded", async () => {
  const s = setup({}, { attempt: { exit_code: 42 } });
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(code, 42);
  assert.equal(existsSync(join(s.dir, "fake.calls")), false);
});

test("Important 6: empty Claude sandbox stub files/dirs created by the worker are removed after it exits; non-empty ones survive", async () => {
  const dir = tempDir("maestro-runner-");
  const dbPath = join(dir, "maestro.db");
  const store = openStore(dbPath);
  const bin = join(dir, "claude-fake");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
fs.mkdirSync(".claude", { recursive: true });
fs.writeFileSync(".bashrc", "");
fs.writeFileSync(".gitconfig", "");
fs.mkdirSync(".vscode", { recursive: true });
fs.writeFileSync(path.join(".vscode", "settings.json"), "{}");
fs.writeFileSync(".mcp.json", JSON.stringify({ real: true }));
fs.mkdirSync(path.join(".claude", "commands"), { recursive: true });
process.exit(0);
`);
  chmodSync(bin, 0o755);
  store.insertRun({
    id: "r1", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md",
    checkout: dir, cwd: dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending",
  });
  store.insertAttempt({
    run_id: "r1", n: 1, tier: "t", runtime: "claude", model: "m", argv: [bin],
    env: { PATH: process.env.PATH ?? "" }, mux: "none", launched_at: Date.now(), log_path: join(dir, "r1.1.jsonl"),
  });
  await runAttempt({ store, runId: "r1", n: 1, now: Date.now });
  assert.ok(!existsSync(join(dir, ".bashrc")), "the empty stub file is removed");
  assert.ok(!existsSync(join(dir, ".gitconfig")), "the empty stub file is removed");
  assert.ok(!existsSync(join(dir, ".claude", "commands")), "the empty stub directory is removed");
  assert.ok(existsSync(join(dir, ".vscode")), "a stub directory with content survives");
  assert.equal(readFileSync(join(dir, ".vscode", "settings.json"), "utf8"), "{}");
  assert.ok(existsSync(join(dir, ".mcp.json")), "a stub file with content survives");
  assert.equal(readFileSync(join(dir, ".mcp.json"), "utf8"), JSON.stringify({ real: true }));
  store.close();
});

test("Important 6: a pre-existing (non-stub) file at a stub path is never touched", async () => {
  const dir = tempDir("maestro-runner-");
  writeFileSync(join(dir, ".gitconfig"), "[user]\nname = me\n");
  const dbPath = join(dir, "maestro.db");
  const store = openStore(dbPath);
  const bin = join(dir, "claude-fake");
  writeFileSync(bin, `#!/usr/bin/env node\nprocess.exit(0);\n`);
  chmodSync(bin, 0o755);
  store.insertRun({
    id: "r1", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md",
    checkout: dir, cwd: dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending",
  });
  store.insertAttempt({
    run_id: "r1", n: 1, tier: "t", runtime: "claude", model: "m", argv: [bin],
    env: { PATH: process.env.PATH ?? "" }, mux: "none", launched_at: Date.now(), log_path: join(dir, "r1.1.jsonl"),
  });
  await runAttempt({ store, runId: "r1", n: 1, now: Date.now });
  assert.equal(readFileSync(join(dir, ".gitconfig"), "utf8"), "[user]\nname = me\n", "a file that already existed before spawn is never touched");
  store.close();
});

test("#100: a Claude queue worker records the stubs absent in each queue worktree and removes the ones its sandbox left there", async () => {
  const dir = tempDir("maestro-runner-");
  const wt = join(dir, "owner");
  mkdirSync(wt);
  writeFileSync(join(wt, ".bashrc"), "");
  const store = openStore(join(dir, "maestro.db"));
  const bin = join(dir, "claude-fake");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
fs.writeFileSync(path.join(${JSON.stringify(wt)}, ".mcp.json"), "");
process.exit(0);
`);
  chmodSync(bin, 0o755);
  const runtime = join(dir, "runtime");
  mkdirSync(runtime);
  store.insertRun({
    id: "r1", role: "merge-queue", requested_tier: "t", label: "l", tags: { queue_worktrees: JSON.stringify([wt]) }, brief_path: "/b.md",
    checkout: dir, cwd: runtime, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending",
  });
  const logPath = join(dir, "r1.1.jsonl");
  store.insertAttempt({
    run_id: "r1", n: 1, tier: "t", runtime: "claude", model: "m", argv: [bin],
    env: { PATH: process.env.PATH ?? "" }, mux: "none", launched_at: Date.now(), log_path: logPath,
  });
  await runAttempt({ store, runId: "r1", n: 1, now: Date.now });
  const recorded = JSON.parse(readFileSync(join(dir, "r1.1.queue-stubs.json"), "utf8"));
  assert.ok(recorded[wt].includes(".mcp.json"), "an absent stub path is recorded");
  assert.ok(!recorded[wt].includes(".bashrc"), "a path that already existed is not recorded");
  assert.ok(!existsSync(join(wt, ".mcp.json")), "the worker's empty stub in the queue worktree is removed");
  assert.ok(existsSync(join(wt, ".bashrc")), "a pre-existing empty file is left alone");
  store.close();
});

const claudeStubPaths = [
  ".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile", ".gitconfig", ".gitmodules", ".ripgreprc", ".mcp.json",
  ".claude/launch.json", ".claude/loop.md", ".claude/scheduled_tasks.json", ".claude/settings.json", ".claude/settings.local.json",
  ".idea", ".vscode", ".claude/agents", ".claude/commands", ".claude/hooks", ".claude/output-styles", ".claude/routines", ".claude/skills", ".claude/workflows",
];

function stubMaker(dir: string, name: string, paths: string[]): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/usr/bin/env node\nconst fs = require("fs"); const path = require("path");\n${JSON.stringify(paths)}.forEach(p => { fs.mkdirSync(path.dirname(p), { recursive: true }); p === ".idea" || p === ".vscode" || p.endsWith("/agents") || p.endsWith("/commands") || p.endsWith("/hooks") || p.endsWith("/output-styles") || p.endsWith("/routines") || p.endsWith("/skills") || p.endsWith("/workflows") ? fs.mkdirSync(p, { recursive: true }) : fs.writeFileSync(p, ""); });\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test("Important 6: all known empty Claude sandbox stubs created by the worker are removed", async () => {
  const s = setup({});
  const bin = stubMaker(s.dir, "claude-stubs", claudeStubPaths);
  s.store.casAttempt("r1", 1, { argv: s.store.getAttempt("r1", 1)!.argv }, { argv: [bin] });
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  for (const path of claudeStubPaths) assert.equal(existsSync(join(s.dir, path)), false, `${path} removed`);
  s.store.close();
});

test("Important 6: overlapping Claude attempts defer cleanup until the last attempt exits", async (t) => {
  const s = setup({});
  writeFileSync(join(s.dir, ".bashrc"), "");
  s.store.insertRun({ id: "r2", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md", checkout: s.dir, cwd: s.dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" });
  const sleeper = spawn("sleep", ["60"], { cwd: s.dir, detached: true, stdio: "ignore" });
  const sleeperPid = sleeper.pid!;
  sleeper.unref();
  t.after(() => { try { process.kill(sleeperPid, "SIGKILL"); } catch { /* already gone */ } });
  const sleeperStart = await until(() => procStart(sleeperPid));
  s.store.insertAttempt({ run_id: "r2", n: 1, tier: "t", runtime: "claude", model: "m", argv: ["sleep", "60"], env: { PATH: process.env.PATH ?? "" }, mux: "none", launched_at: Date.now(), pid: sleeperPid, pid_start: Number(sleeperStart), started_at: Date.now(), log_path: join(s.dir, "r2.1.jsonl") });
  const bin2 = stubMaker(s.dir, "claude-gitconfig", [".gitconfig"]);
  const first = s.store.getAttempt("r1", 1)!;
  s.store.casAttempt("r1", 1, { argv: first.argv }, { argv: [bin2] });
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(existsSync(join(s.dir, ".bashrc")), true);
  assert.equal(existsSync(join(s.dir, ".gitconfig")), true);
  s.store.insertRun({ id: "r3", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md", checkout: s.dir, cwd: s.dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending" });
  s.store.insertAttempt({ run_id: "r3", n: 1, tier: "t", runtime: "claude", model: "m", argv: [join(s.dir, "unused")], env: { PATH: process.env.PATH ?? "" }, mux: "none", launched_at: Date.now(), log_path: join(s.dir, "r3.1.jsonl") });
  const lastBin = join(s.dir, "claude-last");
  writeFileSync(lastBin, `#!/usr/bin/env node\nconst fs=require("fs"); const until=setInterval(()=>{if(fs.existsSync("release-r3")){clearInterval(until);process.exit(0)}},10);\n`);
  chmodSync(lastBin, 0o755);
  const r3attempt = s.store.getAttempt("r3", 1)!;
  s.store.casAttempt("r3", 1, { argv: r3attempt.argv }, { argv: [lastBin] });
  const lastRun = runAttempt({ store: s.store, runId: "r3", n: 1, now: Date.now });
  await until(() => s.store.getAttempt("r3", 1)!.pid);
  s.store.casAttempt("r2", 1, { exit_code: undefined }, { exit_code: 0, ended_at: Date.now() });
  writeFileSync(join(s.dir, "release-r3"), "");
  await lastRun;
  assert.equal(existsSync(join(s.dir, ".bashrc")), false);
  assert.equal(existsSync(join(s.dir, ".gitconfig")), false);
  s.store.close();
});

for (const [label, pid, pidStart] of [
  ["unlaunched", undefined, undefined],
  ["missing process start", process.pid, undefined],
  ["stale process identity", process.pid, -1],
] as const) {
  test(`Important 6: ${label} Claude attempt does not defer cleanup`, async () => {
    const s = setup({});
    s.store.insertRun({ id: "r2", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md", checkout: s.dir, cwd: s.dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" });
    s.store.insertAttempt({ run_id: "r2", n: 1, tier: "t", runtime: "claude", model: "m", argv: [s.bin], env: { PATH: process.env.PATH ?? "" }, mux: "none", log_path: join(s.dir, "r2.1.jsonl"), ...(pid !== undefined ? { pid, pid_start: pidStart } : {}) });
    const bin = stubMaker(s.dir, "claude-own-stub", [".gitconfig"]);
    const attempt = s.store.getAttempt("r1", 1)!;
    s.store.casAttempt("r1", 1, { argv: attempt.argv }, { argv: [bin] });
    await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
    assert.equal(existsSync(join(s.dir, ".gitconfig")), false);
    s.store.close();
  });
}

test("Important 6: Claude stub cleanup does not follow a symlinked parent directory", async () => {
  const s = setup({});
  const outside = tempDir("maestro-outside-");
  writeFileSync(join(outside, "settings.json"), "");
  mkdirSync(join(outside, "skills"));
  symlinkSync(outside, join(s.dir, ".claude"), "dir");
  s.store.insertRun({ id: "r2", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md", checkout: s.dir, cwd: s.dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" });
  const pid = process.pid;
  const pidStart = Number(procStart(pid));
  s.store.insertAttempt({ run_id: "r2", n: 1, tier: "t", runtime: "claude", model: "m", argv: [s.bin], env: { PATH: process.env.PATH ?? "" }, mux: "none", pid, pid_start: pidStart, log_path: join(s.dir, "r2.1.jsonl") });
  const bin = join(s.dir, "claude-waits");
  writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require("fs");const timer=setInterval(()=>{if(fs.existsSync("release-r1")){clearInterval(timer);process.exit(0)}},10);\n`);
  chmodSync(bin, 0o755);
  const attempt = s.store.getAttempt("r1", 1)!;
  s.store.casAttempt("r1", 1, { argv: attempt.argv }, { argv: [bin] });
  const running = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  await until(() => s.store.getAttempt("r1", 1)!.pid);
  s.store.casAttempt("r2", 1, { exit_code: undefined }, { exit_code: 0, ended_at: Date.now() });
  writeFileSync(join(s.dir, "release-r1"), "");
  await running;
  assert.equal(existsSync(join(outside, "settings.json")), true);
  assert.equal(existsSync(join(outside, "skills")), true);
  s.store.close();
});

test("Important 6: pre-existing empty Claude stub is left alone without another active Claude run", async () => {
  const s = setup({});
  writeFileSync(join(s.dir, ".bashrc"), "");
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(existsSync(join(s.dir, ".bashrc")), true);
  s.store.close();
});

test("Important 6: non-Claude runtime never cleans stub paths", async () => {
  const s = setup({}, { attempt: { runtime: "codex" } });
  const bin = stubMaker(s.dir, "codex-stub", [".bashrc"]);
  const attempt = s.store.getAttempt("r1", 1)!;
  s.store.casAttempt("r1", 1, { argv: attempt.argv }, { argv: [bin] });
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(existsSync(join(s.dir, ".bashrc")), true);
  s.store.close();
});

test("S49: a nonexistent binary records an exit_code and does not hang", async () => {
  const s = setup({}, { attempt: { argv: ["/nonexistent/maestro-bin", "x"] } });
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.notEqual(code, 0);
  const a = s.store.getAttempt("r1", 1)!;
  assert.equal(a.exit_code, code);
  assert.equal(typeof a.ended_at, "number");
});

test("Review Focus 5: signalGroup with a wrong expectStart does not signal", async () => {
  const child = spawn("sleep", ["1000"], { detached: true, stdio: "ignore" });
  try {
    const start = procStart(child.pid!)!;
    assert.match(start, /^\d+$/);
    assert.equal(signalGroup(child.pid!, "SIGKILL", String(Number(start) + 1)), false);
    assert.ok(alive(child.pid!));
    assert.equal(signalGroup(child.pid!, "SIGKILL", start), true);
    await until(() => child.exitCode !== null || child.signalCode !== null);
  } finally {
    child.kill("SIGKILL");
  }
  assert.equal(procStart(999_999_999), null);
});

test("view stream gets toolLine output", async () => {
  const ev = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { path: "/x" } }] } });
  const s = setup({ stdout: ev + "\n" });
  let out = "";
  const view = new Writable({ write(chunk, _e, cb) { out += chunk; cb(); } });
  await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, view });
  assert.match(out, /→ Read \{"path":"\/x"\}/);
});

test("a view stream that throws does not change the exit code", async () => {
  const ev = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });
  const s = setup({ stdout: ev + "\n", status: 3 });
  const view = new Writable({ write() { throw new Error("boom"); } });
  view.on("error", () => {});
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, view });
  assert.equal(code, 3);
  assert.equal(s.store.getAttempt("r1", 1)!.exit_code, 3);
});

test("stopAttempt: sets stop fields and kills a TERM-trapping group", async () => {
  const s = setup({ sleep: "forever", trapTerm: true });
  const other = openStore(s.dbPath);
  const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  const pid = await until(() => other.getAttempt("r1", 1)!.pid);
  await stopAttempt(other, "r1", 1, "user", Date.now);
  await done;
  const a = other.getAttempt("r1", 1)!;
  assert.equal(a.stop_reason, "user");
  assert.equal(typeof a.exit_code, "number");
  assert.ok(!alive(pid));
});

test("stopAttempt writes the exit itself after 2 s when no runner exists", async () => {
  const s = setup({});
  const t0 = Date.now();
  await stopAttempt(s.store, "r1", 1, "user", Date.now);
  const dt = Date.now() - t0;
  assert.ok(dt >= 1900 && dt < 3000, `took ${dt} ms`);
  const a = s.store.getAttempt("r1", 1)!;
  assert.equal(a.stop_reason, "user");
  assert.equal(typeof a.exit_code, "number");
});

test("stopAttempt never signals a pid whose start time differs", async () => {
  const child = spawn("sleep", ["1000"], { detached: true, stdio: "ignore" });
  try {
    const s = setup({}, { attempt: { pid: child.pid, pgid: child.pid, pid_start: Number(procStart(child.pid!)) + 1 } });
    await stopAttempt(s.store, "r1", 1, "user", Date.now);
    assert.ok(alive(child.pid!));
    assert.equal(typeof s.store.getAttempt("r1", 1)!.exit_code, "number");
  } finally {
    child.kill("SIGKILL");
  }
});

type CmuxSetupOpts = {
  /** Worker sleep in ms; the attempt's exit is delayed by this much. */
  sleepMs?: number;
  /** Omit the pane_ref from the inserted attempt (simulates the hosting race). */
  withoutPaneRef?: boolean;
  /** Per-run status the run starts in (before the runner's own polling takes over). */
  runStatus?: "running" | "input_required";
  agentEventDelayMs?: number;
  runtime?: "claude" | "codex" | "opencode";
  waitForRelease?: boolean;
};

async function setupCmux(o: CmuxSetupOpts = {}): Promise<Setup & { cmuxEnv: Record<string, string>; ref: unknown; agentCalls(): Array<{ source: string; event: string }>; fake: ReturnType<typeof fakeCmux>; setPaneRef(): void }> {
  const dir = tempDir("maestro-runner-cmux-");
  const dbPath = join(dir, "maestro.db");
  const store = openStore(dbPath);
  fakeBin(dir, "fake", o.waitForRelease ? { waitFor: join(dir, "release") } : { sleep: o.sleepMs ?? 600 });
  const bin = join(dir, "fake");
  const log = join(dir, "r1.1.jsonl");
  const fake = fakeCmux(join(dir, "bin"), { agentEventDelayMs: o.agentEventDelayMs });
  const runtimeDir = join(dir, "runtime");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const cmuxEnv = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: dir, TERM: "xterm", XDG_RUNTIME_DIR: runtimeDir };
  const socketDir = join(runtimeDir, "cmux-tui-" + uid);
  mkdirSync(socketDir, { recursive: true });
  writeFileSync(join(socketDir, "maestro.sock"), "");
  const cmux = cmuxMux({ env: cmuxEnv, store, session: "maestro" });
  store.insertRun({
    id: "r1", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md",
    checkout: dir, cwd: dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(),
    status: o.runStatus ?? "running",
  });
  const ref = await cmux.host({ runId: "r1", n: 1, argv: [process.execPath, "-e", o.waitForRelease ? "setInterval(()=>{},1000)" : "setTimeout(()=>{},5000)"], cwd: dir, env: { PATH: process.env.PATH ?? "" }, label: "impl@t: l" });
  store.insertAttempt({
    run_id: "r1", n: 1, tier: "t", runtime: o.runtime ?? "claude", model: "m", argv: [bin], env: { PATH: process.env.PATH ?? "" },
    mux: "cmux", ...(o.withoutPaneRef ? {} : { pane_ref: ref }), launched_at: Date.now(), log_path: log,
  });
  const agentCalls = (): Array<{ source: string; event: string }> =>
    readFileSync(join(dir, "bin", "state.json.calls"), "utf8").trim().split("\n").filter(Boolean)
      .map((l) => JSON.parse(l) as { argv: string[] })
      .filter((c) => c.argv.includes("agent") && c.argv.includes("hook") && c.argv.includes("emit"))
      .map((c) => ({ source: c.argv[c.argv.indexOf("--source") + 1]!, event: c.argv[c.argv.indexOf("--event") + 1]! }));
  const setPaneRef = (): void => { store.casAttempt("r1", 1, { pane_ref: undefined }, { pane_ref: ref }); };
  return { dir, store, dbPath, bin, log, cmuxEnv, ref, agentCalls, fake, setPaneRef };
}

test("a herdr attempt sends runner lifecycle events through the fake herdr", async () => {
  const dir = tempDir("maestro-runner-herdr-");
  const store = openStore(join(dir, "maestro.db"));
  const fake = fakeHerdr(join(dir, "bin"));
  const release = join(dir, "release");
  fakeBin(dir, "fake", { waitFor: release });
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: dir };
  store.insertRun({
    id: "r1", role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "/b.md",
    checkout: dir, cwd: dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running",
  });
  const mux = herdrMux({ env, store, runsDir: dir, bin: fake.bin });
  const created = spawnSync(fake.bin, ["workspace", "create", "--label", "maestro", "--cwd", dir, "--no-focus"], { env, encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  const pane = JSON.parse(created.stdout).result.root_pane;
  const ref: HerdrRef = { session: null, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id };
  store.insertAttempt({
    run_id: "r1", n: 1, tier: "t", runtime: "claude", model: "m", argv: [join(dir, "fake")], env,
    mux: "herdr", pane_ref: ref, launched_at: Date.now(), log_path: join(dir, "r1.1.jsonl"),
  });
  const states = () => fake.calls().filter(c => c.argv.includes("report-agent")).map(c => c.argv[c.argv.indexOf("--state") + 1]);
  const child = spawn(process.execPath, [join(import.meta.dirname, "harness.ts"), join(dir, "maestro.db"), "r1", "1"], { env, stdio: "ignore" });
  const exited = new Promise<number | null>(resolve => child.on("exit", resolve));
  try {
    await until(() => states().includes("working"), exited);
    const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, Date.now(), dir);
    await until(() => states().includes("blocked"), exited);
    answer(store, { kind: "controller", checkout: dir }, id, "a", Date.now(), dir);
    await until(() => states().filter(s => s === "working").length >= 2, exited);
    writeFileSync(release, "");
    assert.equal(await exited, 0);
    await until(() => fake.calls().some(c => c.argv.includes("release-agent")));
    assert.deepEqual(states(), ["idle", "working", "blocked", "working"]);
    assert.equal(store.getAttempt("r1", 1)?.exit_code, 0);
  } finally {
    writeFileSync(release, "");
    child.kill("SIGKILL");
    await mux.close(ref);
  }
});

test("a fake worker waits for its release file before exiting", async () => {
  const dir = tempDir("maestro-fake-bin-release-");
  const release = join(dir, "release");
  fakeBin(dir, "fake", { waitFor: release });
  const child = spawn(join(dir, "fake"), [], { stdio: "ignore" });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  try {
    await until(() => existsSync(join(dir, "fake.calls")));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(child.exitCode, null);
    writeFileSync(release, "");
    assert.equal(await exited, 0);
  } finally { child.kill("SIGKILL"); }
});

for (const runtime of ["claude", "codex", "opencode"] as const) {
  test(`${runtime} emits native lifecycle events in order and drives fake agent states`, async () => {
    const s = await setupCmux({ runtime, waitForRelease: true, agentEventDelayMs: 100 });
    const terminal = (s.ref as { surface: string }).surface;
    const events = runtime === "opencode"
      ? ["session.created", "UserPromptSubmit", "permission.asked", "UserPromptSubmit", "session.deleted"]
      : ["SessionStart", "UserPromptSubmit", "PermissionRequest", "UserPromptSubmit", "SessionEnd"];
    try {
      const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: s.cmuxEnv });
      await until(() => s.fake.state().agents[terminal]?.state === "working", done);
      assert.equal(s.fake.state().agents[terminal]?.extra?.agent, runtime);
      const { id } = askQuestion(s.store, { kind: "worker", runId: "r1" }, "q?", undefined, Date.now(), s.dir);
      await until(() => s.fake.state().agents[terminal]?.state === "blocked", done);
      answer(s.store, { kind: "controller", checkout: s.dir }, id, "a", Date.now(), s.dir);
      await until(() => s.agentCalls().length >= 4, done);
      writeFileSync(join(s.dir, "release"), "");
      assert.equal(await done, 0);
      assert.equal(s.fake.state().agents[terminal], undefined);
      assert.deepEqual(s.agentCalls(), events.map((event) => ({ source: runtime, event })));
      assert.deepEqual(s.fake.state().agentHistory[terminal], ["idle", "working", "blocked", "working", "deleted"]);
    } finally { writeFileSync(join(s.dir, "release"), ""); s.fake.closePane((s.ref as { pane: string }).pane); }
  });
}

test("under none, no agent calls are made", async () => {
  const s = setup({ sleep: 50 });
  // An empty env would make the runner's lease snapshot read the user's live ~/.maestro (#374).
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: { MAESTRO_HOME: s.dir } });
  assert.equal(code, 0);
  assert.equal(s.store.getAttempt("r1", 1)!.exit_code, 0);
});

test("a failing agentEvent never changes the exit code", async () => {
  const s = await setupCmux();
  s.fake.freeze();
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: s.cmuxEnv });
  assert.equal(code, 0);
});

test("records worker exit while an agent event is still pending", async () => {
  const s = await setupCmux({ sleepMs: 50, agentEventDelayMs: 3000 });
  const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: s.cmuxEnv });
  await until(() => s.store.getAttempt("r1", 1)?.exit_code === 0);
  // exit_code is recorded before the serialized agent event chain finishes.
  assert.equal(await done, 0);
});

test("Important: the first events after spawn establish identity and working even when the run is already input_required", async () => {
  const s = await setupCmux({ runStatus: "input_required" });
  const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: s.cmuxEnv });
  await until(() => s.agentCalls().length >= 3);
  assert.deepEqual(s.agentCalls().slice(0, 3).map((c) => c.event), ["SessionStart", "UserPromptSubmit", "PermissionRequest"]);
  s.store.casRun("r1", { status: "input_required" }, { status: "running" });
  await done;
});

test("Important: events are serialized in transition order even when a call is slow", async () => {
  const s = await setupCmux({ sleepMs: 1500, agentEventDelayMs: 150 });
  const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: s.cmuxEnv });
  await new Promise((r) => setTimeout(r, 60));
  const { id } = askQuestion(s.store, { kind: "worker", runId: "r1" }, "q?", undefined, Date.now(), s.dir);
  await new Promise((r) => setTimeout(r, 360));
  answer(s.store, { kind: "controller", checkout: s.dir }, id, "a", Date.now(), s.dir);
  await done;
  await until(() => s.agentCalls().length >= 5);
  assert.deepEqual(s.agentCalls().map((c) => c.event), ["SessionStart", "UserPromptSubmit", "PermissionRequest", "UserPromptSubmit", "SessionEnd"]);
});

test("Important: the ref stored AFTER the worker has already exited still emits spawn then end", async () => {
  const s = await setupCmux({ withoutPaneRef: true, sleepMs: 30 });
  const done = runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: s.cmuxEnv });
  // The fake worker (sleepMs: 30) is long gone by the time this fires ~200 ms later,
  // simulating the dispatcher's pane_ref write lagging behind a very fast exit.
  await new Promise((r) => setTimeout(r, 200));
  s.setPaneRef();
  const code = await done;
  assert.equal(code, 0);
  await until(() => s.agentCalls().length >= 3);
  assert.deepEqual(s.agentCalls().map((c) => c.event), ["SessionStart", "UserPromptSubmit", "SessionEnd"]);
});

test("a worker whose pane_ref never arrives within the wait window reports nothing", async () => {
  const s = await setupCmux({ withoutPaneRef: true, sleepMs: 50 });
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, env: s.cmuxEnv });
  assert.equal(code, 0);
  assert.deepEqual(s.agentCalls(), []);
});

test("Important: a frozen now() cannot hang the pane_ref wait; the exit is still recorded and nothing is reported", async () => {
  const s = await setupCmux({ withoutPaneRef: true, sleepMs: 50 });
  const frozen = Date.now();
  // The property is termination, not speed: a wait bounded by the injected clock never
  // ends under a frozen now(). The nominal wait is 2 s of real-timer polls plus a worker
  // spawn, so this cap is generous enough that timer drift on a loaded machine cannot
  // trip it, yet still fails fast (rather than at the suite timeout) on a real hang.
  let hung: NodeJS.Timeout | undefined;
  const code = await Promise.race([
    runAttempt({ store: s.store, runId: "r1", n: 1, now: () => frozen, env: s.cmuxEnv }),
    new Promise<never>((_, reject) => { hung = setTimeout(() => reject(new Error("pane_ref wait hung under a frozen now()")), 15_000); }),
  ]).finally(() => clearTimeout(hung));
  assert.equal(code, 0);
  assert.equal(s.store.getAttempt("r1", 1)!.exit_code, 0);
  assert.deepEqual(s.agentCalls(), []);
});

test("reportCrash emits the runtime end event when the mux has the agent capability and a ref is known", async () => {
  const calls: Array<[unknown, { source: string; event: string }]> = [];
  const mux = {
    name: "cmux", capabilities: new Set(["agent"]),
    async host() { return {}; }, async alive() { return true; }, async close() { return "closed" as const; }, async label() {},
    async agentEvent(ref: unknown, event: { source: string; event: string }) { calls.push([ref, event]); },
  } as unknown as Multiplexer;
  await reportCrash(mux, { surface: "x" }, "opencode");
  assert.deepEqual(calls, [[{ surface: "x" }, { source: "opencode", event: "session.deleted" }]]);
});

test("reportCrash is a no-op without the agent capability or without a ref", async () => {
  let called = false;
  const base = {
    name: "none", async host() { return {}; }, async alive() { return true; }, async close() { return "closed" as const; }, async label() {},
    async agentEvent() { called = true; },
  };
  await reportCrash({ ...base, capabilities: new Set() } as unknown as Multiplexer, { surface: "x" }, "claude");
  await reportCrash({ ...base, capabilities: new Set(["agent"]) } as unknown as Multiplexer, undefined, "claude");
  assert.equal(called, false);
});

test("reportCrash swallows a rejecting agentEvent", async () => {
  const mux = {
    name: "cmux", capabilities: new Set(["agent"]),
    async host() { return {}; }, async alive() { return true; }, async close() { return "closed" as const; }, async label() {},
    async agentEvent() { throw new Error("boom"); },
  } as unknown as Multiplexer;
  await assert.doesNotReject(reportCrash(mux, { surface: "x" }, "claude"));
});

test("reportCrash swallows a synchronous agentEvent failure", async () => {
  const mux = {
    name: "cmux", capabilities: new Set(["agent"]),
    agentEvent() { throw new Error("boom"); },
  } as unknown as Multiplexer;
  await assert.doesNotReject(reportCrash(mux, { surface: "x" }, "codex"));
});

test("Important: installCrashHandlers awaits the end event (capped) before exiting 1", async () => {
  const dir = tempDir("maestro-crash-");
  const marker = join(dir, "reported.marker");
  const child = spawn(process.execPath, [join(import.meta.dirname, "crash-harness.ts"), marker], { stdio: "ignore" });
  const code = await new Promise<number>((resolve) => child.on("exit", (c) => resolve(c ?? -1)));
  assert.equal(code, 1);
  assert.equal(readFileSync(marker, "utf8"), "reported");
});

test("crash end event waits behind a delayed lifecycle event", async () => {
  const dir = tempDir("maestro-crash-order-");
  const marker = join(dir, "events.marker");
  const child = spawn(process.execPath, [join(import.meta.dirname, "crash-harness.ts"), marker, "ordered"], { stdio: "ignore" });
  const code = await new Promise<number>((resolve) => child.on("exit", (c) => resolve(c ?? -1)));
  assert.equal(code, 1);
  assert.equal(readFileSync(marker, "utf8"), "SessionStart\nSessionEnd\n");
});

test("crash exit remains capped when an earlier event never settles", async () => {
  const dir = tempDir("maestro-crash-cap-");
  const marker = join(dir, "crashed-at.marker");
  const child = spawn(process.execPath, [join(import.meta.dirname, "crash-harness.ts"), marker, "stalled"], { stdio: "ignore" });
  const code = await new Promise<number>((resolve) => child.on("exit", (c) => resolve(c ?? -1)));
  const exitedAt = Date.now();
  assert.equal(code, 1);
  // Measure from the harness's own crash mark, not from spawn, so Node startup
  // and TypeScript stripping on a loaded runner do not count against the cap.
  // The cap is 1000 ms (CRASH_REPORT_CAP_MS in src/runner/run.ts); it is written
  // out here so a longer production cap fails this test instead of moving its bounds.
  const elapsed = exitedAt - Number(readFileSync(marker, "utf8"));
  assert.ok(elapsed >= 950, `crash exited after ${elapsed} ms, before the 1000 ms cap`);
  assert.ok(elapsed < 2000, `crash took ${elapsed} ms after the crash mark`);
});

test("#327: prepare and the worker resolve tools through the login shell in the run's cwd", async () => {
  const s = setup({ stdout: "ok" });
  mkdirSync(join(s.dir, "tools", "1.20.4", "bin"), { recursive: true });
  writeFileSync(join(s.dir, ".tool-versions"), "1.20.4");
  const shell = join(s.dir, "login-shell");
  writeFileSync(shell, `#!/bin/sh
[ "$1" = "-i" ] && [ "$2" = "-c" ] && [ $# -eq 3 ] || exit 64
PATH="$PWD/tools/$(cat .tool-versions)/bin:$PATH"; export PATH
exec /bin/sh -c "$3"
`);
  chmodSync(shell, 0o755);
  const prepared = join(s.dir, "prepare.path");
  // The fake worker is `#!/usr/bin/env node`; CI keeps node outside /usr/bin.
  const nodeDir = dirname(process.execPath);
  const { withPrepare } = await import("../../src/dispatch/prepare.ts");
  const argv = withPrepare([s.bin, "a"], [`printf %s "$PATH" > ${prepared}`], s.log);
  s.store.casAttempt("r1", 1, {}, { argv, env: { PATH: `/daemon/elixir-1.20.5/bin:${nodeDir}:/usr/bin:/bin`, SHELL: shell } } as any);
  const code = await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now });
  assert.equal(code, 0);
  const want = `${s.dir}/tools/1.20.4/bin:/daemon/elixir-1.20.5/bin:${nodeDir}:/usr/bin:/bin`;
  assert.equal(readFileSync(prepared, "utf8"), want);
  assert.equal(calls(s)[0].env.PATH, want);
});
