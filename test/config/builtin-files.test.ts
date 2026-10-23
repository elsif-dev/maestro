import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("agents/ ships twelve agents per the roster", () => {
  const roster = {
    explorer: ["read", "light"],
    analyst: ["docs", "standard"],
    pm: ["docs", "heavy"],
    "ux-designer": ["docs", "standard"],
    architect: ["docs", "heavy"],
    po: ["docs", "standard"],
    qa: ["docs", "standard"],
    triager: ["read", "light"],
    dev: ["write", "heavy"],
    reviewer: ["read", "heavy"],
    "tech-writer": ["docs", "light"],
    "merge-queue": ["write", "heavy"],
  } as const;
  const agents = YAML.parse(readFileSync(join(root, "agents", "agents.yml"), "utf8")) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(agents).sort(), Object.keys(roster).sort());

  for (const [name, [access, weight]] of Object.entries(roster)) {
    const agent = agents[name]!;
    assert.equal(agent.access, access, name);
    assert.equal(agent.weight, weight, name);
    assert.equal(agent.worktree, false, name);
    assert.equal(typeof agent.description, "string", name);
    assert.ok((agent.description as string).trim(), name);
    assert.equal(agent.floor, undefined, name);
    // merge-queue is the one role pinned to its own tier ladder, not the weight pool.
    assert.equal(agent.default_tier, name === "merge-queue" ? "sonnet" : undefined, name);
    assert.equal(agent.prompt_file, `${name}.md`, name);
    assert.ok(readFileSync(join(root, "agents", `${name}.md`), "utf8").trim(), name);
  }

  const triager = readFileSync(join(root, "agents", "triager.md"), "utf8");
  assert.match(triager, /priority:0/);
  assert.match(triager, /security/);

  const notice = readFileSync(join(root, "agents", "NOTICE"), "utf8");
  assert.match(notice, /MIT/);
  assert.match(notice, /BMad Code, LLC/);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] };
  assert.ok(pkg.files.includes("agents"));
});
