import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run, Store } from "../../src/store/store.ts";
import {
  BODY_MAX_BYTES, InboxError, answer, askQuestion, askStatus, expireOverdue, fillerQuestion, openQuestions, readInbox, send, waitAnswer,
} from "../../src/inbox/inbox.ts";
import { tempDir } from "../helpers/tmp.ts";

function tmpDb(): string { return join(tempDir("maestro-inbox-db-"), "db.sqlite"); }

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id, role: "impl", requested_tier: "luna", label: "l", tags: {}, brief_path: "b", checkout: "c", cwd: "w",
    timeout_s: 3600, deadline_at: 1_000_000, created_at: 1, status: "running", ...overrides,
  };
}

function setup(): { store: Store; runsDir: string } {
  const store = openStore(tmpDb());
  return { store, runsDir: tempDir("maestro-inbox-runs-") };
}

test("fillerQuestion rejects empty, placeholder, wait, and exact filler bodies", () => {
  const filler = [
    "", "   ",
    "placeholder", "Placeholder!", "status check placeholder", "a placeholder note",
    "waiting-for-test", "wait for tests", "WAIT FOR TESTS!", "waiting for test",
    "test", "testing", "ping", "noop", "no-op", "no op", "NO_OP",
    "wait", "waiting", "sleep", "pause", "continue", "tbd", "todo", "  wait  ",
  ];
  for (const body of filler) assert.equal(fillerQuestion(body), true, body);
  const real = [
    "which approach?", "Is the login flow ready?", "test the login flow",
    "waiting for the full suite to finish", "please continue with the migration",
    "Can we wait?", "waitress", "myplaceholder",
    "Which placeholder should the form use?", "Is this a placeholder implementation?",
  ];
  for (const body of real) assert.equal(fillerQuestion(body), false, body);
});

test("askQuestion sets the run to input_required and caps deadline_s at the run's deadline_at", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1", { deadline_at: 2000 }));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "need help", undefined, 1000, runsDir);
  assert.equal(store.getRun("r1")?.status, "input_required");
  const msg = store.getMessage(id)!;
  // default 1800s would be 1000+1_800_000, but the run's deadline_at (2000) wins.
  assert.equal(msg.deadline_at, 2000);
});

test("controller inboxes and answers are scoped to their checkout", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("worker-b", { controller: "/repo/b", checkout: "/repo/role-worktree" }));
  const { id: note } = send(store, { kind: "worker", runId: "worker-b" }, "controller", "note", "from B", 1000, runsDir);
  const { id: question } = askQuestion(store, { kind: "worker", runId: "worker-b" }, "help?", undefined, 1000, runsDir);
  assert.deepEqual(readInbox(store, { kind: "controller", checkout: "/repo/a" }, 1100), []);
  assert.deepEqual(readInbox(store, { kind: "controller", checkout: "/repo/b" }, 1100).map((item) => item.id).sort(), [note, question].sort());
  assert.throws(() => answer(store, { kind: "controller", checkout: "/repo/a" }, question, "no", 1200, runsDir), /not found/);
  answer(store, { kind: "controller", checkout: "/repo/b" }, question, "yes", 1200, runsDir);
  assert.deepEqual(askStatus(store, { kind: "worker", runId: "worker-b" }, question, 1300), { status: "answered", id: question, answer: "yes" });
});

test("askQuestion caps at now + deadline_s when that is tighter than the run's deadline", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1", { deadline_at: 1_000_000_000 }));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "need help", 10, 1000, runsDir);
  assert.equal(store.getMessage(id)!.deadline_at, 1000 + 10_000);
});

test("askQuestion writes an oversized body to a file and stores a stub", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const body = "x".repeat(BODY_MAX_BYTES + 1);
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, body, undefined, 1000, runsDir);
  const msg = store.getMessage(id)!;
  assert.ok(msg.body.length < BODY_MAX_BYTES);
  assert.equal(msg.body_path, join(runsDir, `${id}.body.md`));
  assert.ok(existsSync(msg.body_path!));
  assert.equal(readFileSync(msg.body_path!, "utf8"), body);
});

