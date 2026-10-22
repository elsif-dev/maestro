import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_DIR } from "../../src/config/builtin.ts";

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
