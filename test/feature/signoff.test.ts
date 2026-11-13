import assert from "node:assert/strict";
import test from "node:test";
import { parseDoc } from "../../src/feature/doc.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import { approvalMessage, stageLabel } from "../../src/feature/stages.ts";
import { readSignoff, rebuildSignoff, renderSignoff, scenarios, setVerdict, signoffGate, signoffHeading, type SignoffRow } from "../../src/feature/signoff.ts";

const qaPlan = parseDoc("qa-plan.md", `# QA plan\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Empty list | AC1 | automated | y | test/list.test.ts shows empty |\n| S2 | Keyboard flow | F3 | manual | n | |\n`);

test("scenarios parses the qa-plan table", () => {
  const rows = scenarios(qaPlan);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.test, "");
  assert.deepEqual({ mode: rows[0]!.mode, userFacing: rows[0]!.userFacing, line: rows[0]!.line }, { mode: "automated", userFacing: true, line: 6 });
});

test("render then read round-trips", () => {
  const rows: SignoffRow[] = [{ id: "S1", scenario: "Empty list", mode: "automated", userFacing: true, qa: "Pass", user: "Works", note: "looks good" }];
  const rendered = renderSignoff("# Sign-off: F3 list", "**Feature:** F3 list (#42)", rows);
  assert.deepEqual(readSignoff(rendered), rows);
  assert.match(rendered, /^# Sign-off: F3 list\n\*\*Feature:\*\* F3 list \(#42\)\n\*\*Readiness:\*\* Unverified\n\n\| Id \| Scenario \| Mode \| User-facing \| QA \| User \| Note \|/);
});

test("signoff heading formats bare and prefixed issue numbers once", () => {
  const ref = { id: "F3", title: "Gift checkout" } as FeatureRef;
  for (const [issue, label] of [["42", "#42"], ["#42", "#42"], ["T3", "T3"], ["https://github.com/org/repo/issues/42", "https://github.com/org/repo/issues/42"]]) {
    assert.equal(signoffHeading({ ...ref, issue }).headerLine, `**Feature:** F3 Gift checkout (${label})`);
  }
});

test("rebuild keeps verdicts by id and adds new rows Unverified", () => {
  const before = scenarios(qaPlan);
  const prev = rebuildSignoff(before, []);
  prev[0]!.qa = "Pass";
  prev[0]!.user = "Works";
  prev[0]!.note = "done";
  const next = rebuildSignoff([before[0]!, { ...before[1]!, id: "S3", scenario: "New flow" }], prev);
  assert.deepEqual(next.map(({ id, qa, user, note }) => ({ id, qa, user, note })), [
    { id: "S1", qa: "Pass", user: "Works", note: "done" },
    { id: "S3", qa: "Unverified", user: "", note: "" },
  ]);
});

test("setVerdict rejects an unknown id and a bad verdict", () => {
  const rows = rebuildSignoff(scenarios(qaPlan), []);
  assert.throws(() => setVerdict(rows, "S9", "qa", "Pass"), /unknown scenario S9/);
  assert.throws(() => setVerdict(rows, "S1", "user", "Maybe"), /verdict must be one of Works, Broken/);
});

test("signoffGate applies QA and user-visible gates", () => {
  const rows = rebuildSignoff(scenarios(qaPlan), []);
  rows[0]!.qa = "Fail";
  rows[0]!.user = "Broken";
  rows[1]!.user = "Works";
  assert.deepEqual(signoffGate(rows, true), { ok: false, blocking: ["S1"] });
  rows[0]!.qa = "Pass";
  assert.deepEqual(signoffGate(rows, true), { ok: false, blocking: ["S1"] });
  assert.deepEqual(signoffGate(rows, false), { ok: true, blocking: [] });
  rows[1]!.qa = "Unverified";
  assert.deepEqual(signoffGate(rows, false), { ok: true, blocking: [] });
});

test("stage labels and approval messages use the workflow values", () => {
  assert.equal(stageLabel("finish"), "stage:verify");
  assert.equal(stageLabel("done"), "stage:done");
  assert.equal(approvalMessage("plan", "foo/F3-x"), "plan: approve foo/F3-x");
});

test("readSignoff names the line, row and cell of an invalid scenario row instead of dropping it (#200)", () => {
  const head = "# Sign-off\n**Feature:** x\n**Readiness:** Unverified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n";
  const bad = (row: string) => () => readSignoff(`${head}| S1 | Demo | manual | y | Pass | | |\n${row}\n`);
  assert.throws(bad("| S2 | Demo | manual | y | Unverified | Unverified | n |"), /line 8: S2: User must be blank, Works or Broken \(got "Unverified"\)/);
  assert.throws(bad("| S2 | Demo | manual | y | Done | | n |"), /line 8: S2: QA must be Pass, Fail or Unverified \(got "Done"\)/);
  assert.throws(bad("| S2 | Demo | sometimes | y | Pass | | n |"), /line 8: S2: Mode must be automated or manual/);
  assert.throws(bad("| S2 | Demo | manual | yes | Pass | | n |"), /line 8: S2: User-facing must be y or n/);
  assert.throws(bad("| X2 | Demo | manual | y | Pass | | n |"), /line 8: Id must be S<n> \(got "X2"\)/);
  assert.throws(() => readSignoff("| Id | Scenario | QA |\n|---|---|---|\n| S1 | Demo | Pass |\n"), /sign-off table is missing columns: Mode, User-facing, User, Note/);
  assert.equal(readSignoff(`${head}| S1 | Demo | manual | y | Pass | | |\n`).length, 1);
  assert.deepEqual(readSignoff(""), []);
});
