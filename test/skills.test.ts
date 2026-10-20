import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { USAGE } from "../src/cli/args.ts";

const root = new URL("../plugin/skills/", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const stages = {
  prd: ["p1-discover", "p2-draft", "p3-review", "p4-approve", "p5-backlog", "p6-merge"],
  "feature-start": ["f1-design", "f2-ux", "f3-hld", "f4-qa-plan", "f5-plan", "f6-build", "f7-verify", "f8-finish", "task-path"],
};
const headings = ["Enter when", "Dispatch", "Check", "Gate", "On changes", "Exit"];

function markdownFiles(dir: string): string[] {
  return readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}${entry.name}`;
    return entry.isDirectory() ? markdownFiles(`${path}/`) : entry.name.endsWith(".md") ? [path] : [];
  });
}

test("workflow skills name every stage file and each stage has the required sections", () => {
  for (const [skill, names] of Object.entries(stages)) {
    const body = read(`${skill}/SKILL.md`);
    assert.match(body, /^---\nname: .+\ndescription: Use when /);
    for (const name of names) {
      const path = `${skill}/stages/${name}.md`;
      assert.ok(body.includes(`stages/${name}.md`), `${skill} does not name ${path}`);
      const stage = read(path);
      assert.deepEqual([...stage.matchAll(/^## (.+)$/gm)].map((match) => match[1]), headings, path);
      assert.ok(stage.trim().split("\n").length < 60, `${path} exceeds 59 lines`);
    }
    assert.deepEqual(markdownFiles(`${skill}/stages/`).sort(), names.map((name) => `${skill}/stages/${name}.md`).sort());
  }
});

test("skill CLI commands and MCP tool names exist in the checked-in interfaces", () => {
  const files = markdownFiles("");
  const tools = readFileSync(new URL("../src/mcp/tools.ts", import.meta.url), "utf8");
  const commands = new Set([...USAGE.matchAll(/^  ([a-z][\w-]*)\b/gm)].map((match) => match[1]));
  const feature = new Set([...USAGE.matchAll(/\b(start|resolve|stage|check|new|approve|signoff|finish)\b/g)].map((match) => match[1]));
  const issue = new Set([...USAGE.matchAll(/^  issue ([a-z][\w-]*)/gm), ...USAGE.matchAll(/^  issue [^\n]*\|([a-z][\w-]*)/gm)].map((match) => match[1]));
  for (const file of files) {
    const body = read(file);
    for (const match of body.matchAll(/`maestro (\w+)(?: (\w+))?[^`]*`/g)) {
      const [, command, sub] = match;
      assert.ok(commands.has(command), `${file}: unknown maestro ${command}`);
      if (command === "feature") assert.ok(sub && feature.has(sub), `${file}: unknown maestro feature ${sub}`);
      if (command === "issue" && sub) assert.ok(issue.has(sub), `${file}: unknown maestro issue ${sub}`);
      if (command === "config") assert.equal(sub, "check", `${file}: unknown maestro config ${sub}`);
    }
    for (const match of body.matchAll(/\b(?:feature|issue)_(?!tracker\b)[a-z_]+\b/g)) {
      assert.ok(tools.includes(`registerTool("${match[0]}"`), `${file}: unknown MCP tool ${match[0]}`);
    }
  }
});
