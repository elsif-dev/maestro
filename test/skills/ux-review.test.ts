import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readSkill = () => readFileSync(new URL("../../plugin/skills/ux-review/SKILL.md", import.meta.url), "utf8");

test("frontmatter names the skill", () => {
  const skill = readSkill();
  assert.ok(skill.startsWith("---\n"));
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  assert.ok(frontmatter);
  assert.match(frontmatter[1], /^name: ux-review$/m);
  assert.match(frontmatter[1], /^description: Use when /m);
});

test("computes feedback_through before resuming the designer, then passes it to ux_snapshot", () => {
  const skill = readSkill();
  assert.ok(skill.includes("Before resuming `ux-designer`, compute that round's `feedback_through` yourself"));
  assert.ok(skill.includes("ux_snapshot"));
  assert.match(skill, /feedback_through/);
});

test("omits feedback_through for v0 and for chat-only rounds", () => {
  const skill = readSkill();
  assert.ok(skill.includes("omitting `feedback_through`"));
  assert.ok(skill.includes("Omit `feedback_through` for a chat-only round"));
});

test("asks through AskUserQuestion", () => {
  assert.ok(readSkill().includes("AskUserQuestion"));
});

test("hands off to /prd <slug>", () => {
  assert.ok(readSkill().includes("/prd <slug>"));
});
