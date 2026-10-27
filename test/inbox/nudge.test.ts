import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import type { Who } from "../../src/inbox/inbox.ts";
import { tempDir } from "../helpers/tmp.ts";
import { pendingReminder } from "../../src/inbox/nudge.ts";
import { send, askQuestion, readInbox, answer } from "../../src/inbox/inbox.ts";

function tmpDb(): string { return join(tempDir("maestro-nudge-"), "db.sqlite"); }

function run(id: string, checkout: string): Store {
  const store = openStore(tmpDb());
  store.insertRun({
    id, role: "impl", requested_tier: "luna", label: "l", tags: {},
    brief_path: "b", checkout, cwd: "w", timeout_s: 60, deadline_at: 2000,
    created_at: 1, status: "running"
  });
  return store;
}

test("controller reminder does not include another checkout's pending notes", () => {
  const store = run("worker-b", "/role-worktree");
  store.insertRun({ id: "worker-a", role: "impl", requested_tier: "luna", label: "l", tags: {},
    brief_path: "b", checkout: "/role-worktree-a", controller: "/a", cwd: "w", timeout_s: 60,
    deadline_at: 2000, created_at: 1, status: "running" });
  store.casRun("worker-b", {}, { controller: "/b" });
  send(store, worker(store, "worker-b"), "controller", "note", "private to B", 100, "/tmp");
  assert.equal(pendingReminder(store, { kind: "controller", checkout: "/a" }, { now: 200, checkout: "/a", event: "PostToolUse" }), undefined);
  assert.match(pendingReminder(store, { kind: "controller", checkout: "/b" }, { now: 200, checkout: "/b", event: "PostToolUse" })?.text ?? "", /1 note from worker-b/);
  store.close();
});

function controller(_store: Store, checkout = "/checkout"): Who { return { kind: "controller", checkout }; }
function worker(store: Store, runId: string): Who { return { kind: "worker", runId }; }

test("silent when nothing is pending", () => {
  const store = run("r1", "/checkout");
  const r = pendingReminder(store, worker(store, "r1"), { now: 100, event: "PostToolUse" });
  assert.equal(r, undefined);
  store.close();
});

test("reminds once per new message", () => {
  const store = run("r1", "/checkout");
  send(store, controller(store), "r1", "note", "hello", 100, "/tmp");
  // First call reminds
  const r1 = pendingReminder(store, worker(store, "r1"), { now: 200, event: "PostToolUse" });
  assert.equal(r1?.text, "Maestro: 1 unread message from your controller (1 note). Call the maestro `inbox` tool now.");
  assert.equal(r1?.blockStop, false);
  // Second call is silent
  const r2 = pendingReminder(store, worker(store, "r1"), { now: 300, event: "PostToolUse" });
  assert.equal(r2, undefined);
  store.close();
});

test("a newer message reminds again and counts all pending", () => {
  const store = run("r1", "/checkout");
  send(store, controller(store), "r1", "note", "hello", 100, "/tmp");
  pendingReminder(store, worker(store, "r1"), { now: 200, event: "PostToolUse" });
  // New message arrives
  send(store, controller(store), "r1", "fix-request", "fix it", 250, "/tmp");
  // Reminds again with both messages
  const r = pendingReminder(store, worker(store, "r1"), { now: 300, event: "PostToolUse" });
  assert.equal(r?.text, "Maestro: 2 unread messages from your controller (1 note, 1 fix-request). Call the maestro `inbox` tool now.");
  assert.equal(r?.blockStop, false);
  store.close();
});

test("delivered messages never remind", () => {
  const store = run("r1", "/checkout");
  send(store, controller(store), "r1", "note", "hello", 100, "/tmp");
  // Read inbox before hook fires - marks delivered
  readInbox(store, worker(store, "r1"), 150);
  // Hook should be silent
  const r = pendingReminder(store, worker(store, "r1"), { now: 200, event: "PostToolUse" });
  assert.equal(r, undefined);
  store.close();
});

