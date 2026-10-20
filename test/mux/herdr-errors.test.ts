import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, TIMEOUT_EXIT } from "../../src/mux/herdr-errors.ts";

test("herdr exits classify by JSON error code and exit status", () => {
  assert.equal(classify(0, "", "{}"), "ok");
  for (const code of ["pane_not_found", "tab_not_found", "workspace_not_found"]) {
    const error = JSON.stringify({ error: { code } });
    assert.equal(classify(1, error, ""), "gone");
    assert.equal(classify(1, "", error), "gone");
  }
  assert.equal(classify(1, JSON.stringify({ error: { code: "server_not_running" } }), ""), "unavailable");
  assert.equal(classify(TIMEOUT_EXIT, "", ""), "unavailable");
  assert.equal(classify(2, "unknown option", ""), "error");
  assert.equal(classify(1, "not JSON", ""), "error");
  assert.equal(classify(1, "not JSON", JSON.stringify({ error: { code: "pane_not_found" } })), "error");
  assert.equal(classify(1, JSON.stringify({ error: { code: "other" } }), ""), "error");
  assert.equal(classify(3, JSON.stringify({ error: { code: "pane_not_found" } }), ""), "error");
});
