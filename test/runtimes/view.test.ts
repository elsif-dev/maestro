import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runtimeFor } from "../../src/runtimes/index.ts";
import { toolLine, usageLine } from "../../src/runtimes/view.ts";

const events = (n: string): unknown[] =>
  readFileSync(new URL(`../fixtures/runtimes/claude/${n}.jsonl`, import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("toolLine: name and JSON input", () => {
  assert.equal(toolLine("Bash", { command: "ls -la" }), '→ Bash {"command":"ls -la"}');
});
test("toolLine flattens newlines and surrounding whitespace", () => {
  assert.equal(toolLine("shell", "a  b\n\t c"), "→ shell a  b c");
});
test("toolLine cuts the input to 140 characters", () => {
  assert.equal(toolLine("Read", "x".repeat(200)), `→ Read ${"x".repeat(140)}`);
});
test("toolLine with blank input is the name alone", () => {
  for (const i of [null, undefined, "", {}, []]) assert.equal(toolLine("read", i), "→ read");
});
test("toolLine JSON for non-string inputs", () => {
  assert.equal(toolLine("todo", ["a", "b"]), '→ todo ["a","b"]');
  assert.equal(toolLine("wait", 3), "→ wait 3");
});
test("usageLine separates thousands", () => {
  assert.equal(usageLine({ input: 12640, output: 1204, cache_read: 11000, cache_write: 8 }),
    "── done: in 12,640 · out 1,204 · cached 11,008");
  assert.equal(usageLine({ input: 6, output: 441, cache_read: 0, cache_write: 0 }), "── done: in 6 · out 441 · cached 0");
});
test("usageLine is null without usage", () => {
  assert.equal(usageLine(undefined), null);
});
test("claude view of a recorded run: tools and text, not thinking or results", () => {
  const lines = events("tool_calls").flatMap((e) => runtimeFor("claude").view(e));
  assert.equal(lines.length, 4);
  assert.match(lines[0]!, /^→ Read \{"file_path":/);
  assert.equal(lines[1], '→ Bash {"command":"ls -la","description":"List files in current directory"}');
  assert.match(lines[2]!, /^→ Edit \{"replace_all":false/);
  assert.ok(lines[2]!.length <= 140 + 7);
  assert.equal(lines[3], "ok");
});
test("claude view of a plain run is only the reply", () => {
  assert.deepEqual(events("success").flatMap((e) => runtimeFor("claude").view(e)), ["ok"]);
});
test("view tolerates junk events", () => {
  const c = runtimeFor("claude");
  for (const e of [null, 3, "x", {}, { type: "assistant" }]) assert.deepEqual(c.view(e), []);
});
