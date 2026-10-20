import assert from "node:assert/strict";
import test from "node:test";
import { parseSeverity, SEVERITIES } from "../../src/tracker/severity.ts";

test("severity scale and label parsing", () => {
  assert.deepEqual(SEVERITIES.map((s) => s.level), [0, 1, 2, 3]);
  assert.deepEqual(SEVERITIES.map((s) => s.name), ["Critical", "Major", "Moderate", "Minor"]);
  assert.equal(parseSeverity(["bug", "severity:2"]), 2);
  assert.equal(parseSeverity(["Severity:1"]), 1);
  assert.equal(parseSeverity(["severity:9"]), null);
  assert.equal(parseSeverity([]), null);
});
