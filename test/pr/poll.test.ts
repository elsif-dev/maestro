import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { prClient } from "../../src/pr/github-pr.ts";
import { poll } from "../../src/pr/poll.ts";
import { fakeGh, type FakeGhState } from "../helpers/fake-gh.ts";
import { tempDir } from "../helpers/tmp.ts";

function fixture(t: { after: (fn: () => void) => void }, init?: Partial<FakeGhState>) {
  const dir = tempDir("pr-poll-gh-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGh(dir, init);
  const client = prClient({ repo: "o/r", env: { PATH: process.env.PATH ?? "" }, bin: fake.bin });
  return { fake, client };
}

function fakeClock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => { sleeps.push(ms); now += ms; },
    sleeps,
  };
}

function logDirFixture(t: { after: (fn: () => void) => void }) {
  const dir = tempDir("pr-poll-log-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("green after pending", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 1, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head1" }],
    checks: {
      head1: [
        [{ name: "ci", status: "in_progress", conclusion: null, details_url: null, html_url: "u", started_at: "t1" }],
        [{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t2" }],
      ],
    },
    refs: { main: "basesha1" },
  });
  const clock = fakeClock();
  const emitted: Record<string, unknown>[] = [];
  const report = await poll({
    client, pr: 1, head: "head1", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run1",
    now: clock.now, sleep: clock.sleep, emit: (line) => emitted.push(line as Record<string, unknown>),
  });
  assert.equal(report.verdict, "green");
  assert.equal(emitted.filter((e) => e.type === "tick").length, 2);
});

test("red saves trimmed log and base state", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 2, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head2" }],
    checks: {
      head2: [[{
        name: "build", status: "completed", conclusion: "failure",
        details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/789", started_at: "t1",
      }]],
      basesha2: [[{ name: "build", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]],
    },
    jobLogs: { "789": "line1\nError: boom\n" },
    refs: { main: "basesha2" },
  });
  const clock = fakeClock();
  const logDir = logDirFixture(t);
  const report = await poll({
    client, pr: 2, head: "head2", intervalMs: 10, appearMs: 1000,
    logDir, logPrefix: "run2",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "red");
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0]?.base, "pass");
  const path = report.checks[0]?.log;
  assert.ok(path && existsSync(path));
  assert.match(readFileSync(path!, "utf8"), /Error:/);
});

test("red lists still-pending checks", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 3, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head3" }],
    checks: {
      head3: [[
        { name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: "u", started_at: "t1" },
        { name: "lint", status: "in_progress", conclusion: null, details_url: null, html_url: "u", started_at: "t1" },
      ]],
    },
    refs: { main: "basesha3" },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 3, head: "head3", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run3",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "red");
  assert.deepEqual(report.pending, ["lint"]);
});

