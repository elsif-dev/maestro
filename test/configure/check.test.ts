import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { factsFor } from "../../src/configure/facts.ts";
import { renderBlock } from "../../src/configure/render.ts";
import { checkInstructions, resolveTarget } from "../../src/configure/check.ts";
import { lint, LINT_RULES } from "../../src/configure/lint.ts";
import type { Config } from "../../src/config/schema.ts";

const cfg = { issue_tracker: { kind: "github" }, services: { web: 3000 }, multiplexer: "herdr", roles: { reviewer: {}, pm: {}, "ux-designer": {} }, workflow: { test_command: "npm test", signoff_url: "http://localhost" }, pr: {}, billing: {} } as unknown as Config;
const facts = factsFor(cfg, "0.2.0");
const fixture = (name: string) => readFileSync(new URL(`../fixtures/configure/${name}`, import.meta.url), "utf8");

test("render is deterministic and conditional", () => {
  const a = renderBlock(facts);
  assert.deepEqual(a, renderBlock(facts));
  assert.equal(a.hash, "e0f6ed29");
  assert.match(a.text, /maestro:begin v=0\.2\.0 h=[a-f0-9]{8} rules=/);
  assert.ok(a.ids.includes("ports"));
  assert.ok(a.ids.includes("finish"));
  const minimal = renderBlock(factsFor({ ...cfg, services: {}, issue_tracker: { kind: "none" } }, "0.2.0"));
  assert.equal(minimal.hash, "81f0a463");
  assert.ok(!minimal.ids.includes("ports"));
});

test("classification and proposed block", () => {
  const block = renderBlock(facts).text;
  assert.equal(checkInstructions({ text: `# X\n\n${block}`, facts, file: "AGENTS.md" }).block, "current");
  const old = block.replace("v=0.2.0", "v=0.1.0");
  assert.equal(checkInstructions({ text: old, facts, file: "AGENTS.md" }).block, "outdated");
  const edited = checkInstructions({ text: block.replace("Start every", "Begin every"), facts, file: "AGENTS.md" });
  assert.equal(edited.edited, true);
  assert.equal(edited.proposed, block);
  assert.equal(checkInstructions({ text: fixture("broken.md"), facts, file: "AGENTS.md" }).block, "broken");
  const legacy = checkInstructions({ text: fixture("legacy.md"), facts, file: "AGENTS.md" });
  assert.equal(legacy.block, "legacy");
  assert.match(legacy.proposed, /## Other\nPreserve this\./);
  assert.doesNotMatch(legacy.proposed, /Old guidance/);
  assert.equal(checkInstructions({ text: fixture("missing.md"), facts, file: "AGENTS.md" }).block, "missing");
  assert.equal(checkInstructions({ text: block.replaceAll("\n", "\r\n"), facts, file: "AGENTS.md" }).block, "current");
});

test("stamp changes list missing and removed rules", () => {
  const block = renderBlock(facts).text;
  const altered = block.replace("worktrees,mcp-over-bash", "obsolete,mcp-over-bash");
  const report = checkInstructions({ text: altered, facts, file: "AGENTS.md" });
  assert.ok(report.missing.some((r) => r.id === "worktrees" && r.since === "0.2.0"));
  assert.deepEqual(report.removed, [{ id: "obsolete" }]);
});

test("target selection", () => {
  assert.equal(resolveTarget({ agents: null, claude: "# Claude" }).file, "CLAUDE.md");
  assert.equal(resolveTarget({ agents: null, claude: "@AGENTS.md" }).file, "AGENTS.md");
  assert.equal(resolveTarget({ agents: "# Agents", claude: "# Claude" }).file, "AGENTS.md");
});

test("lint catches affirmative conflicts outside block and skips negation", () => {
  const block = renderBlock(facts).text;
  const text = `Never use git worktree add.\ngit worktree add x\nPORT=3000\n${block}gh pr merge\n`;
  const conflicts = lint(text, facts);
  assert.deepEqual(conflicts.map((c) => c.line), [2, 3, block.split("\n").length + 3]);
});

test("every lint rule matches its affirmative example", () => {
  const examples: Record<string, string> = {
    "other-workflow": "Use superpowers:brainstorming",
    "spec-location": "Write new specs to docs/superpowers/",
    "git-worktree": "git worktree add branch",
    "gh-issue": "gh issue create",
    "gh-pr": "gh pr merge",
    "hardcoded-port": "PORT=3000",
    "wrong-mux": "Open cmux",
    "main-work": "commit directly to main",
    "never-remove": "never remove your own worktree",
    "pin-tier": "always pin --tier",
    bypass: "Use --dangerously-skip-permissions",
  };
  for (const rule of LINT_RULES) {
    const line = examples[rule.id]!;
    assert.ok(lint(line, facts).some((c) => c.rule === rule.id), rule.id);
    if (rule.negatable) assert.ok(!lint(`Do not ${line}`, facts).some((c) => c.rule === rule.id), `negated ${rule.id}`);
  }
});
