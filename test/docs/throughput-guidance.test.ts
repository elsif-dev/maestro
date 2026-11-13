import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// F9 S13 documentation half: status carries the throughput object, and the
// setup guide states its unit, qualification, session scope, and directions.

const setup = () => readFileSync(new URL("../../docs/setup.md", import.meta.url), "utf8");

test("F9 S13 docs/setup.md states the throughput unit, UTC hours, filtered status, and both directions", () => {
  const body = setup().replaceAll("`", "");
  for (const exact of [
    "heavy commands completed per hour",
    "Hours are UTC.",
    "Filtered status is unchanged.",
    "Median wall time and load-failure rate: lower is better.",
    "Completions per busy hour: higher is better.",
  ]) assert.ok(body.includes(exact), `docs/setup.md must contain: ${exact}`);
});

test("F9 S13 docs/setup.md explains qualification, omission, the session window, and the aggregate", () => {
  const body = setup().replaceAll("`", "");
  assert.match(body, /five (?:complete )?samples/i);
  assert.match(body, /(?:each|both) (?:cohorts?|arms?)/i);
  assert.match(body, /14-day window/i);
  assert.match(body, /omitted/i);
  assert.match(body, /reason/i);
  assert.match(body, /(?:absent|excluded|not (?:included|shown))[\s\S]{0,60}aggregates?/i);
  assert.match(body, /open session/i);
  assert.match(body, /session[\s-]+window/i);
  assert.match(body, /per-identity[\s\S]{0,40}session/i);
  assert.match(body, /completions[\s\S]{0,40}busy hours[\s\S]{0,60}load-attributable failures/i);
  assert.match(body, /session-wide/i);
  assert.match(body, /lease wait/i);
  assert.match(body, /bypass/i);
  assert.match(body, /codex[\s\S]{0,80}opencode[\s\S]{0,80}grok[\s\S]{0,40}unobserved/i);
  assert.match(body, /sum of (?:the )?qualified completions/i);
  assert.match(body, /sum of (?:the )?busy hours/i);
  assert.match(body, /each arm/i);
});