test("merged and closed end the loop", async t => {
  const { client } = fixture(t, {
    pulls: [
      { number: 4, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: true, sha: "head4", mergeSha: "deadbeef" },
      { number: 5, head: "feat", base: "main", title: "t", body: "b", state: "closed", merged: false, sha: "head5" },
    ],
  });
  const clock = fakeClock();
  const merged = await poll({
    client, pr: 4, head: "head4", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run4",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(merged.verdict, "merged");
  assert.equal(merged.merge_sha, "deadbeef");
  const closed = await poll({
    client, pr: 5, head: "head5", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run5",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(closed.verdict, "closed");
  assert.equal(closed.merge_sha, undefined);
});

test("untilMerged treats green as non-terminal, polling until merged", async t => {
  const { fake, client } = fixture(t, {
    pulls: [{ number: 24, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head24" }],
    checks: {
      head24: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t1" }]],
    },
  });
  const clock = fakeClock();
  const emitted: Record<string, unknown>[] = [];
  let flipped = false;
  const sleep = async (ms: number) => {
    await clock.sleep(ms);
    if (!flipped && emitted.some((e) => e.type === "tick")) {
      flipped = true;
      fake.set({ pulls: [{ number: 24, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: true, sha: "head24" }] });
    }
  };
  const report = await poll({
    client, pr: 24, head: "head24", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run24", untilMerged: true,
    now: clock.now, sleep, emit: (line) => emitted.push(line as Record<string, unknown>),
  });
  assert.equal(report.verdict, "merged");
  assert.ok(emitted.some((e) => e.type === "tick"), "a green tick was emitted before merging");
});

test("untilMerged treats no_checks as non-terminal, polling until merged", async t => {
  const { fake, client } = fixture(t, {
    pulls: [{ number: 26, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head26" }],
  });
  const clock = fakeClock();
  const emitted: Record<string, unknown>[] = [];
  let flipped = false;
  const sleep = async (ms: number) => {
    await clock.sleep(ms);
    if (!flipped && emitted.some((e) => e.type === "tick")) {
      flipped = true;
      fake.set({ pulls: [{ number: 26, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: true, sha: "head26" }] });
    }
  };
  const report = await poll({
    client, pr: 26, head: "head26", intervalMs: 10, appearMs: 0, untilMerged: true,
    logDir: logDirFixture(t), logPrefix: "run26",
    now: clock.now, sleep, emit: (line) => emitted.push(line as Record<string, unknown>),
  });
  assert.equal(report.verdict, "merged");
  assert.ok(emitted.some((e) => e.type === "tick"), "a no_checks tick was emitted before merging");
});

test("untilMerged still returns red immediately", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 25, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head25" }],
    checks: {
      head25: [[{ name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: "u", started_at: "t1" }]],
    },
    refs: { main: "basesha25" },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 25, head: "head25", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run25", untilMerged: true,
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "red");
});

test("head moved", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 6, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "newsha" }],
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 6, head: "oldsha", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run6",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "head_moved");
});

test("no checks after appear window", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 7, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head7" }],
  });
  const clock = fakeClock();
  const emitted: Record<string, unknown>[] = [];
  const report = await poll({
    client, pr: 7, head: "head7", intervalMs: 30000, appearMs: 60000,
    logDir: logDirFixture(t), logPrefix: "run7",
    now: clock.now, sleep: clock.sleep, emit: (line) => emitted.push(line as Record<string, unknown>),
  });
  assert.equal(report.verdict, "no_checks");
  assert.equal(emitted.filter((e) => e.type === "tick").length, 3);
});

test("transient error backs off and retries", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 8, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head8" }],
    checks: {
      head8: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]],
    },
    failOnce: { path: "repos/o/r/pulls/", stderr: "gh: API rate limit exceeded (HTTP 403)", exit: 1 },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 8, head: "head8", intervalMs: 30000, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run8",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(clock.sleeps[0], 30000);
  assert.equal(report.verdict, "green");
});

test("gh failing to parse a truncated 5xx body is retried, not an error verdict (#416)", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 8, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head8" }],
    checks: {
      head8: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]],
    },
    failOnce: { path: "repos/o/r/commits/head8/check-runs", stderr: "unexpected end of JSON input", exit: 1 },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 8, head: "head8", intervalMs: 30000, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run8",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "green");
  assert.equal(clock.sleeps[0], 30000);
});

test("stale poll exits with an error verdict before another poll iteration", async t => {
  const { client } = fixture(t);
  const report = await poll({
    client, pr: 9, head: "head9", intervalMs: 10, appearMs: 100,
    logDir: logDirFixture(t), logPrefix: "run9", now: () => 0,
    sleep: async () => {}, emit: () => {}, stale: () => "Maestro was rebuilt during this watch; run pr_watch again.",
  });
  assert.equal(report.verdict, "error");
  assert.equal(report.message, "Maestro was rebuilt during this watch; run pr_watch again.");
  assert.deepEqual(report.checks, []);
});

test("a transient error downloading the log in the red branch is non-fatal and does not retry the tick", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 11, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head11" }],
    checks: {
      head11: [[{
        name: "build", status: "completed", conclusion: "failure",
        details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/999", started_at: "t1",
      }]],
      basesha11: [[]],
    },
    jobLogs: { "999": "line1\nError: boom\n" },
    refs: { main: "basesha11" },
    failOnce: { path: "repos/o/r/actions/jobs/", stderr: "gh: API rate limit exceeded (HTTP 403)", exit: 1 },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 11, head: "head11", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run11",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(clock.sleeps.length, 0, "the whole tick is not retried just because the log download failed once");
  assert.equal(report.verdict, "red");
  assert.equal(report.checks[0]?.log, undefined);
});

