import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const setup = () => readFileSync(new URL("../../docs/setup.md", import.meta.url), "utf8");

test("F1 S7 docs/setup.md documents workflow.auto_approve", () => {
  const body = setup();
  assert.ok(body.includes("auto_approve: [hld, qa-plan, plan]"));
  assert.ok(body.includes("the default is []"));
  assert.ok(body.includes("lease_hook: deny"));
  assert.ok(body.includes("`workflow.auto_approve` lists the plan gates a critic may approve. The only legal names are `hld`, `qa-plan`, and `plan`. Omit the key, or set `[]`, and no stage is opted in; that empty list is the default. The sample above opts in all three. Any other name, including `ux`, `signoff`, `merge`, `prd`, and `idea`, fails config load, and the error names that entry. A repeated legal name is stored once, in the order first written. `auto_approve` in `.maestro/config.local.yml` replaces the committed list and does not append. In feature-start, an opted-in stage runs the critic gate for up to three rounds; it asks the person if the gate escalates or is on the human path. An unlisted stage keeps its existing prompt. The controller instructions are in `plugin/skills/feature-start/stages/f3-hld.md`, `f4-qa-plan.md`, `f5-plan.md`, and `critic-gate.md`."));
});
