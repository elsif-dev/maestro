import { test } from "node:test";
import assert from "node:assert/strict";
import { handleAgentEvent, inboxNudgeText } from "../../src/runtimes/opencode-plugin/index.ts";

test("child session invokes agent event with literal hostile detail as one argv element", () => {
  for (const agent of ['"; rm -rf ~ #', "$(touch /tmp/pwn)", "line one\nline two"]) {
    const calls: { file: string; argv: string[]; options: unknown }[] = [];
    handleAgentEvent({ type: "session.created", data: { parentID: "parent", agent } },
      JSON.stringify(["node", "/w/main.js", "_agent-event", "r/1"]),
      (file, argv, options) => { calls.push({ file, argv, options }); return undefined as never; });
    assert.deepEqual(calls, [{ file: "node", argv: ["/w/main.js", "_agent-event", "r/1", "SubagentStart", "--detail", agent],
      options: { stdio: "ignore" } }]);
  }
});

test("root sessions, invalid events and spawn errors are silent", () => {
  let calls = 0;
  const spawn = () => { calls++; throw new Error("unavailable"); };
  handleAgentEvent({ type: "session.created", data: { agent: "general" } }, '["node","main"]', spawn);
  handleAgentEvent({ type: "other", data: { parentID: "p", agent: "general" } }, '["node","main"]', spawn);
  handleAgentEvent({ type: "session.created", data: { parentID: "p", agent: "general" } }, '["node","main"]', spawn);
  handleAgentEvent({ type: "session.created", data: { parentID: "p", agent: "general" } }, "invalid", spawn);
  assert.equal(calls, 1);
});

test("JSON argv preserves spaces in the executable and script paths", () => {
  const calls: Array<[string, string[]]> = [];
  handleAgentEvent({ type: "session.created", data: { parentID: "p", agent: "general" } },
    JSON.stringify(["/Users/Jane Doe/node", "/Users/Jane Doe/maestro/main.js", "_agent-event", "r/1"]),
    (file, argv) => { calls.push([file, argv]); });
  assert.deepEqual(calls, [["/Users/Jane Doe/node", ["/Users/Jane Doe/maestro/main.js", "_agent-event", "r/1", "SubagentStart", "--detail", "general"]]]);
});

test("inboxNudgeText returns injected exec stdout with --format text", async () => {
  const result = await inboxNudgeText(
    JSON.stringify(["/usr/bin/node", "/w/main.js", "_inbox-pending", "--run", "r1"]),
    async (_file, argv) => {
      assert.deepEqual(argv.slice(-2), ["--format", "text"]);
      return "Maestro: 1 unread message from your controller (1 note). Call the maestro `inbox` tool now.";
    }
  );
  assert.equal(result, "Maestro: 1 unread message from your controller (1 note). Call the maestro `inbox` tool now.");
});

test("inboxNudgeText returns empty string when exec rejects", async () => {
  const result = await inboxNudgeText(
    JSON.stringify(["/usr/bin/node", "/w/main.js", "_inbox-pending", "--run", "r1"]),
    async () => { throw new Error("exec failed"); }
  );
  assert.equal(result, "");
});

test("inboxNudgeText returns empty string for malformed prefix", async () => {
  let called = false;
  const result = await inboxNudgeText(
    "not json",
    async () => { called = true; return "should not be called"; }
  );
  assert.equal(result, "");
  assert.equal(called, false);
});

test("inboxNudgeText returns empty string for non-array prefix", async () => {
  let called = false;
  const result = await inboxNudgeText(
    JSON.stringify("not an array"),
    async () => { called = true; return "should not be called"; }
  );
  assert.equal(result, "");
  assert.equal(called, false);
});

test("inboxNudgeText returns empty string for empty prefix array", async () => {
  let called = false;
  const result = await inboxNudgeText(
    JSON.stringify([]),
    async () => { called = true; return "should not be called"; }
  );
  assert.equal(result, "");
  assert.equal(called, false);
});
