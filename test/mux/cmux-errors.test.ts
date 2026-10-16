import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, TIMEOUT_EXIT } from "../../src/mux/cmux-errors.ts";

test("exit 0 is ok", () => {
  assert.equal(classify(0, ""), "ok");
});

test("exit 1 with an unknown surface message is gone", () => {
  assert.equal(classify(1, "unknown surface 12"), "gone");
  assert.equal(classify(1, "unknown surface 7\n"), "gone");
});

test("a duplicate live workspace key is classified for recovery", () => {
  assert.equal(classify(1, "workspace key already exists: abc"), "key-exists");
});

test("exit 1 with any other message is error", () => {
  assert.equal(classify(1, "tombstoned workspace key cannot be reused"), "error");
  assert.equal(classify(1, "unknown workspace 3"), "error");
});

test("exit 3 or a timeout is unavailable, never gone", () => {
  assert.equal(classify(3, ""), "unavailable");
  assert.equal(classify(TIMEOUT_EXIT, ""), "unavailable");
});

test("any other exit code is error", () => {
  assert.equal(classify(2, "usage"), "error");
});
