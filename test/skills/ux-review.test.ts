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

test("mockup review collects proxy annotations before snapshot and addresses them", () => {
  const skill = readSkill();
  assert.match(skill, /maestro serve --proxy http:\/\/127\.0\.0\.1:<MAESTRO_PORT>\/ --slug <slug>/);
  assert.match(skill, /maestro ux follow <slug>/);
  assert.match(skill, /On every wake call `ux_annotations`/);
  assert.match(skill, /After `ux_snapshot`, call `ux_address` for each annotation/);
});

test("review has no old mockup feedback channel", () => {
  const skill = readSkill();
  assert.doesNotMatch(skill, /feedback_through|ux wait|ux_wait|feedback box/i);
  assert.match(skill, /Chat text the user types also counts as round input/);
});

test("asks through AskUserQuestion", () => {
  assert.ok(readSkill().includes("AskUserQuestion"));
});

test("hands off to /prd <slug>", () => {
  assert.ok(readSkill().includes("/prd <slug>"));
});