test("answer writes an oversized body to a file and stores a stub", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id: questionId } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  const body = "y".repeat(BODY_MAX_BYTES + 1);
  const { id } = answer(store, { kind: "controller", checkout: "c" }, questionId, body, 1500, runsDir);
  const msg = store.getMessage(id)!;
  assert.ok(msg.body.length < BODY_MAX_BYTES);
  assert.equal(msg.body_path, join(runsDir, `${id}.body.md`));
  assert.equal(readFileSync(msg.body_path!, "utf8"), body);
});

test("send writes an oversized body to a file and stores a stub", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const body = "z".repeat(BODY_MAX_BYTES + 1);
  const { id } = send(store, { kind: "controller", checkout: "c" }, "r1", "note", body, 1000, runsDir);
  const msg = store.getMessage(id)!;
  assert.ok(msg.body.length < BODY_MAX_BYTES);
  assert.equal(msg.body_path, join(runsDir, `${id}.body.md`));
  assert.equal(readFileSync(msg.body_path!, "utf8"), body);
});

test("answer moves the question to answered and the run back to running", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  assert.equal(store.getRun("r1")?.status, "input_required");
  answer(store, { kind: "controller", checkout: "c" }, id, "a!", 1500, runsDir);
  assert.equal(store.getRun("r1")?.status, "running");
  const status = askStatus(store, { kind: "worker", runId: "r1" }, id, 1600);
  assert.deepEqual(status, { status: "answered", id, answer: "a!" });
});

test("answering twice gives an InboxError mentioning already answered", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  answer(store, { kind: "controller", checkout: "c" }, id, "a!", 1500, runsDir);
  assert.throws(
    () => answer(store, { kind: "controller", checkout: "c" }, id, "a2!", 1600, runsDir),
    (e: unknown) => e instanceof InboxError && /already answered/.test(e.message),
  );
});

test("two processes answer the same question at once; exactly one answer is stored", async () => {
  const runsDir = tempDir("maestro-inbox-runs-");
  const p = tmpDb();
  const seeded = openStore(p);
  seeded.insertRun(run("r1"));
  const question = askQuestion(seeded, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  seeded.close();

  const inboxUrl = new URL("../../src/inbox/inbox.ts", import.meta.url).href;
  const storeUrl = new URL("../../src/store/sqlite.ts", import.meta.url).href;
  const script = `
    import { openStore } from ${JSON.stringify(storeUrl)};
    import { answer } from ${JSON.stringify(inboxUrl)};
    const s = openStore(process.argv[1]);
    try {
      const r = answer(s, { kind: "controller", checkout: "c" }, process.argv[2], "answer-" + process.pid, Number(process.argv[3]), process.argv[4]);
      console.log(JSON.stringify({ ok: true, id: r.id }));
    } catch (e) {
      console.log(JSON.stringify({ ok: false, message: e.message }));
    }
    s.close();
  `;
  const results = await Promise.all([0, 1].map(() => new Promise<{ ok: boolean; message?: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, p, question.id, "2000", runsDir]);
    let out = ""; let err = "";
    child.stdout.on("data", (d) => out += d);
    child.stderr.on("data", (d) => err += d);
    child.on("close", (code) => code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(err)));
  })));
  const oks = results.filter((r) => r.ok);
  const fails = results.filter((r) => !r.ok);
  assert.equal(oks.length, 1);
  assert.equal(fails.length, 1);
  assert.match(fails[0]!.message!, /already answered/);
});

test("expireOverdue marks an overdue question expired and returns the run to running", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", 10, 1000, runsDir);
  assert.equal(store.getRun("r1")?.status, "input_required");
  expireOverdue(store, 1000 + 10_000 + 1);
  assert.equal(store.getRun("r1")?.status, "running");
  assert.deepEqual(askStatus(store, { kind: "worker", runId: "r1" }, id, 1000 + 10_000 + 1), { status: "expired", id });
});

