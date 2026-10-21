import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const readSkill = () => readFileSync(new URL("../../plugin/skills/configure/SKILL.md", import.meta.url), "utf8");

test("frontmatter names the skill", () => {
  const skill = readSkill();
  assert.ok(skill.startsWith("---\n"));
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  assert.ok(frontmatter);
  assert.match(frontmatter[1], /^name: configure$/m);
  assert.match(frontmatter[1], /^description: Use when /m);
});

test("calls configure_check with a CLI fallback", () => {
  const skill = readSkill();
  assert.ok(skill.includes("configure_check"));
  assert.ok(skill.includes("maestro configure check --json"));
});

test("no longer references agents-block.md", () => {
  assert.ok(!readSkill().includes("agents-block"));
  assert.ok(!existsSync(fileURLToPath(new URL("../../plugin/skills/configure/agents-block.md", import.meta.url))));
});

test("shows the block diff built from proposed", () => {
  const skill = readSkill();
  assert.ok(skill.includes("proposed"));
  assert.match(skill, /diff/i);
});

test("explains missing and removed rules with since", () => {
  const skill = readSkill();
  assert.ok(skill.includes("missing"));
  assert.ok(skill.includes("removed"));
  assert.ok(skill.includes("since"));
});

test("lists conflicts as line N: text to suggestion", () => {
  const skill = readSkill();
  assert.match(skill, /line N: text.*suggestion/);
});

test("asks through AskUserQuestion with the three block options", () => {
  const skill = readSkill();
  assert.ok(skill.includes("AskUserQuestion"));
  assert.ok(skill.includes("Apply the block update (Recommended)"));
  assert.ok(skill.includes("Apply block + selected suggestions"));
  assert.ok(skill.includes("Leave unchanged"));
  assert.match(skill, /multiSelect/i);
});

test("never commits and never edits outside the block for unselected suggestions", () => {
  const skill = readSkill();
  assert.ok(skill.includes("never commit") || skill.includes("Never commit"));
  assert.match(skill, /never edit[s]? outside the block/i);
});

test("mentions the SessionStart hook nudge", () => {
  const skill = readSkill();
  assert.match(skill, /SessionStart/);
});
