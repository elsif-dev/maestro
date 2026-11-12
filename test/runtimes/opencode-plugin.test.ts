import { test } from "node:test";
import assert from "node:assert/strict";
import { appendToToolResult, handleAgentEvent, inboxNudgeText, registerInboxNudge, type ToolAfter } from "../../src/runtimes/opencode-plugin/index.ts";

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

test("F10 S12 OpenCode plugin registration does not install the Claude-only lease hook", () => {
  assert.equal(registerInboxNudge.toString().includes("_lease-hook"), false);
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

test("appendToToolResult adds a text part, appends to string content, or keeps the output", () => {
  const parts = { status: "completed", result: { content: [{ type: "text", text: "file" }] } };
  appendToToolResult(parts, "NUDGE");
  assert.deepEqual(parts.result.content, [{ type: "text", text: "file" }, { type: "text", text: "NUDGE" }]);

  const str = { status: "completed", result: { content: "file" } };
  appendToToolResult(str, "NUDGE");
  assert.equal(str.result.content, "file\n\nNUDGE");

  const bare = { status: "completed", result: { output: { lines: 2 } } as { output: unknown; content?: unknown[] } };
  appendToToolResult(bare, "NUDGE");
  assert.deepEqual(bare.result.content, [{ type: "text", text: '{"lines":2}' }, { type: "text", text: "NUDGE" }]);
});

test("appendToToolResult leaves errors and empty reminders alone", () => {
  const failed = { status: "error", result: { content: "x" } };
  appendToToolResult(failed, "NUDGE");
  assert.equal(failed.result.content, "x");
  const quiet = { status: "completed", result: { content: "x" } };
  appendToToolResult(quiet, "");
  assert.equal(quiet.result.content, "x");
});

test("registerInboxNudge hooks execute.after and appends the reminder", async () => {
  const hooks: Array<[string, (e: ToolAfter) => unknown]> = [];
  const ctx = { event: { async *subscribe() {} }, tool: { hook: (name: string, fn: (e: ToolAfter) => unknown) => { hooks.push([name, fn]); return Promise.resolve(); } } };
  registerInboxNudge(ctx, '["node","/b.js","_inbox-pending","--run","r1"]', async (prefix) => (prefix.includes("r1") ? "NUDGE" : ""));
  assert.deepEqual(hooks.map(([name]) => name), ["execute.after"]);
  const e = { status: "completed", result: { content: "out" } };
  await hooks[0]![1](e);
  assert.equal(e.result.content, "out\n\nNUDGE");
});

test("registerInboxNudge does nothing without a prefix or a tool.hook, and swallows hook errors", async () => {
  const hooks: string[] = [];
  const ctx = { event: { async *subscribe() {} }, tool: { hook: (name: string) => { hooks.push(name); } } };
  registerInboxNudge(ctx, undefined);
  registerInboxNudge({ event: { async *subscribe() {} } }, '["node"]');
  assert.deepEqual(hooks, []);
  registerInboxNudge({ event: { async *subscribe() {} }, tool: { hook: () => { throw new Error("boom"); } } }, '["node"]');
  const fns: Array<(e: ToolAfter) => unknown> = [];
  registerInboxNudge({ event: { async *subscribe() {} }, tool: { hook: (_n: string, fn: (e: ToolAfter) => unknown) => { fns.push(fn); } } }, '["node"]', async () => { throw new Error("exec"); });
  await fns[0]!({ status: "completed", result: { content: "x" } });
});
