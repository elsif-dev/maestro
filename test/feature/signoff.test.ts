import assert from "node:assert/strict";
import test from "node:test";
import { parseDoc } from "../../src/feature/doc.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import { approvalMessage, stageLabel } from "../../src/feature/stages.ts";
import { readSignoff, rebuildSignoff, renderSignoff, parseScenarios, scenarios, setVerdict, signoffGate, signoffHeading, type SignoffRow } from "../../src/feature/signoff.ts";

const qaPlan = parseDoc("qa-plan.md", `# QA plan\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Empty list | AC1 | automated | y | test/list.test.ts shows empty |\n| S2 | Keyboard flow | F3 | manual | n | |\n`);

test("scenarios parses the qa-plan table", () => {
  const rows = scenarios(qaPlan);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.test, "");
  assert.deepEqual({ mode: rows[0]!.mode, userFacing: rows[0]!.userFacing, line: rows[0]!.line }, { mode: "automated", userFacing: true, line: 6 });
});

const planHead = "# QA plan\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Empty list | AC1 | automated | y | test/list.test.ts |\n";

test("scenarios rejects a scenario row a blank line cut off from the table, naming its line (#428)", () => {
  const plan = parseDoc("qa-plan.md", `${planHead}\n| S2 | Added later | AC1 | automated | n | test/b.test.ts |\n| S3 | Also later | AC1 | manual | n | |\n\nCoverage: S1-S3\n`);
  assert.deepEqual(parseScenarios(plan).problems.map(p => p.line), [8, 9]);
  assert.throws(() => scenarios(plan), /qa-plan\.md line 8: S2 is outside the Scenarios table; a blank or non-table line above it ends the table/);
  const detail = parseDoc("qa-plan.md", `${planHead}\n| ID | Detail |\n|---|---|\n| S1 | Longer notes |\n`);
  assert.deepEqual(parseScenarios(detail).problems, []);
  const fence = "`".repeat(3);
  const fenced = parseDoc("qa-plan.md", `${planHead}\nExample:\n\n${fence}md\n| S9 | example | AC1 | manual | n | |\n${fence}\n`);
  assert.deepEqual(parseScenarios(fenced).problems, []);
  const hashLine = parseDoc("qa-plan.md", `${planHead}\n#1 is the first scenario.\n| S9 | later | AC1 | manual | n | |\n`);
  assert.deepEqual(parseScenarios(hashLine).problems.map(p => p.line), [9]);
  const header = parseDoc("qa-plan.md", planHead.replace("| Test |", "| Evidence |"));
  assert.throws(() => scenarios(header), /qa-plan\.md line 4: Scenarios table is missing columns: Test/);
  assert.equal(scenarios(detail).length, 1);
});

test("scenarios rejects a table row that fails validation instead of dropping it (#428)", () => {
  const bad = (row: string) => () => scenarios(parseDoc("qa-plan.md", `${planHead}${row}\n`));
  assert.throws(bad("| S2 | Pipe | in cell | AC1 | automated | n | t |"), /qa-plan\.md line 7: S2: row has 7 cells but the header has 6; escape a \| inside a cell as \\\|/);
  assert.throws(bad("| S2 | No test | AC1 | automated | n | |"), /line 7: S2: an automated scenario needs a Test/);
  assert.throws(bad("| S2 | Scripted | AC1 | scripted | n | t |"), /line 7: S2: Mode must be automated or manual \(got "scripted"\)/);
  assert.throws(bad("| S2 | Yes | AC1 | manual | yes | |"), /line 7: S2: User-facing must be y or n \(got "yes"\)/);
  assert.throws(bad("| S2a | Id | AC1 | manual | n | |"), /line 7: Id must be S<n> \(got "S2a"\)/);
  assert.throws(bad("| S2 |  | AC1 | manual | n | |"), /line 7: S2: Scenario is required/);
  assert.throws(bad("| S2 | No source |  | manual | n | |"), /line 7: S2: Source is required/);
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
  assert.throws(() => setVerdict(rows, "S9", "qa", "Pass", undefined, "the Scenarios table of qa-plan.md"), /unknown scenario S9: it is not in the Scenarios table of qa-plan\.md/);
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
