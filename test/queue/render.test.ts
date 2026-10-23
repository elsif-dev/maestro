import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderQueueTranscript } from "../../src/queue/render.ts";

const fixture = (name: string): string => readFileSync(new URL(`../fixtures/queue/${name}`, import.meta.url), "utf8");

test("S42 renders ordered Claude events, entry states, activity, retry, and lifecycle notices", () => {
  const rendered = renderQueueTranscript(fixture("merge-queue-events.jsonl"), {
    header: { generation: 3, driverId: "abc123", runId: "run_xyz", model: "sonnet", workspace: "main", session: "herdr-1" },
    states: [
      { pr: 42, branch: "feat/auth", state: "integrating" },
      { pr: 42, branch: "feat/auth", state: "testing" },
      { pr: 42, branch: "feat/auth", state: "reviewing", testedTree: "b2c3d4e" },
      { pr: 42, branch: "feat/auth", state: "merging" },
      { pr: 42, branch: "feat/auth", state: "merged", sha: "a1b2c3d" },
    ],
    notices: [
      { type: "recovery", previousDriver: "old-driver", requeued: 1 },
      { type: "deadline", runId: "run_xyz", pr: 43, continuationRunId: "run_next" },
      { type: "continuation", runId: "run_next", pr: 44 },
      { type: "queue_empty" },
    ],
  });

  for (const expected of [
    "[MAESTRO QUEUE] gen=3 driver=abc123 run=run_xyz model=sonnet ws=main session=herdr-1",
    "attempt 2",
    "#42  feat/auth  [INTEGRATING]",
    "#42  feat/auth  [TESTING]",
    "#42  feat/auth  [REVIEWING]  tested_tree=b2c3d4e",
    "dispatched qa run_qa_1 (cheapest cloud tier) → passed, 128/128",
    "pr_watch checks → green",
    "[MERGED]",
    "[RECOVERY]",
    "[DEADLINE]",
    "[CONTINUATION]",
    "[QUEUE EMPTY]  driver exiting",
  ]) assert.ok(rendered.includes(expected), `missing transcript line: ${expected}`);
  assert.ok(rendered.indexOf("[RECOVERY]") < rendered.indexOf("[DEADLINE]"));
  assert.ok(rendered.indexOf("[DEADLINE]") < rendered.indexOf("[CONTINUATION]"));
  assert.ok(rendered.indexOf("[CONTINUATION]") < rendered.indexOf("[QUEUE EMPTY]"));
  assert.doesNotMatch(rendered, /run_pw_|thinking|Internal reasoning|ghp_SUPERSECRET/);
});

test("S42 redacts credentials and reasoning, summarizes long paths, and caps activity lines", () => {
  const rendered = renderQueueTranscript(fixture("merge-queue-redacted.jsonl"), {
    header: { generation: 1, driverId: "d1", runId: "r1", model: "sonnet", workspace: "none", session: "headless" },
  });
  assert.doesNotMatch(rendered, /ghp_|sk-[A-Za-z0-9]+|x-access-token|chain of thought|Never expose/);
  assert.ok(rendered.includes("…("), "long path lists should report omitted items");
  for (const line of rendered.split("\n").filter((line) => line.startsWith("  ·"))) {
    assert.ok([...line].length <= 96, `activity line exceeds 96 columns: ${line}`);
  }
  assert.match(rendered, /pr_watch checks → no_checks/);
  assert.doesNotMatch(rendered, /pr_watch[^\n]*run_id|pr_watch[^\n]*run_pw_/);
});