test("Stop blocks only for fix-request or stop", () => {
  const store = run("r1", "/checkout");
  // Note alone - no block
  send(store, controller(store), "r1", "note", "hello", 100, "/tmp");
  let r = pendingReminder(store, worker(store, "r1"), { now: 200, event: "Stop" });
  assert.equal(r, undefined);
  // Fix-request - blocks
  send(store, controller(store), "r1", "fix-request", "fix it", 150, "/tmp");
  r = pendingReminder(store, worker(store, "r1"), { now: 200, event: "Stop" });
  assert.equal(r?.blockStop, true);
  assert.equal(r?.text, "Maestro: 2 unread messages from your controller (1 note, 1 fix-request). Call the maestro `inbox` tool now. Do this before you finish.");
  // After readInbox, no block
  readInbox(store, worker(store, "r1"), 250);
  r = pendingReminder(store, worker(store, "r1"), { now: 300, event: "Stop" });
  assert.equal(r, undefined);
  store.close();
});

test("Stop does not consume the reminder", () => {
  const store = run("r1", "/checkout");
  send(store, controller(store), "r1", "fix-request", "fix it", 100, "/tmp");
  // Stop blocks
  const r1 = pendingReminder(store, worker(store, "r1"), { now: 200, event: "Stop" });
  assert.equal(r1?.blockStop, true);
  // PostToolUse still reminds
  const r2 = pendingReminder(store, worker(store, "r1"), { now: 300, event: "PostToolUse" });
  assert.ok(r2?.text?.includes("1 fix-request"));
  assert.equal(r2?.blockStop, false);
  store.close();
});

test("controller counts only runs from its checkout", () => {
  const store = run("r1", "/a");
  store.insertRun({
    id: "r2", role: "impl", requested_tier: "luna", label: "l", tags: {},
    brief_path: "b", checkout: "/b", cwd: "w", timeout_s: 60, deadline_at: 2000,
    created_at: 1, status: "running"
  });
  askQuestion(store, worker(store, "r1"), "q1", undefined, 100, "/tmp");
  askQuestion(store, worker(store, "r2"), "q2", undefined, 100, "/tmp");
  // Checkout /a only sees r1
  const r = pendingReminder(store, controller(store, "/a"), { now: 200, checkout: "/a", event: "PostToolUse" });
  assert.equal(r?.text, "Maestro: 1 pending message from your workers (1 question from r1). Call the maestro `inbox` tool, then `answer` any questions.");
  // No checkout gives undefined
  const r2 = pendingReminder(store, controller(store, "/a"), { now: 200, checkout: undefined, event: "PostToolUse" });
  assert.equal(r2, undefined);
  store.close();
});

test("controller keeps counting an open question until answered", () => {
  const store = run("r1", "/checkout");
  const { id: questionId } = askQuestion(store, worker(store, "r1"), "q1", undefined, 100, "/tmp");
  // First reminder
  const r1 = pendingReminder(store, controller(store, "/checkout"), { now: 200, checkout: "/checkout", event: "PostToolUse" });
  assert.ok(r1?.text?.includes("1 question from r1"));
  // New note from worker arrives, reminds again with both
  send(store, worker(store, "r1"), "controller", "note", "hello", 250, "/tmp");
  const r2 = pendingReminder(store, controller(store, "/checkout"), { now: 300, checkout: "/checkout", event: "PostToolUse" });
  assert.equal(r2?.text, "Maestro: 2 pending messages from your workers (1 question from r1, 1 note from r1). Call the maestro `inbox` tool, then `answer` any questions.");
  // Answer the question
  answer(store, { kind: "controller", checkout: "/checkout" }, questionId, "done", 400, "/tmp");
  // Question is gone, note was already reminded -> silent (no new message)
  const r3 = pendingReminder(store, controller(store, "/checkout"), { now: 500, checkout: "/checkout", event: "PostToolUse" });
  assert.equal(r3, undefined);
  store.close();
});
test("controller groups by kind and sender, pluralizing the kind", () => {
  const store = run("r1", "/c");
  store.insertRun({
    id: "r:2", role: "impl", requested_tier: "luna", label: "l", tags: {},
    brief_path: "b", checkout: "/c", cwd: "w", timeout_s: 60, deadline_at: 2000,
    created_at: 1, status: "running"
  });
  send(store, worker(store, "r:2"), "controller", "note", "a", 100, "/tmp");
  askQuestion(store, worker(store, "r1"), "q", undefined, 110, "/tmp");
  send(store, worker(store, "r:2"), "controller", "note", "b", 120, "/tmp");
  const r = pendingReminder(store, controller(store, "/c"), { now: 200, checkout: "/c", event: "UserPromptSubmit" });
  assert.equal(r?.text, "Maestro: 3 pending messages from your workers (2 notes from r:2, 1 question from r1). Call the maestro `inbox` tool, then `answer` any questions.");
  store.close();
});

