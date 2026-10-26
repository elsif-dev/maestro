import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readSkill = () => readFileSync(new URL("../../plugin/skills/idea/SKILL.md", import.meta.url), "utf8");

test("frontmatter names the skill", () => {
  const skill = readSkill();
  assert.ok(skill.startsWith("---\n"));
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  assert.ok(frontmatter);
  assert.match(frontmatter[1], /^name: idea$/m);
  assert.match(frontmatter[1], /^description: \S.*$/m);
});

test("hands off with the bmad kickoff", () => {
  const skill = readSkill();
  for (const text of ["start_work", "prd/<slug>", "/prd <slug>, continuing a hand-off.", 'maestro start prd/<slug> --prompt "/prd <slug>, continuing a hand-off."']) {
    assert.ok(skill.includes(text), `missing ${text}`);
  }
});

test("writes the concept under runs/ideas", () => {
  const skill = readSkill();
  assert.ok(skill.includes(".maestro/runs/ideas/"));
  assert.ok(skill.includes("--git-common-dir"));
});

test("concept template has every section", () => {
  const skill = readSkill();
  for (const section of [
    "## Concept (from maestro:idea)",
    "**Pitch:**",
    "### Problem",
    "### Who it's for",
    "### The idea",
    "### What makes it remarkable",
    "### Smallest valuable version",
    "### Outcomes",
    "### Not doing",
    "### Directions considered",
    "### Risks",
    "### Settled vs. open for P1",
    "**Settled:**",
    "**Open:**",
    "**Status:**",
    "**Slug:**",
  ]) {
    assert.ok(skill.includes(section), `missing ${section}`);
  }
});

test("names every phase", () => {
  const skill = readSkill();
  for (const phase of ["Spark", "Ground", "Diverge", "Remarkable", "Converge", "Concept"]) {
    assert.ok(skill.includes(phase), `missing ${phase}`);
  }
});

test("asks through AskUserQuestion", () => {
  assert.ok(readSkill().includes("AskUserQuestion"));
});

test("checks the slug's branch", () => {
  assert.ok(readSkill().includes("refs/heads/prd/<slug>"));
});

test("resumes a parked concept in place", () => {
  const skill = readSkill();
  for (const text of ["**Status:** Draft", "**Status:** Approved", "update that same file", "do not create a second concept file"]) {
    assert.ok(skill.includes(text), `missing ${text}`);
  }
});

test('Concept writes a Draft file after the branch check and before asking approval', () => {
  const skill = readSkill();
  const concept = skill.indexOf('6. **Concept:**');
  const check = skill.indexOf('refs/heads/prd/<slug>', concept);
  const draft = skill.indexOf('**Status:** Draft', concept);
  const open = skill.indexOf('open_page', concept);
  const question = skill.indexOf('AskUserQuestion', concept);
  assert.ok(concept >= 0 && check > concept && draft > check && open > draft && question > open);
  assert.ok(skill.indexOf('**Status:** Approved', question) > question);
});

test("reports a manual start command with the concept path", () => {
  const skill = readSkill();
  assert.ok(skill.includes("If the result has a `command`"));
  assert.ok(skill.includes("give the user that command to run and the concept path"));
});

test("is self-contained without superpowers", () => {
  const skill = readSkill();
  assert.doesNotMatch(skill, /superpowers/i);
});

test("runs dir is gitignored", () => {
  const gitignore = readFileSync(new URL("../../.gitignore", import.meta.url), "utf8");
  assert.match(gitignore, /^\.maestro\/runs\/$/m);
});
