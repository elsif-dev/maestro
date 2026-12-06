import assert from "node:assert/strict";
import { test } from "node:test";
import { COORDINATION_SECTION, coordinationSection, withCoordination } from "../../src/worktree/coordination.ts";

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
  assert.match(result, /send main-session one SendMessage/);
  assert.equal(result.split(COORDINATION_SECTION).length - 1, 1);
});

test("withCoordination gives completion instructions with the named main session", () => {
  const result = withCoordination("Task", { reportTo: "main-session" });
  assert.match(result, /## When you finish/);
  assert.match(result, /main-session/);
  assert.match(result, /pr_create/);
  assert.match(result, /pr_watch` until green or no_checks/);
  assert.match(result, /merge_queue_enqueue/);
  assert.match(result, /If a bounce names a gate you cannot fix yourself .*, send the starting session and your user its detail/);
  assert.match(result, /pr_watch.*until.*merged/);
  assert.match(result, /Done means merged, not green/);
  assert.match(result, /closed.*error.*timeout.*message the starting session and your user, then stop/i);
  assert.match(result, /SendMessage/);
  assert.match(result, /branch.*PR number.*url.*queue's `merge_sha`.*what landed.*test results/i);
  assert.match(result, /git fetch origin/);
  assert.match(result, /maestro serve --stop/);
  assert.match(result, /remove_worktree/);
  assert.match(result, /not listed.*tell your user/i);
  assert.match(
    result,
    /Before the PR.*dispatch `qa`.*workflow\.test_command.*pass\/fail totals.*failure/i,
  );
  assert.ok(result.indexOf("Before the PR") < result.indexOf("pr_create"));
  assert.equal(result.split("## Coordinate with parallel work").length - 1, 1);
});

test("coordination finish flow keeps cleanup after the gated merge and human fallback", () => {
  const result = coordinationSection("x");
  assert.match(result, /merge_queue_enqueue/);
  assert.match(result, /bounced/);
  assert.ok(result.trimEnd().endsWith("which ends the session."));
  assert.ok(result.lastIndexOf("remove_worktree") > result.lastIndexOf("Once merged"));
});

test("S44 coordination polls durable queue outcomes after enqueue", () => {
  const result = coordinationSection("x");
  assert.match(result, /merge_queue_enqueue/);
  assert.match(result, /merge_queue_wait\s*\{pr: <number>\}/);
  assert.match(result, /while it returns\s+`pending`, call it again/);
  assert.match(result, /merge_queue_wait.*stacked_head/s);
  assert.match(result, /stacked_head.*do not commit or push/s);
  assert.match(result, /manual command.*tell your user to run it/i);
  assert.match(result, /merged.*merge_sha.*bounced.*reason.*next step.*failed.*reason.*dequeued/s);
  assert.doesNotMatch(result, /until the queue messages you/i);
  assert.doesNotMatch(result, /If it returns `notify`, SendMessage/i);
  assert.match(result, /merge_queue_wait/);
  assert.ok(result.trimEnd().endsWith("which ends the session."));
});

test("withCoordination finds the main-checkout session when reportTo is absent", () => {
  assert.match(withCoordination("Task"), /session whose cwd is the main checkout.*ListAgents/);
});

test("withCoordination preserves quotes and internal newlines", () => {
  const prompt = `single ' double " dollar $HOME backtick \`here\`\nsecond line`;
  assert.ok(withCoordination(prompt).startsWith(`${prompt}\n\n${COORDINATION_SECTION}\n\n## When you finish\n`));
});

test("#410 coordination re-enqueues after a restart and falls back to the coordinator", () => {
  const result = coordinationSection("maestro-de");
  assert.match(result, /session restarts while your PR is in the merge queue.*merge_queue_enqueue.*new ListAgents name.*refresh/i);
  assert.match(result, /not listed by ListAgents.*name changed.*main checkout.*otherwise tell your user/i);
});