test("fatal error in the red branch is an error verdict", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 12, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head12" }],
    checks: {
      head12: [[{ name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: "u", started_at: "t1" }]],
    },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 12, head: "head12", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run12",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "error");
  assert.ok(report.message);
});

test("auth failure is an error verdict", async t => {
  const { client } = fixture(t, { loggedOut: true });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 9, head: "head9", intervalMs: 30000, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run9",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "error");
  assert.match(report.message ?? "", /auth login/);
  assert.equal(clock.sleeps.length, 0);
});

test("a job log over 1 MiB is saved in full", async t => {
  const bigLines = Array.from({ length: 150_000 }, (_, i) => `line ${i}`);
  bigLines.push("Error: boom");
  const bigLog = bigLines.join("\n");
  assert.ok(Buffer.byteLength(bigLog) > 1024 * 1024, "the fixture log must exceed the default 1 MiB maxBuffer");
  const { client } = fixture(t, {
    pulls: [{ number: 20, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head20" }],
    checks: {
      head20: [[{
        name: "build", status: "completed", conclusion: "failure",
        details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/9001", started_at: "t1",
      }]],
      basesha20: [[]],
    },
    jobLogs: { "9001": bigLog },
    refs: { main: "basesha20" },
  });
  const clock = fakeClock();
  const logDir = logDirFixture(t);
  const report = await poll({
    client, pr: 20, head: "head20", intervalMs: 10, appearMs: 1000,
    logDir, logPrefix: "run20",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "red");
  const path = report.checks[0]?.log;
  assert.ok(path && existsSync(path));
  assert.match(readFileSync(path!, "utf8"), /Error: boom/);
});

test("a failing log download still yields red, without a log, and does not retry the tick", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 21, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head21" }],
    checks: {
      head21: [[{
        name: "build", status: "completed", conclusion: "failure",
        details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/9002", started_at: "t1",
      }]],
      basesha21: [[]],
    },
    refs: { main: "basesha21" },
    failOnce: { path: "repos/o/r/actions/jobs/", stderr: "gh: log not found (HTTP 404)", exit: 1 },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 21, head: "head21", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run21",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "red");
  assert.equal(report.checks[0]?.log, undefined);
  assert.equal(clock.sleeps.length, 0, "the log failure does not retry the whole tick");
});

test("missing gh binary is a fatal error, not retried", async t => {
  const dir = tempDir("pr-poll-missing-gh-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const client = prClient({ repo: "o/r", env: { PATH: process.env.PATH ?? "" }, bin: join(dir, "no-such-gh") });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 1, head: "head1", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "runX",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "error");
  assert.match(report.message ?? "", /not found/);
  assert.equal(clock.sleeps.length, 0);
});

test("bad credentials is a fatal error, not retried", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 22, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head22" }],
    failOnce: { path: "repos/o/r/pulls/", stderr: "gh: Bad credentials (HTTP 401)", exit: 1 },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 22, head: "head22", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run22",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "error");
  assert.match(report.message ?? "", /Bad credentials/);
  assert.equal(clock.sleeps.length, 0);
});

test("a failed check within its rerun window is treated as pending, not red", async t => {
  const { client } = fixture(t, {
    pulls: [{ number: 23, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false, sha: "head23" }],
    checks: {
      head23: [
        [{ name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: "u", started_at: "2026-01-01T00:00:00Z" }],
        [{ name: "build", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "2026-01-01T00:05:00Z" }],
      ],
    },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 23, head: "head23", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run23",
    rerunAfter: { build: Date.parse("2026-01-01T00:02:00Z") },
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "green");
});

test("review decision is reported", async t => {
  const { client } = fixture(t, {
    pulls: [{
      number: 10, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: false,
      sha: "head10", review_decision: "CHANGES_REQUESTED",
    }],
    checks: {
      head10: [[{ name: "ci", status: "completed", conclusion: "success", details_url: null, html_url: "u", started_at: "t" }]],
    },
  });
  const clock = fakeClock();
  const report = await poll({
    client, pr: 10, head: "head10", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run10",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(report.verdict, "green");
  assert.equal(report.review_decision, "CHANGES_REQUESTED");
});