test("controller Stop is always silent", () => {
  const store = run("r1", "/c");
  askQuestion(store, worker(store, "r1"), "q", undefined, 100, "/tmp");
  assert.equal(pendingReminder(store, controller(store, "/c"), { now: 200, checkout: "/c", event: "Stop" }), undefined);
  store.close();
});

function annotate(store: Store, checkout: string, id: string, at: number): void {
  store.uxAnnotations.insert({
    id, client_id: `c-${id}`, checkout, slug: "review", state: "queued", payload: "{}", reply: null,
    created_at: at, delivered_at: null, addressed_at: null, reminded_at: null, updated_at: at,
  });
}

test("controller reminds once about new UI annotations, then stays silent", () => {
  const store = run("r1", "/checkout");
  annotate(store, "/checkout", "a1", 100);
  annotate(store, "/checkout", "a2", 110);
  const r1 = pendingReminder(store, controller(store, "/checkout"), { now: 200, checkout: "/checkout", event: "PostToolUse" });
  assert.equal(r1?.text, "Maestro: 2 new UI annotations; call the maestro `ux_annotations` tool.");
  assert.equal(r1?.blockStop, false);
  assert.equal(pendingReminder(store, controller(store, "/checkout"), { now: 300, checkout: "/checkout", event: "PostToolUse" }), undefined);
  store.close();
});

test("controller appends UI annotations to pending messages", () => {
  const store = run("r1", "/checkout");
  askQuestion(store, worker(store, "r1"), "which?", undefined, 100, "/tmp");
  annotate(store, "/checkout", "a1", 100);
  const r = pendingReminder(store, controller(store, "/checkout"), { now: 200, checkout: "/checkout", event: "UserPromptSubmit" });
  assert.equal(r?.text, "Maestro: 1 pending message from your workers (1 question from r1). Call the maestro `inbox` tool, then `answer` any questions. 1 new UI annotation; call the maestro `ux_annotations` tool.");
  store.close();
});

test("controller ignores another checkout's UI annotations", () => {
  const store = run("r1", "/checkout");
  annotate(store, "/other", "a1", 100);
  assert.equal(pendingReminder(store, controller(store, "/checkout"), { now: 200, checkout: "/checkout", event: "PostToolUse" }), undefined);
  assert.equal(store.uxAnnotations.get("a1")?.reminded_at, null);
  store.close();
});

test("controller Stop leaves UI annotations unreminded", () => {
  const store = run("r1", "/checkout");
  annotate(store, "/checkout", "a1", 100);
  assert.equal(pendingReminder(store, controller(store, "/checkout"), { now: 200, checkout: "/checkout", event: "Stop" }), undefined);
  assert.equal(store.uxAnnotations.get("a1")?.reminded_at, null);
  store.close();
});
