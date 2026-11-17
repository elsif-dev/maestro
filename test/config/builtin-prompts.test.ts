import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_DIR } from "../../src/config/builtin.ts";
import { loadConfig } from "../../src/config/load.ts";
import { stepFeatureGate } from "../../src/feature/gate.ts";
import { blockingReasons, gateRepo } from "../helpers/gate.ts";

function prompt(name: string): string {
  return readFileSync(join(BUILTIN_DIR, `${name}.md`), "utf8");
}

test("PM prompt describes the feature PRD contract", () => {
  const text = prompt("pm");
  assert.match(text, /\.maestro\/docs\/prd\/<yyyy>-<mm>-<dd>-<prd>\.md/);
  assert.match(text, /Id \| Sub-feature \| Epic \| Serves \| Depends on \| Issue/);
  for (const section of ["Problem", "Who it serves", "Outcomes", "Sub-features", "Out of scope", "Risks and open questions"]) {
    assert.ok(text.includes(`## ${section}`), `missing ${section}`);
  }
  assert.match(text, /### F<n>\. <name>/);
  assert.match(text, /Given.*When.*Then/);
  assert.match(text, /\*\*Amended \(<date>\):\*\*/);
});

test("architect prompt describes both review and HLD contracts", () => {
  const text = prompt("architect");
  assert.match(text, /\*\*Status:\*\* Approved \| Issues Found/);
  assert.match(text, /<folder>\/architecture\.md/);
  assert.match(text, /Rejected:/);
  assert.match(text, /\*\*User-visible:\*\* yes \| no — <reason>/);
  for (const section of ["Decisions", "Reuse", "Interfaces", "Data flow", "Failure handling", "Risks"]) {
    assert.ok(text.includes(`## ${section}`), `missing ${section}`);
  }
});

test("UX prompt describes mockups and resumed feedback", () => {
  const text = prompt("ux-designer");
  assert.match(text, /<folder>\/ux\.md/);
  assert.match(text, /mockups\//);
  assert.match(text, /round.s proxy annotations and chat text/);
  assert.match(text, /self-contained HTML/);
  assert.match(text, /no external URLs/);
  for (const section of ["Flows", "Screens and states", "Accessibility"]) {
    assert.ok(text.includes(`## ${section}`), `missing ${section}`);
  }
});

test("UX prompt describes the ux-review modes", () => {
  const text = prompt("ux-designer");
  assert.ok(text.includes(".maestro/docs/ux/"), "missing .maestro/docs/ux/");
  for (const mode of ["mode: extrapolate", "mode: revise", "mode: finalize"]) {
    assert.ok(text.includes(mode), `missing ${mode}`);
  }
  assert.match(text, /tokens\.css/);
  assert.match(text, /selector/);
  assert.match(text, /Changes from current app/);
});

test("PM prompt carries the settled design into the PRD", () => {
  const text = prompt("pm");
  assert.match(text, /\*\*Design:\*\*/);
});

test("PO prompt reviews feature slicing without writing story docs", () => {
  const text = prompt("po");
  assert.match(text, /wholly deliverable/);
  assert.match(text, /supporting tasks/);
  assert.match(text, /order/);
  assert.match(text, /dependencies|Depends on/);
  assert.doesNotMatch(text, /\.maestro\/docs\/story\//);
});

test("dev prompt reads its plan task and covered scenarios", () => {
  const text = prompt("dev");
  assert.match(text, /plan\.md/);
  assert.match(text, /Covers/);
});

test("reviewer prompt reads its plan task and covered scenarios", () => {
  const text = prompt("reviewer");
  assert.match(text, /plan\.md/);
  assert.match(text, /Covers/);
});

test("reviewer critic contract follows the dispatched gate opener and blocking reasons", async () => {
  const p = gateRepo();
  const result = await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
    config: loadConfig(p.root), store: p.store, dispatch: p.dispatch, now: () => Date.now(), env: p.env });
  assert.equal(result.action, "wait");
  const brief = String(p.calls[0]?.brief);
  const opener = brief.match(/^(Review stage )(hld|qa-plan|plan)( at repository-relative path )/);
  assert.ok(opener, "gate dispatch must begin with the stage review opener");
  const trigger = `${opener[1]}<hld|qa-plan|plan>${opener[3]}`;
  assert.equal("Review this diff against its brief and project rules.".startsWith(opener[0]), false);

  const text = prompt("reviewer");
  assert.ok(text.includes("Plan-gate critic"));
  assert.ok(text.includes(trigger), "critic trigger must match the dispatched gate opener");
  assert.match(text, /(?:only|solely) when[^\n]*(?:starts|begins|opens)/i);
  for (const token of ["version", "1", "findings", "recommendation", "strongest_objection", "approve", "changes_requested"]) {
    assert.ok(text.includes(token), `critic contract missing ${token}`);
  }
  assert.match(text, /(?:nonempty|non-empty|not empty)[^\n]*strongest_objection|strongest_objection[^\n]*(?:nonempty|non-empty|not empty)/i);
  assert.match(text, /(?:approval|approv(?:e|ing))[^\n]*strongest_objection|strongest_objection[^\n]*(?:approval|approv(?:e|ing))/i);
  for (const reason of blockingReasons) assert.ok(text.includes(reason), `critic contract missing ${reason}`);
  assert.match(text, /blocking["` ]*:["` ]*false/);
  assert.match(text, /(?:critic mode|plan-gate critic)[^\n]*(?:no|do not|must not)[^\n]*verdict:|(?:no|do not|must not)[^\n]*verdict:[^\n]*(?:critic mode|plan-gate critic)/i);
});

test("ordinary diff review keeps its instructions and final verdict", () => {
  const text = prompt("reviewer");
  assert.match(text, /Inspect the diff/);
  assert.match(text, /For every finding, give `path:line`/);
  assert.match(text, /verdict: approve, or verdict: changes/);
});
