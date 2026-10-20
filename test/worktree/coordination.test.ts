import assert from "node:assert/strict";
import { test } from "node:test";
import { COORDINATION_SECTION, withCoordination } from "../../src/worktree/coordination.ts";

test("withCoordination appends the fixed section once after the prompt", () => {
  const prompt = "Implement the feature.  \n\n";
  const result = withCoordination(prompt);
  assert.ok(result.startsWith(`${prompt}\n\n${COORDINATION_SECTION}\n\n## When you finish\n`));
  assert.equal(result.split(COORDINATION_SECTION).length - 1, 1);
});

test("withCoordination leaves a prompt containing the complete generated section unchanged", () => {
  const prompt = `${withCoordination("Before", { reportTo: "main-session" })}\n\nAfter  `;
  assert.equal(withCoordination(prompt, { reportTo: "main-session" }), prompt);
});

test("withCoordination appends the complete section when the prompt only mentions its heading", () => {
  const prompt = "Task\n\n## Coordinate with parallel work\nAlready customized";
  const result = withCoordination(prompt, { reportTo: "main-session" });
  assert.ok(result.startsWith(`${prompt}\n\n${COORDINATION_SECTION}\n\n## When you finish\n`));
  assert.match(result, /The main controller is main-session/);
  assert.equal(result.split(COORDINATION_SECTION).length - 1, 1);
});

test("withCoordination gives completion instructions with the named main session", () => {
  const result = withCoordination("Task", { reportTo: "main-session" });
  assert.match(result, /## When you finish/);
  assert.match(result, /main-session/);
  assert.match(result, /SendMessage/);
  assert.match(result, /branch.*head sha.*test.*typecheck.*merge state/i);
  assert.match(result, /remove the worktree and branch/);
  assert.match(result, /Never remove your own worktree/);
  assert.match(result, /Do not merge into main yourself unless your user asks/);
  assert.match(result, /not listed by ListAgents.*tell your user/);
  assert.equal(result.split("## Coordinate with parallel work").length - 1, 1);
});

test("withCoordination finds the main-checkout session when reportTo is absent", () => {
  assert.match(withCoordination("Task"), /session whose cwd is the main checkout.*ListAgents/);
});

test("withCoordination preserves quotes and internal newlines", () => {
  const prompt = `single ' double " dollar $HOME backtick \`here\`\nsecond line`;
  assert.ok(withCoordination(prompt).startsWith(`${prompt}\n\n${COORDINATION_SECTION}\n\n## When you finish\n`));
});
