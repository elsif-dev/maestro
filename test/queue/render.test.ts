import assert from "node:assert/strict";

test("S4: a dequeued removal does not print the bounced-only footer", () => {
  const text = renderQueueStatus({ entries: [
    { pr: 1, state: "dequeued", batch_id: "b1" },
    { pr: 2, state: "testing", batch_id: "b1", batch_activity: "restacked after PR #1 removal; new QA required" },
  ], queue: [], lock: null, driver: { state: "running" }, incident: null });
  assert.doesNotMatch(text, /Only PR #/);
});
test("S24: the removal reason renders without a dequeue footer", () => {
  const text = renderQueueStatus({ entries: [
    { pr: 1, state: "dequeued", batch_id: "b1", reason: "dequeued" },
    { pr: 2, state: "testing", batch_id: "b1", batch_activity: "restacked after PR #1 removal; new QA required" },
  ], queue: [], lock: null, driver: { state: "running" }, incident: null });
  assert.match(text, /restacked after PR #1 removal; new QA required/);
  assert.doesNotMatch(text, /dequeued PR|Only PR #/);
});
import { readFileSync } from "node:fs";
import test from "node:test";
import { createQueueEventRenderer, renderQueueStatus, renderQueueTranscript } from "../../src/queue/render.ts";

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

function resultEvent(id: string, name: string, value: string): string {
  return [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: value }] } }),
  ].join("\n") + "\n";
}

test("redacts co-occurring URL PAT, Bearer and sk credentials without expansion", () => {
  const secrets = ["github_pat_" + "a".repeat(36), "Bearer." + "b".repeat(32), "sk-" + "c".repeat(32)];
  const rendered = renderQueueTranscript(resultEvent("c1", "mcp__maestro__pr_merge", `failed https://x-access-token:${secrets[0]}@github.com Bearer ${secrets[1]} ${secrets[2]}`));
  for (const secret of secrets) assert.ok(!rendered.includes(secret), "credential leaked from transcript");
  assert.ok(rendered.length < 300, `redacted output unexpectedly expanded (${rendered.length} chars)`);
});

test("redacts GitHub PATs, Authorization token and Basic headers, and bare run-token hex", () => {
  const githubPat = "github_pat_" + "d".repeat(40);
  const runToken = "0123456789abcdef".repeat(4);
  const rendered = renderQueueTranscript(resultEvent("c2", "mcp__maestro__pr_merge",
    `failed\nAuthorization: token ${"e".repeat(32)}\nAuthorization: Basic ${"f".repeat(32)}\n${githubPat}\n${runToken}`));
  for (const secret of [githubPat, "e".repeat(32), "f".repeat(32), runToken]) assert.ok(!rendered.includes(secret), "credential leaked from transcript");
});

test("incremental renderer emits only new lines and bounds retained event state", () => {
  const renderer = createQueueEventRenderer();
  assert.deepEqual(renderer.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "git1", name: "Bash", input: { command: "git -C wt fetch origin" } }] } }) + "\n"), []);
  const first = renderer.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "git1", content: "Already up to date." }] } }) + "\n");
  assert.deepEqual(first, ["  · git -C wt fetch origin → up to date"]);
  assert.deepEqual(renderer.push(JSON.stringify({ type: "system", subtype: "noise" }) + "\n"), []);
  assert.equal(renderer.pendingCount, 0, "completed calls should not remain in parser state");
  const calls = Array.from({ length: 160 }, (_, index) => ({ type: "tool_use", id: `pending-${index}`, name: "Bash", input: {} }));
  renderer.push(JSON.stringify({ type: "assistant", message: { content: calls } }) + "\n");
  assert.ok(renderer.pendingCount <= 128, `retained event state grew to ${renderer.pendingCount}`);
});

test("terminal state reason is capped and reviewer approval keeps its full verdict", () => {
  const longReason = "review declined: " + "fix the failing check, ".repeat(12);
  const state = renderQueueTranscript("", { states: [{ pr: 42, branch: "feature", state: "bounced", reason: longReason }] });
  assert.match(state, /^#42  feature  \[BOUNCED\]  reason=review declined:/);
  assert.ok([...state].length <= 96, state);
  assert.ok(state.endsWith("…"), state);
  const events = [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "review", name: "mcp__maestro__dispatch", input: { role: "reviewer" } }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "review", content: '{"run_id":"run_reviewer_1"}' }] } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "wait", name: "mcp__maestro__wait", input: { run_id: "run_reviewer_1" } }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "wait", content: "approved" }] } }),
  ].join("\n") + "\n";
  assert.match(renderQueueTranscript(events), /dispatched reviewer run_reviewer_1 → approved/);
});

test("F9 S5: formatEtaHint pins, a non-terminal line ending position=1  eta_s=20 (~20s) after (1 of 2), and empty status is driver: idle", async () => {
  const render = await import("../../src/queue/render.ts");
  const formatEtaHint = (render as { formatEtaHint?: (etaS: number) => string }).formatEtaHint;
  assert.equal(typeof formatEtaHint, "function", "missing F9 export formatEtaHint");
  for (const [seconds, hint] of [
    [0, "(~0s)"],
    [20, "(~20s)"],
    [40, "(~40s)"],
    [60, "(~1m)"],
    [90, "(~1m 30s)"],
    [1080, "(~18m)"],
    [3600, "(~1h)"],
    [3660, "(~1h 1m)"],
    [3601, "(~1h 1s)"],
    [3661, "(~1h 1m 1s)"],
    [90000, "(~25h)"],
  ] as const) assert.equal(formatEtaHint!(seconds), hint);

  const entry = {
    id: 12, pr: 482, branch: "feat-482", worktree: "/work/pr-482", report_to: "controller",
    enqueued_at: 1, state: "merging" as const, updated_at: 2,
    batch_id: "batch-17", batch_progress: { member_index: 1, total: 2, merged: 0 }, position: 1, eta_s: 20,
  };
  const status = { entries: [entry], queue: [entry], lock: null, driver: { state: "running" as const }, incident: null };
  const text = renderQueueStatus(status);
  assert.match(text, /\(1 of 2\)  position=1  eta_s=20 \(~20s\)\n$/);
  const json = JSON.stringify(status);
  assert.match(json, /"eta_s":20/);
  assert.equal(json.includes("(~"), false);
  assert.equal(renderQueueStatus({ entries: [], queue: [], lock: null, driver: { state: "idle" }, incident: null }), "driver: idle\n");
});

test("pr_watch shows one checks verdict without reviewer details", () => {
  for (const [value, verdict] of [
    ["green approved", "green"],
    ["red changes requested", "red"],
    ["no_checks review pending", "no_checks"],
  ]) {
    assert.equal(renderQueueTranscript(resultEvent(`watch-${verdict}`, "mcp__maestro__pr_watch", value)),
      `  · pr_watch checks → ${verdict}`);
  }
});
