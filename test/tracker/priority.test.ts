import assert from "node:assert/strict";
import test from "node:test";
import { bugPriority, parsePriority, priorityLabel, PRIORITIES, PRIORITY_KINDS, SECURITY_LABEL } from "../../src/tracker/priority.ts";

test("priority scale and labels", () => {
  assert.deepEqual(PRIORITIES, [
    { level: 0, name: "P0 Security", definition: "A security bug. Reserved for security bugs only." },
    { level: 1, name: "P1 Urgent", definition: "Fix next: a severe bug for most users, a flaky test, or a bug that blocks efficient development; or an urgent epic." },
    { level: 2, name: "P2 Normal", definition: "Planned work: a real bug with limited reach; or a normal epic." },
    { level: 3, name: "P3 Low", definition: "When convenient: a minor bug; or a low-priority epic." },
  ]);
  assert.deepEqual(PRIORITIES.map(p => p.level), [0, 1, 2, 3]);
  assert.deepEqual(PRIORITY_KINDS, ["epic", "bug"]);
  assert.equal(SECURITY_LABEL, "security");
  assert.equal(priorityLabel(1), "priority:1");
  assert.equal(parsePriority(["bug", "Priority:2"]), 2);
  assert.equal(parsePriority(["priority:9"]), null);
});

test("security and development blocking override the severity matrix", () => {
  assert.equal(bugPriority({ security: true, devBlocking: true, severity: 3, reach: "some" }), 0);
  for (const severity of [0, 1, 2, 3] as const) {
    assert.equal(bugPriority({ security: false, devBlocking: true, severity, reach: "some" }), 1);
  }
});

test("bug priority matrix", () => {
  const expected = [[1, 1], [1, 2], [2, 3], [3, 3]] as const;
  for (const severity of [0, 1, 2, 3] as const) {
    assert.equal(bugPriority({ security: false, devBlocking: false, severity, reach: "most" }), expected[severity][0]);
    assert.equal(bugPriority({ security: false, devBlocking: false, severity, reach: "some" }), expected[severity][1]);
  }
});
