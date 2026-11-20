import assert from "node:assert/strict";
import { test } from "node:test";
import type { FeatureAudit } from "../../src/feature/gate-audit-events.ts";

const START = "<!-- maestro:agent-approved-gates:start -->";
const END = "<!-- maestro:agent-approved-gates:end -->";

type Editor = {
  renderAgentGates(audit: FeatureAudit): string;
  validateAgentGatesMarkers(body: string): void;
  applyAgentGatesSection(body: string, audit: FeatureAudit | undefined): string;
};

async function editor(): Promise<Editor> {
  return import("../../src/pr/agent-gates.ts");
}

const audit: FeatureAudit = {
  feature_key: "demo/F8-agent-approved-gates",
  gates: [
    { stage: "hld", path: "features/demo/F8/architecture.md", verdict: "approved", rounds: [
      { round_number: 1, verdict: "approved", findings: [{ text: "Clarify rollout", blocking: false }],
        strongest_objection: "Rollback owner unclear", same_runtime: false },
    ] },
    { stage: "qa-plan", path: "features/demo/F8/qa-plan.md", verdict: "failed", rounds: [
      { round_number: 1, verdict: "failed", findings: [], failure_reason: "Both critic launches failed" },
    ] },
    { stage: "plan", path: "features/demo/F8/plan.md", verdict: "changes-requested", rounds: [
      { round_number: 1, verdict: "blocked", findings: [{ text: "No rollback check", blocking: true, reason: "missing_requirement" }],
        strongest_objection: "Cannot verify rollback", same_runtime: true },
      { round_number: 2, verdict: "blocked", findings: [], strongest_objection: "Still unverified", same_runtime: false },
    ], escalation: { author_position: "Checklist covers it", critic_position: "Needs observation",
      open_blocking_findings: ["No observable rollback"], strongest_objection: "Cannot verify rollback" },
    human_verdict: "changes-requested", human_reason: "Add a verification step", human_path: true },
  ],
};

test("F8 S1 renders one complete marked section from the F6 projection", async () => {
  const { applyAgentGatesSection } = await editor();
  const body = applyAgentGatesSection("Caller prose", audit);
  assert.equal(body.split(START).length - 1, 1);
  assert.equal(body.split(END).length - 1, 1);
  assert.match(body, new RegExp(`${START}\n## Agent-approved gates[\\s\\S]*\n${END}`));
  assert.ok(body.indexOf("Caller prose") < body.indexOf(START));
});