test("once a run concludes, askStatus on its question returns expired", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  store.casRun("r1", { concluded_at: undefined }, { concluded_at: 1200, status: "stopped" });
  assert.deepEqual(askStatus(store, { kind: "worker", runId: "r1" }, id, 1300), { status: "expired", id });
});

test("askQuestion rejects a concluded run and leaves no open question behind", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  store.casRun("r1", { concluded_at: undefined }, { concluded_at: 1200, status: "done" });
  assert.throws(
    () => askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1300, runsDir),
    InboxError,
  );
  assert.equal(store.deliveries({ recipient: "controller", kind: "question", states: ["sent", "delivered"] }).length, 0);
  assert.equal(store.getRun("r1")?.status, "done");
});

test("askStatus refuses a worker reading another run's question", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  store.insertRun(run("r2"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  assert.throws(() => askStatus(store, { kind: "worker", runId: "r2" }, id, 1100), InboxError);
  // the owning worker, and the controller, can both still read it.
  assert.deepEqual(askStatus(store, { kind: "worker", runId: "r1" }, id, 1100), { status: "pending", id });
  assert.deepEqual(askStatus(store, { kind: "controller", checkout: "c" }, id, 1100), { status: "pending", id });
});

test("waitAnswer resolves pending after maxMs with a fake clock", async () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 0, runsDir);
  // A fake clock that advances 100ms of simulated time per read, independent of real wall-clock time.
  let fakeNow = 0;
  const now = () => { const v = fakeNow; fakeNow += 100; return v; };
  const result = await waitAnswer(store, { kind: "worker", runId: "r1" }, id, now, 500, 5);
  assert.deepEqual(result, { status: "pending", id });
});

test("Important 2: askStatus marks a returned answer delivered, so it does not stay 'sent' forever", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  answer(store, { kind: "controller", checkout: "c" }, id, "here!", 1100, runsDir);
  // Before the worker reads the status, the answer delivery to it is still 'sent'.
  assert.equal(store.deliveries({ recipient: "r1", kind: "answer", states: ["sent"] }).length, 1);
  const status = askStatus(store, { kind: "worker", runId: "r1" }, id, 1200);
  assert.deepEqual(status, { status: "answered", id, answer: "here!" });
  // askStatus returning the answer must deliver it: a later read should not see it as new, or sent-but-unread.
  assert.equal(store.deliveries({ recipient: "r1", kind: "answer", states: ["sent"] }).length, 0);
  assert.equal(readInbox(store, { kind: "worker", runId: "r1" }, 1300).length, 0);
});

test("waitAnswer resolves answered as soon as another connection answers", async () => {
  const dbPath = tmpDb();
  const runsDir = tempDir("maestro-inbox-runs-");
  // dataVersion only reports writes from *other* connections, so the waiter and the answerer use separate handles.
  const waiter = openStore(dbPath);
  const answerer = openStore(dbPath);
  const start = Date.now();
  waiter.insertRun(run("r1", { deadline_at: start + 1_000_000 }));
  const { id } = askQuestion(waiter, { kind: "worker", runId: "r1" }, "q?", undefined, start, runsDir);
  const now = () => Date.now();
  const promise = waitAnswer(waiter, { kind: "worker", runId: "r1" }, id, now, 5000, 10);
  setTimeout(() => answer(answerer, { kind: "controller", checkout: "c" }, id, "here!", Date.now(), runsDir), 30);
  const result = await promise;
  assert.deepEqual(result, { status: "answered", id, answer: "here!" });
});

test("waitAnswer resolves expired when the deadline passes during the wait, with no other write", async () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", 1, 1000, runsDir);
  let fakeNow = 1000;
  const now = () => { const v = fakeNow; fakeNow += 100; return v; };
  // deadline is at 1000 + 1_000 = 2000ms; maxMs is well past that, pollMs is small.
  const result = await waitAnswer(store, { kind: "worker", runId: "r1" }, id, now, 5000, 5);
  assert.deepEqual(result, { status: "expired", id });
});

