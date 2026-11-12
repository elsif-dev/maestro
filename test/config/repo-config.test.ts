import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../src/config/load.ts";
import { makeRepo } from "./helpers.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Copies this repo's .maestro files into a temp repo, so the test also passes from a linked worktree. */
function copyOfRepoConfig(): string {
  const files: Record<string, string> = { "config.yml": readFileSync(join(root, ".maestro", "config.yml"), "utf8") };
  for (const f of readdirSync(join(root, ".maestro", "roles"))) {
    files[`roles/${f}`] = readFileSync(join(root, ".maestro", "roles", f), "utf8");
  }
  return makeRepo(files);
}

test("this repo's .maestro/config.yml loads with the built-in agents", () => {
  const cfg = loadConfig(copyOfRepoConfig());
  assert.deepEqual(Object.keys(cfg.roles).sort(), ["analyst", "architect", "dev", "explorer", "merge-queue", "pm", "po", "qa", "reviewer", "tech-writer", "triager", "ux-designer"]);
  assert.equal(cfg.multiplexer, "herdr");
  assert.equal(cfg.reference_tier, "sonnet");
  assert.deepEqual(cfg.tiers.map((t) => t.name),
    ["free-local", "free-cloud", "luna", "sonnet", "sol", "opus", "grok-fast", "grok"]);
  assert.deepEqual(cfg.tiers.filter((t) => t.runtime === "grok").map((t) => [t.name, t.models[0], t.context]),
    [["grok-fast", "grok-4.7-build-fast", 256000], ["grok", "grok-4.7", 256000]]);
  assert.deepEqual(cfg.roles.dev!.pool, ["sonnet", "sol", "grok"]);
  assert.deepEqual(cfg.roles.dev!.models, ["free-cloud", "luna", "sonnet", "sol", "grok-fast", "grok"]);
  assert.equal(cfg.roles.dev!.floor, "luna");
  assert.deepEqual(cfg.roles.dev!.candidates?.[0], { tier: "free-cloud", model: "opencode/big-pickle" });
  assert.deepEqual(cfg.roles.reviewer!.candidates?.[0], { tier: "free-cloud", model: "opencode/big-pickle" });
  assert.equal(cfg.roles.dev!.grants.network, true);
  assert.equal(cfg.roles.qa!.grants.network, true);
  assert.deepEqual(cfg.roles.reviewer!.pool, ["sonnet", "sol", "grok"]);
  assert.deepEqual(cfg.roles.reviewer!.models, ["free-cloud", "luna", "sonnet", "sol", "grok-fast", "grok"]);
  assert.equal((cfg.billing as { grok?: { mode?: string } })?.grok?.mode, "subscription");
  assert.equal(cfg.roles.reviewer!.floor, "luna");
  assert.deepEqual(cfg.roles.explorer!.pool, ["free-cloud", "luna"]);
  assert.deepEqual(cfg.roles["tech-writer"]!.pool, ["free-cloud", "luna"]);
  assert.deepEqual(cfg.roles.pm!.pool, ["sonnet", "sol", "grok"]);
  assert.deepEqual(cfg.roles.analyst!.pool, ["free-cloud", "luna", "sonnet", "grok-fast"]);
  assert.match(cfg.roles.dev!.prompt, /Amelia/);
  assert.match(cfg.roles.dev!.prompt, /erasable TypeScript/);
  assert.deepEqual(cfg.worktree_links, ["node_modules"]);
  assert.equal(cfg.workflow.test_command, "npm run test:quiet");
  assert.match(cfg.roles.dev!.prompt, /npm run test:quiet/);
  assert.match(cfg.roles.reviewer!.prompt, /lease_acquire.*lease_poll.*lease_release/);
  for (const role of Object.values(cfg.roles)) assert.equal(role.worktree, false);
});

test("CLAUDE.md imports AGENTS.md", () => {
  assert.equal(readFileSync(join(root, "CLAUDE.md"), "utf8").trim(), "@AGENTS.md");
});
