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

test("approval opens the rendered UX page in the pane, settles after yes, then checks", () => {
  const skill = readSkill();
  const u3 = skill.match(/### U3 gate([\s\S]*?)(?=\n## |$)/)?.[1] ?? "";
  assert.match(u3, /open_page[\s\S]*?ref:\s*(?:<slug>|slug)[\s\S]*?kind:\s*['`]ux['`]/);
  assert.match(u3, /Approve this design\?/);
  assert.ok(u3.indexOf("ux_settle") > u3.indexOf("Approve this design?"));
  assert.ok(u3.indexOf("ux_check") > u3.indexOf("ux_settle"));
});

test("drift and change requests iterate through designer without direct artifact edits", () => {
  const skill = readSkill();
  assert.match(skill, /More changes first/);
  assert.match(skill, /changed/);
  assert.match(skill, /ux-designer/);
  assert.match(skill, /never edits `ux\.md` or `mockups\//);
});

test("CLI and hybrid reviews require success and error frames alongside HTML", () => {
  const skill = readSkill();
  assert.match(skill, /\.txt/);
  assert.match(skill, /\.ansi/);
  assert.match(skill, /error/);
  assert.match(skill, /hybrid/i);
  assert.match(skill, /CLI|MCP/);
});