test("Minor: waitAnswer stops polling once its signal aborts, so a closed store is never touched afterward", async () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1", { deadline_at: Date.now() + 1_000_000 }));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, Date.now(), runsDir);
  const controller = new AbortController();
  const now = Date.now;
  const promise = waitAnswer(store, { kind: "worker", runId: "r1" }, id, now, 10_000, 5, controller.signal);
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  store.close();
  // If waitAnswer still polled after the abort, the next tick's dataVersion() call on the
  // closed store would throw inside a setTimeout callback, an uncaught exception.
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(await promise, { status: "pending", id });
});

test("a worker sending to anything but controller is refused", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  assert.throws(
    () => send(store, { kind: "worker", runId: "r1" }, "r2", "note", "hi", 1000, runsDir),
    (e: unknown) => e instanceof InboxError && e.message === "inbox: workers may only message their controller",
  );
});

test("the controller sending to an unknown or concluded run gets an InboxError", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  store.casRun("r1", { concluded_at: undefined }, { concluded_at: 1200, status: "done" });
  assert.throws(() => send(store, { kind: "controller", checkout: "c" }, "unknown-run", "note", "hi", 1000, runsDir), InboxError);
  assert.throws(() => send(store, { kind: "controller", checkout: "c" }, "r1", "note", "hi", 1000, runsDir), InboxError);
});

test("a worker of an unknown run cannot send an unscoped controller note", () => {
  const { store, runsDir } = setup();
  assert.throws(() => send(store, { kind: "worker", runId: "ghost" }, "controller", "note", "hi", 1000, runsDir), /unknown run ghost/);
  assert.deepEqual(store.deliveries({ recipient: "controller" }), []);
});

test("readInbox returns only sent deliveries, marks them delivered, and fills framed", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = send(store, { kind: "controller", checkout: "c" }, "r1", "note", "hello worker", 1000, runsDir);
  const first = readInbox(store, { kind: "worker", runId: "r1" }, 1100);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.id, id);
  assert.match(first[0]!.framed, /<maestro-message id="m_[0-9a-f]{12}" kind="note" from="controller" untrusted="true">/);
  assert.match(first[0]!.framed, /hello worker/);
  assert.equal(readInbox(store, { kind: "worker", runId: "r1" }, 1200).length, 0);
  assert.equal(readInbox(store, { kind: "worker", runId: "r1" }, 1200, { all: true }).length, 1);
});

test("readInbox keeps an open question visible to the controller across repeated reads", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  const { id } = askQuestion(store, { kind: "worker", runId: "r1" }, "q?", undefined, 1000, runsDir);
  const first = readInbox(store, { kind: "controller", checkout: "c" }, 1100);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.id, id);
  // a second read must still surface the unanswered question, not just the first time it was delivered.
  const second = readInbox(store, { kind: "controller", checkout: "c" }, 1200);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.id, id);
  // once answered, it no longer shows up as an open item.
  answer(store, { kind: "controller", checkout: "c" }, id, "a!", 1300, runsDir);
  const third = readInbox(store, { kind: "controller", checkout: "c" }, 1400);
  assert.equal(third.length, 0);
});

test("openQuestions excludes expired and answered questions", () => {
  const { store, runsDir } = setup();
  store.insertRun(run("r1"));
  store.insertRun(run("r2"));
  store.insertRun(run("r3"));
  const q1 = askQuestion(store, { kind: "worker", runId: "r1" }, "open", undefined, 1000, runsDir);
  const q2 = askQuestion(store, { kind: "worker", runId: "r2" }, "expiring", 5, 1000, runsDir);
  const q3 = askQuestion(store, { kind: "worker", runId: "r3" }, "answered", undefined, 1000, runsDir);
  answer(store, { kind: "controller", checkout: "c" }, q3.id, "done", 1100, runsDir);
  const result = openQuestions(store, ["r1", "r2", "r3"], 1000 + 5_000 + 1);
  assert.deepEqual(result.map((q) => q.id), [q1.id]);
  void q2;
});
