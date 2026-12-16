import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BRANCH_BUG_RULE } from "../../src/configure/manifest.ts";

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const readFile = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const SURFACES = [
  "plugin/skills/report-bug/SKILL.md",
  "plugin/skills/feature-start/SKILL.md",
  "plugin/skills/pull-request/SKILL.md",
  "plugin/skills/pr-merge/SKILL.md",
  "agents/triager.md",
  "docs/setup.md",
  "AGENTS.md",
];

test("every surface carries the canonical branch-only bug rule text", () => {
  const needle = collapse(BRANCH_BUG_RULE);
  for (const path of SURFACES) {
    const haystack = collapse(readFile(path));
    assert.ok(haystack.includes(needle), `${path} is missing the branch-only bug rule`);
  }
});
