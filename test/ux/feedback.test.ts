import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newestAt, pending, wait } from "../../src/ux/feedback.ts";
import { init } from "../../src/ux/init.ts";
import { uxPaths } from "../../src/ux/paths.ts";
import { snapshot } from "../../src/ux/versions.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "maestro-ux-"));
  roots.push(root);
  init(root, "s", { sourceSha: "abc" });
  return { root, paths: uxPaths(root, "s") };
}

const now = () => 1000;

test("newestAt picks the greatest `at`, not the last entry in the array", () => {
  // The skill tells the controller to compute the batch's greatest `at` itself
  // and pass it as feedback_through, since the CLI and MCP tools no longer
  // default it; this is the helper that does the computation.
  const entries = [
    { at: "2026-01-01T00:00:02.000Z", page: "a", text: "later, written first" },
    { at: "2026-01-01T00:00:00.000Z", page: "a", text: "earliest" },
    { at: "2026-01-01T00:00:01.000Z", page: "a", text: "written last" },
  ];
  assert.equal(newestAt(entries), "2026-01-01T00:00:02.000Z");
});

test("newestAt returns null for an empty batch", () => {
  assert.equal(newestAt([]), null);
});

test("pending with no feedback file returns empty", () => {
  const { root } = setup();
  assert.deepEqual(pending(root, "s"), { entries: [], malformed: 0 });
});

test("pending returns entries after the latest round's feedback_through", () => {
  const { root, paths } = setup();
  appendFileSync(paths.feedback, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "one" })}\n`, "utf8");
  appendFileSync(paths.feedback, `${JSON.stringify({ at: "2026-01-01T00:00:01.000Z", page: "a", text: "two" })}\n`, "utf8");
  appendFileSync(paths.feedback, `${JSON.stringify({ at: "2026-01-01T00:00:02.000Z", page: "a", text: "three" })}\n`, "utf8");
  snapshot(root, "s", { summary: "v0", feedbackThrough: "2026-01-01T00:00:00.000Z", now });
  const result = pending(root, "s");
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0]?.text, "two");
  assert.equal(result.entries[1]?.text, "three");
  assert.equal(result.malformed, 0);
});

test("a non-JSON line counts as malformed", () => {
  const { root, paths } = setup();
  appendFileSync(paths.feedback, "not json\n", "utf8");
  const result = pending(root, "s");
  assert.equal(result.malformed, 1);
  assert.equal(result.entries.length, 0);
});

test("an unterminated trailing line is ignored, not malformed", () => {
  const { root, paths } = setup();
  appendFileSync(paths.feedback, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "x" }), "utf8");
  const result = pending(root, "s");
  assert.equal(result.entries.length, 0);
  assert.equal(result.malformed, 0);
});

test("an entry missing text is malformed", () => {
  const { root, paths } = setup();
  appendFileSync(paths.feedback, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a" })}\n`, "utf8");
  const result = pending(root, "s");
  assert.equal(result.malformed, 1);
  assert.equal(result.entries.length, 0);
});

test("wait resolves immediately when entries are pending", async () => {
  const { root, paths } = setup();
  appendFileSync(paths.feedback, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "x" })}\n`, "utf8");
  const start = Date.now();
  const result = await wait(root, "s", { timeoutMs: 10_000 });
  assert.equal(result.entries.length, 1);
  assert.equal(result.timedOut, false);
  assert.ok(Date.now() - start < 200);
});

test("wait resolves when feedback.jsonl is created after the call", async () => {
  const { root, paths } = setup();
  setTimeout(() => {
    appendFileSync(paths.feedback, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "x" })}\n`, "utf8");
  }, 50);
  const result = await wait(root, "s", { timeoutMs: 5000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.entries.length, 1);
});

test("wait times out when nothing arrives", async () => {
  const { root } = setup();
  const result = await wait(root, "s", { timeoutMs: 100 });
  assert.deepEqual(result.entries, []);
  assert.equal(result.timedOut, true);
});

test("an entry appended right after wait() is called still reports timedOut: false", async () => {
  // Regresses a race: entries that land between the first pending() check and
  // the watcher going live (or between the watcher and the timeout firing)
  // must not be reported as a timeout just because the fs.watch event was
  // missed. timeoutMs: 0 makes the internal timer fire almost immediately,
  // racing the watcher — either path must see the entry once it exists.
  const { root, paths } = setup();
  const promise = wait(root, "s", { timeoutMs: 0 });
  appendFileSync(paths.feedback, `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", page: "a", text: "x" })}\n`, "utf8");
  const result = await promise;
  assert.equal(result.timedOut, false);
  assert.equal(result.entries.length, 1);
});
