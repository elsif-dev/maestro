import assert from "node:assert/strict";
import test from "node:test";
import { checkParent, cycleError, findCycle, normalize, requireDraftSupport, requireMethod } from "../../src/tracker/links.ts";
import { TrackerError, type IssueTracker, type TicketKind } from "../../src/tracker/tracker.ts";

const errorCode = (code: string) => (error: unknown) => error instanceof TrackerError && error.code === code;

test("checkParent hierarchy matrix", () => {
  for (const [child, parent] of [["feature", "epic"], ["task", "epic"], ["bug", "epic"], ["task", "feature"], ["bug", "feature"], ["bug", "task"]] as [TicketKind, TicketKind][]) {
    assert.doesNotThrow(() => checkParent(child, parent));
  }
  for (const [child, parent] of [["epic", "feature"], ["task", "task"], ["epic", "epic"], ["task", "bug"], ["bug", "bug"], ["feature", "task"]] as [TicketKind, TicketKind][]) {
    assert.throws(() => checkParent(child, parent), errorCode("hierarchy"));
  }
  assert.doesNotThrow(() => checkParent(null, "bug"));
  assert.doesNotThrow(() => checkParent("epic", null));
});

test("findCycle direct, transitive and none", async () => {
  assert.deepEqual(await findCycle(1, 2, async n => n === 2 ? [1] : []), [2, 1]);
  assert.deepEqual(await findCycle(1, 2, async n => n === 2 ? [3] : n === 3 ? [1] : []), [2, 3, 1]);
  assert.equal(await findCycle(1, 2, async () => []), null);
  assert.match(cycleError([2, 3, 1]).message, /#2 blocked by #3 blocked by #1/);
});

test("findCycle terminates on a diamond and on a pre-existing loop", async () => {
  const graph: Record<number, number[]> = { 2: [3, 4], 3: [5], 4: [5], 5: [6], 6: [5] };
  const seen = new Map<number, number>();
  assert.equal(await findCycle(1, 2, async n => { seen.set(n, (seen.get(n) ?? 0) + 1); return graph[n] ?? []; }), null);
  for (const count of seen.values()) assert.equal(count, 1);
});

test("normalize link forms and invalid shapes", () => {
  assert.deepEqual(normalize("#2", { parent: "#1" }), { kind: "parent", child: "#2", parent: "#1" });
  assert.deepEqual(normalize("#2", { blockedBy: "#5" }), { kind: "blocked", blocked: "#2", blocker: "#5" });
  assert.deepEqual(normalize("#5", { blocks: "#2" }), { kind: "blocked", blocked: "#2", blocker: "#5" });
  assert.throws(() => normalize("#2", {} as never), errorCode("invalid"));
  assert.throws(() => normalize("#2", { parent: "#1", blocks: "#3" } as never), errorCode("invalid"));
});

test("requireMethod and requireDraftSupport report unsupported", () => {
  const tracker = { name: "github", capabilities: new Set(), create: async () => { throw Error(); } } as unknown as IssueTracker;
  assert.throws(() => requireMethod(tracker, "link"), errorCode("unsupported"));
  assert.throws(() => requireDraftSupport(tracker, { kind: "task", title: "T", body: "B", parent: "#1" }), errorCode("unsupported"));
  assert.throws(() => requireDraftSupport(tracker, { kind: "task", title: "T", body: "B", blockedBy: ["#1"] }), errorCode("unsupported"));
  assert.doesNotThrow(() => requireDraftSupport(tracker, { kind: "task", title: "T", body: "B" }));
});
