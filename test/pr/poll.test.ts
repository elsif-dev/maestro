import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prClient } from "../../src/pr/github-pr.ts";
import { poll } from "../../src/pr/poll.ts";
import { fakeGh, type FakeGhState } from "../helpers/fake-gh.ts";

function fixture(t: { after: (fn: () => void) => void }, init?: Partial<FakeGhState>) {
  const dir = mkdtempSync(join(tmpdir(), "pr-poll-gh-"));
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
  const dir = mkdtempSync(join(tmpdir(), "pr-poll-log-"));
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
      { number: 4, head: "feat", base: "main", title: "t", body: "b", state: "open", merged: true, sha: "head4" },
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
  const closed = await poll({
    client, pr: 5, head: "head5", intervalMs: 10, appearMs: 1000,
    logDir: logDirFixture(t), logPrefix: "run5",
    now: clock.now, sleep: clock.sleep, emit: () => {},
  });
  assert.equal(closed.verdict, "closed");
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

test("transient error in the red branch backs off and still reports red", async t => {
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
  assert.equal(clock.sleeps[0], 10);
  assert.equal(report.verdict, "red");
  const path = report.checks[0]?.log;
  assert.ok(path && existsSync(path));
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
