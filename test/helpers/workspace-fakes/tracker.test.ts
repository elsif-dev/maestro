import assert from "node:assert/strict";
import { test } from "node:test";
import { TrackerError } from "../../../src/tracker/tracker.ts";
import { createFakeTracker } from "./tracker.ts";

test("create assigns sequential refs and get/search/update/comment round-trip", async () => {
  const tracker = createFakeTracker();
  const first = await tracker.create({ kind: "bug", title: "crash on save", body: "stack trace" });
  const second = await tracker.create({ kind: "feature", title: "add export", body: "" });
  assert.equal(first.ref, "#1");
  assert.equal(second.ref, "#2");

  assert.deepEqual(await tracker.get("2"), second);
  assert.deepEqual(await tracker.get(second.url), second);

  const found = await tracker.search({ text: "crash" });
  assert.deepEqual(found.map((t) => t.ref), ["#1"]);

  const updated = await tracker.update("#1", { state: "closed", addLabels: ["p0"] });
  assert.equal(updated.state, "closed");
  assert.deepEqual(updated.labels, ["p0"]);

  await tracker.comment("#1", "fixed in main");
  assert.equal(tracker.tickets.length, 2);
});

test("parent/blockedBy/blocks relations are tracked both ways", async () => {
  const tracker = createFakeTracker();
  const epic = await tracker.create({ kind: "epic", title: "epic", body: "" });
  const dep = await tracker.create({ kind: "task", title: "dep", body: "" });
  const task = await tracker.create({ kind: "task", title: "task", body: "", parent: epic.ref, blockedBy: [dep.ref] });

  const taskRelations = await tracker.relations!(task.ref);
  assert.equal(taskRelations.parent?.ref, epic.ref);
  assert.deepEqual(taskRelations.blockedBy.map((t) => t.ref), [dep.ref]);

  const epicRelations = await tracker.relations!(epic.ref);
  assert.deepEqual(epicRelations.children.map((t) => t.ref), [task.ref]);

  const depRelations = await tracker.relations!(dep.ref);
  assert.deepEqual(depRelations.blocking.map((t) => t.ref), [task.ref]);

  await tracker.unlink!(task.ref, { blockedBy: dep.ref });
  assert.deepEqual((await tracker.relations!(task.ref)).blockedBy, []);
  assert.deepEqual((await tracker.relations!(dep.ref)).blocking, []);
});

test("failNext injects a one-shot error on the named method only", async () => {
  const tracker = createFakeTracker();
  tracker.failNext("get", new TrackerError("rate_limited", "slow down"));
  await assert.rejects(() => tracker.get("#1"), (error: unknown) => error instanceof TrackerError && error.code === "rate_limited");
  await assert.rejects(() => tracker.get("#1"), (error: unknown) => error instanceof TrackerError && error.code === "not_found");
});

test("detect and setup report kind support", async () => {
  const tracker = createFakeTracker();
  const detected = await tracker.detect();
  assert.equal(detected.length, 4);
  const setUp = await tracker.setup();
  assert.equal(setUp.length, 4);
  assert.ok(tracker.capabilities.has("parent"));
});
