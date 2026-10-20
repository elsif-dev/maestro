import assert from "node:assert/strict";
import test from "node:test";
import { trimLog } from "../../src/pr/logs.ts";

test("trimLog keeps tail and error lines", () => {
  const input = Array.from({ length: 1000 }, (_, i) => i === 9 ? "Error: boom" : `line ${i + 1}`).join("\n");
  const output = trimLog(input);
  assert.ok(output.includes("Error: boom"));
  assert.ok(output.endsWith(Array.from({ length: 400 }, (_, i) => `line ${i + 601}`).join("\n")));
  assert.equal(output.split("\n").length, 401);
});

test("trimLog caps at 2000 lines", () => {
  const input = Array.from({ length: 5000 }, (_, i) => `fail ${i + 1}`).join("\n");
  const lines = trimLog(input).split("\n");
  assert.equal(lines.length, 2000);
  assert.equal(lines.at(-1), "fail 5000");
});