test("F8 S2 inserts after prose and before a final caller closing reference", async () => {
  const { applyAgentGatesSection } = await editor();
  const body = applyAgentGatesSection("Caller prose\n\nCloses #269", audit);
  assert.ok(body.indexOf("Caller prose") < body.indexOf(START));
  assert.ok(body.indexOf(END) < body.indexOf("Closes #269"));
  assert.match(body, /Closes #269$/);
});

test("F8 S3 refreshes only the interior and rerenders identically", async () => {
  const { applyAgentGatesSection } = await editor();
  const old = `Before\r\n${START}\nobsolete\n${END}\r\nAfter\n\nCloses #269`;
  const first = applyAgentGatesSection(old, audit);
  assert.ok(first.startsWith(`Before\r\n${START}\r\n`));
  assert.ok(first.endsWith(`${END}\r\nAfter\n\nCloses #269`));
  assert.doesNotMatch(first, /obsolete/);
  assert.equal(applyAgentGatesSection(first, audit), first);
});

test("F8 S4 removes a valid stale block and its insertion separators", async () => {
  const { applyAgentGatesSection } = await editor();
  const original = "Caller prose\n\nCloses #269";
  const withAudit = applyAgentGatesSection(original, audit);
  assert.equal(applyAgentGatesSection(withAudit, undefined), original);
  assert.equal(applyAgentGatesSection(original, undefined), original);
});

test("F8 wait-only audit preserves the PR body and removes a stale marked section", async () => {
  const { applyAgentGatesSection } = await editor();
  const waitOnly: FeatureAudit = { feature_key: audit.feature_key, gates: [], waits: [{
    stage: "plan", path: "features/demo/F8/plan.md", revision_hash: "hash", cohort: "human-path",
    ready_at: "2031-01-01T00:00:00.000Z", ready_source: "gate_start", approval_commit: "commit",
    approval_at: "2031-01-01T01:00:00.000Z", wait_ms: 3600000,
  }] };
  const body = "Caller prose\n\nCloses #269";
  assert.equal(applyAgentGatesSection(body, waitOnly), body);
  assert.equal(applyAgentGatesSection(applyAgentGatesSection(body, audit), waitOnly), body);
});

test("F8 S8 validates exact whole-line markers and rejects malformed structures", async () => {
  const { validateAgentGatesMarkers, applyAgentGatesSection } = await editor();
  const valid = `prefix\n${START}\ninterior\n${END}\nsuffix`;
  assert.equal(validateAgentGatesMarkers(valid), undefined);
  assert.equal(validateAgentGatesMarkers(`prose ${START} suffix\n${END} prose`), undefined);
  assert.equal(applyAgentGatesSection(`prose ${START} suffix`, undefined), `prose ${START} suffix`);
  for (const body of [START, END, `${END}\n${START}`, `${START}\n${START}\n${END}`,
    `${START}\n${END}\n${END}`, `${START}\n${END}\n${START}\n${END}`]) {
    assert.throws(() => validateAgentGatesMarkers(body), /marker|body|section/i, body);
    assert.throws(() => applyAgentGatesSection(body, audit), /marker|body|section/i, body);
  }
});

test("F8 S9 escapes stored Markdown, newlines, closing lines, and delimiter-looking text", async () => {
  const { applyAgentGatesSection } = await editor();
  const hostile = structuredClone(audit);
  hostile.gates[0]!.rounds[0]!.findings[0]!.text = `one\n## Injected heading\nCloses #999\n${START}\n${END}\n*bold* [link](bad)`;
  hostile.gates[2]!.human_reason = "reason\n### Forged stage";
  const body = applyAgentGatesSection("Prose", hostile);
  assert.equal(body.split(START).length - 1, 1);
  assert.equal(body.split(END).length - 1, 1);
  assert.doesNotMatch(body, /^## Injected heading$|^### Forged stage$|^Closes #999$/m);
  assert.doesNotMatch(body, /\*bold\* \[link\]\(bad\)/);
  assert.match(body, /one/);
  assert.match(body, /reason/);
});

test("F8 S10 renders every reported state without invented run IDs or revision hashes", async () => {
  const { renderAgentGates } = await editor();
  const rendered = renderAgentGates(audit);
  for (const text of ["## Agent-approved gates", "### HLD", "### QA plan", "### Plan", "Round 1", "Round 2",
    "approved", "blocked", "failed", "changes-requested", "Clarify rollout", "missing_requirement",
    "No rollback check", "Rollback owner unclear", "Both critic launches failed", "Same runtime: no",
    "Same runtime: yes", "Checklist covers it", "Needs observation", "No observable rollback",
    "Cannot verify rollback", "Add a verification step"]) {
    assert.ok(rendered.includes(text), `missing ${text}`);
  }
  for (const absent of ["critic_run_id", "author_run_id", "revision_hash", "attempt_reserved", "author_revision"]) {
    assert.doesNotMatch(rendered, new RegExp(absent));
  }
  const approved = structuredClone(audit);
  approved.gates[2]!.human_verdict = "approved";
  approved.gates[2]!.verdict = "approved";
  assert.match(renderAgentGates(approved), /Human verdict: approved/i);
});

test("F8 marker editor keeps a final Closes line before its trailing whitespace", async () => {
  const { applyAgentGatesSection } = await editor();
  const body = applyAgentGatesSection("Prose\n\nCloses #269\n", audit);
  assert.ok(body.indexOf(START) < body.indexOf("Closes #269"));
  assert.ok(body.endsWith("Closes #269\n"));
});

test("F8 marker editor inserts after prose and only before the final non-blank Closes line", async () => {
  const { applyAgentGatesSection } = await editor();
  const earlierCloses = applyAgentGatesSection("Closes #1\nMore prose\n", audit);
  assert.ok(earlierCloses.indexOf("Closes #1") < earlierCloses.indexOf(START));
  assert.ok(earlierCloses.indexOf("More prose") < earlierCloses.indexOf(START));

  for (const body of ["Prose\nCloses #269", "Prose\n\nCloses #269", "Prose\n\nCloses #269\n"]) {
    const result = applyAgentGatesSection(body, audit);
    assert.match(result, /Prose(?:\r?\n){2}<!-- maestro:agent-approved-gates:start -->/);
    assert.match(result, /<!-- maestro:agent-approved-gates:end -->\n\nCloses #269/);
    assert.doesNotMatch(result, /\r/);
  }
  const closesOnly = applyAgentGatesSection("Closes #1", audit);
  assert.ok(closesOnly.indexOf(START) < closesOnly.indexOf("Closes #1"));
});

test("F8 removing a manually separated or end-positioned block preserves line boundaries", async () => {
  const { applyAgentGatesSection } = await editor();
  const block = `${START}\ninterior\n${END}`;
  assert.equal(applyAgentGatesSection(`Prose\n\n${block}\n\nCloses #269`, undefined), "Prose\n\nCloses #269");
  assert.equal(applyAgentGatesSection(`Prose\n\n${block}\n\n`, undefined), "Prose");
});

test("F8 insert and removal normalize only the managed section separators", async () => {
  const { applyAgentGatesSection } = await editor();
  for (const body of ["Prose", "Prose\n", "Prose\n\nCloses #269", "Prose\n\nCloses #269\n", "", "Closes #1",
    "Prose\r\n\r\nCloses #269\r\n"]) {
    const inserted = applyAgentGatesSection(body, audit);
    const expected = body === "Closes #1" ? "Closes #1" : body;
    assert.equal(applyAgentGatesSection(inserted, undefined), expected, JSON.stringify(body));
    assert.equal(applyAgentGatesSection(inserted, audit), inserted, "repeat application must be byte-identical");
  }
  const singleNewline = "Prose\nCloses #269";
  const inserted = applyAgentGatesSection(singleNewline, audit);
  assert.equal(applyAgentGatesSection(inserted, undefined), "Prose\n\nCloses #269");
  const lfBody = applyAgentGatesSection("Prose\n", audit);
  assert.doesNotMatch(lfBody, /\r/);
  assert.equal(applyAgentGatesSection(lfBody, undefined), "Prose\n");
});
