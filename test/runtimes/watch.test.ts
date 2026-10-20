import { test } from "node:test";
import assert from "node:assert/strict";
import { runtimeFor } from "../../src/runtimes/index.ts";
import type { CommandSpec } from "../../src/runtimes/runtime.ts";

const watch = runtimeFor("watch");
const ZERO = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

test("command prefixes _pr-poll", () => {
  const spec: CommandSpec = {
    prompt: "", brief: JSON.stringify({ argv: ["--repo", "o/r", "--pr", "1"] }), model: "gh", access: "write",
    grants: { network: false, writable: [], hooks: false }, docsPaths: [], checkout: "/w",
    inbox: { node: "/usr/bin/node", main: "/w/main.ts" },
  };
  const c = watch.command(spec);
  assert.deepEqual(c.argv, ["/usr/bin/node", "/w/main.ts", "_pr-poll", "--repo", "o/r", "--pr", "1"]);
  assert.deepEqual(c.env, {});
});

test("parse takes the last verdict line", () => {
  const lines = [
    { type: "tick", pass: 0, fail: 0, pending: 1 },
    { type: "verdict", verdict: "green", pr: 1, url: "u", head: "h", checks: [], pending: [], review_decision: null },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n";
  const parsed = watch.parse(lines);
  assert.equal(parsed.isError, false);
  assert.equal(parsed.model, "gh");
  assert.deepEqual(parsed.tokens, ZERO);
  assert.deepEqual(JSON.parse(parsed.result), { verdict: "green", pr: 1, url: "u", head: "h", checks: [], pending: [], review_decision: null });
});

test("parse without verdict is an error", () => {
  const parsed = watch.parse(JSON.stringify({ type: "tick", pass: 0, fail: 0, pending: 1 }) + "\n");
  assert.equal(parsed.isError, true);
  assert.equal(parsed.result, "watch ended without a verdict");
  assert.deepEqual(parsed.tokens, ZERO);
});

test("error verdict sets isError", () => {
  const parsed = watch.parse(JSON.stringify({ type: "verdict", verdict: "error", pr: 1, url: "", head: "h", checks: [], pending: [], review_decision: null, message: "boom" }) + "\n");
  assert.equal(parsed.isError, true);
  assert.deepEqual(JSON.parse(parsed.result), { verdict: "error", pr: 1, url: "", head: "h", checks: [], pending: [], review_decision: null, message: "boom" });
});

test("view renders tick and verdict lines", () => {
  assert.deepEqual(watch.view({ type: "tick", pass: 2, fail: 1, pending: 3 }), ["checks: 2 pass, 1 fail, 3 pending"]);
  assert.deepEqual(watch.view({ type: "verdict", verdict: "red" }), ["verdict: red"]);
  assert.deepEqual(watch.view({ type: "other" }), []);
});

test("canProvide is always true; confinement/grant warnings are null", () => {
  const grants = { network: false, writable: [], hooks: false };
  assert.equal(watch.canProvide("read", grants), true);
  assert.equal(watch.weakerConfinement("read"), null);
  assert.equal(watch.grantWarning(grants), null);
});
