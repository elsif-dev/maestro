import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, TIMEOUT_EXIT } from "../../src/mux/cmux-errors.ts";

test("new cmux JSON errors classify by exit and code", () => {
  assert.equal(classify(0, ""), "ok");
  assert.equal(classify(3, JSON.stringify({ code: "server.unavailable" })), "unavailable");
  assert.equal(classify(3, "cannot connect to session socket /tmp/x"), "unavailable");
  assert.equal(classify(3, "some unstructured failure"), "unavailable");
  assert.equal(classify(3, JSON.stringify({ code: "usage.invalid" })), "error");
  assert.equal(classify(3, JSON.stringify({ code: "selector.not_found" })), "error");
  assert.equal(classify(3, "null"), "error");
  assert.equal(classify(TIMEOUT_EXIT, ""), "unavailable");
  assert.equal(classify(1, JSON.stringify({ code: "selector.not_found", message: 'no terminal matches "term_1"' })), "gone");
  assert.equal(classify(2, JSON.stringify({ code: "usage.invalid" })), "error");
  assert.equal(classify(1, JSON.stringify({ code: "other" })), "error");
  assert.equal(classify(1, "unknown surface 12"), "error");
});
