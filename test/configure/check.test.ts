import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { factsFor } from "../../src/configure/facts.ts";
import { renderBlock } from "../../src/configure/render.ts";
import { checkInstructions, resolveTarget } from "../../src/configure/check.ts";
import { lint, LINT_RULES } from "../../src/configure/lint.ts";
import { BRANCH_BUG_RULE, LEGACY_RULE_IDS, RULES } from "../../src/configure/manifest.ts";
import type { Config } from "../../src/config/schema.ts";

const cfg = { issue_tracker: { kind: "github" }, services: { web: 3000 }, multiplexer: "herdr", roles: { reviewer: {}, pm: {}, "ux-designer": {} }, workflow: { test_command: "npm test", signoff_url: "http://localhost" }, pr: {}, billing: {} } as unknown as Config;
const facts = factsFor(cfg, "0.2.0");
const fixture = (name: string) => readFileSync(new URL(`../fixtures/configure/${name}`, import.meta.url), "utf8");

test("render is deterministic and conditional", () => {
  const a = renderBlock(facts);
  assert.deepEqual(a, renderBlock(facts));
  assert.equal(a.hash, "38512933");
  assert.match(a.text, /maestro:begin v=0\.2\.0 h=[a-f0-9]{8} rules=/);
  assert.ok(a.ids.includes("ports"));
  assert.ok(a.ids.includes("finish"));
  const minimal = renderBlock(factsFor({ ...cfg, services: {}, issue_tracker: { kind: "none" } }, "0.2.0"));
  assert.equal(minimal.hash, "40400c72");
  assert.ok(!minimal.ids.includes("ports"));
});

test("branch-bugs rule is reported missing and rendered", () => {
  const block = renderBlock(facts).text;
  const withoutBranchBugs = block.replace("branch-bugs,", "");
  const report = checkInstructions({ text: withoutBranchBugs, facts, file: "AGENTS.md" });
  assert.ok(report.missing.some((r) => r.id === "branch-bugs" && r.title === "Branch-only bugs" && r.since === "0.2.0"));
  assert.match(block, new RegExp(BRANCH_BUG_RULE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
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
  assert.ok(report.missing.some((r) => r.id === "worktrees" && r.since === "0.1.0"));
  assert.deepEqual(report.removed, [{ id: "obsolete" }]);
});

test("legacy rules retain their original since and are present in unstamped blocks", () => {
  assert.deepEqual(LEGACY_RULE_IDS, ["worktrees", "dispatch", "roles", "tracker", "ports"]);
  for (const rule of RULES) assert.equal(rule.since, LEGACY_RULE_IDS.includes(rule.id) ? "0.1.0" : "0.2.0", rule.id);
  const unstamped = checkInstructions({ text: `# X\n\n${fixture("unstamped.md")}`, facts, file: "AGENTS.md" });
  assert.equal(unstamped.block, "outdated");
  assert.deepEqual(unstamped.missing.map((r) => r.id), renderBlock(facts).ids.filter((id) => !LEGACY_RULE_IDS.includes(id)));
  const legacy = checkInstructions({ text: fixture("legacy.md"), facts, file: "AGENTS.md" });
  assert.deepEqual(legacy.missing.map((r) => r.id), renderBlock(facts).ids.filter((id) => !LEGACY_RULE_IDS.includes(id)));
  const brokenLegacy = checkInstructions({ text: `${fixture("legacy.md")}<!-- maestro:begin -->\n`, facts, file: "AGENTS.md" });
  assert.equal(brokenLegacy.block, "broken");
  assert.deepEqual(brokenLegacy.missing.map((r) => r.id), renderBlock(facts).ids.filter((id) => !LEGACY_RULE_IDS.includes(id)));
  const missing = checkInstructions({ text: fixture("missing.md"), facts, file: "AGENTS.md" });
  assert.deepEqual(missing.missing.map((r) => r.id), renderBlock(facts).ids);
});

test("testing guidance mentions QA only when the role exists", () => {
  const without = renderBlock(facts).text;
  assert.doesNotMatch(without, /dispatch `qa`/);
  const withQa = renderBlock(factsFor({ ...cfg, roles: { ...cfg.roles, qa: {} as Config["roles"][string] } }, "0.2.0")).text;
  assert.match(withQa, /dispatch `qa`/);
});

test("S2/S3: tune guidance appears only with subscription billing and canonicalizes old stamps", async () => {
  const subscribed = renderBlock(factsFor({ ...cfg, billing: { claude: { mode: "subscription" } } } as Config, "0.2.0"));
  assert.ok(subscribed.ids.includes("tune"));
  assert.match(subscribed.text, /\/maestro:tune/);
  const without = renderBlock(factsFor({ ...cfg, billing: {} } as Config, "0.2.0"));
  assert.ok(!without.ids.includes("tune"));
  const oldId = subscribed.text.replace(/(rules=[^\s]*?)tune/, "$1balance-agents").replaceAll("/maestro:tune", "/maestro:balance-agents");
  const { RULE_RENAMES } = await import("../../src/configure/manifest.ts").catch(() => ({ RULE_RENAMES: undefined }));
  assert.deepEqual(RULE_RENAMES, { "balance-agents": "tune" });
  const report = checkInstructions({ text: oldId, facts: factsFor({ ...cfg, billing: { claude: { mode: "subscription" } } } as Config, "0.2.0"), file: "AGENTS.md" });
  assert.equal(report.block, "outdated");
  assert.ok(!report.missing.some((rule) => rule.id === "tune"));
  assert.ok(!report.removed.some((rule) => rule.id === "balance-agents"));
  assert.match(report.proposed, /\/maestro:tune/);
  const noSubscription = checkInstructions({ text: subscribed.text, facts: factsFor({ ...cfg, billing: {} } as Config, "0.2.0"), file: "AGENTS.md" });
  assert.ok(noSubscription.removed.some((rule) => rule.id === "tune"));
});

test("a current block without a final newline stays current and proposal gains one", () => {
  const block = renderBlock(facts).text.trimEnd();
  const report = checkInstructions({ text: block, facts, file: "AGENTS.md" });
  assert.equal(report.block, "current");
  assert.equal(report.proposed, `${block}\n`);
  const withSuffix = checkInstructions({ text: `${block}\n## Later`, facts, file: "AGENTS.md" });
  assert.equal(withSuffix.block, "current");
  assert.ok(withSuffix.proposed.endsWith("## Later\n"));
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

test("lint skips prohibitions and historical references", () => {
  const text = [
    "Push directly to main is forbidden.",
    "We no longer run gh pr merge manually.",
    "Historically we used gh issue create for everything.",
    "git worktree add is prohibited.",
    "Using PORT=3000 isn't allowed.",
    "You must not use --dangerously-skip-permissions.",
    "No one should always pin --tier.",
  ].join("\n");
  assert.deepEqual(lint(text, facts), []);
});
