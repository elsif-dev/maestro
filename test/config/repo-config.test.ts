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
  assert.deepEqual(Object.keys(cfg.roles).sort(), ["analyst", "architect", "dev", "explorer", "pm", "po", "qa", "reviewer", "tech-writer", "ux-designer"]);
  assert.equal(cfg.multiplexer, "herdr");
  assert.equal(cfg.reference_tier, "sonnet");
  assert.deepEqual(cfg.tiers.map((t) => t.name), ["free-local", "free-cloud", "luna", "sonnet", "sol", "opus"]);
  assert.equal(cfg.roles.dev!.default_tier, "sol");
  assert.equal(cfg.roles.dev!.floor, "luna");
  assert.equal(cfg.roles.dev!.grants.network, true);
  assert.equal(cfg.roles.qa!.grants.network, true);
  assert.equal(cfg.roles.reviewer!.default_tier, "sol");
  assert.equal(cfg.roles.reviewer!.floor, "luna");
  assert.equal(cfg.roles.explorer!.default_tier, "free-cloud");
  assert.equal(cfg.roles["tech-writer"]!.default_tier, "free-cloud");
  assert.equal(cfg.roles.pm!.default_tier, "sol");
  assert.equal(cfg.roles.analyst!.default_tier, "luna");
  assert.match(cfg.roles.dev!.prompt, /Amelia/);
  assert.match(cfg.roles.dev!.prompt, /erasable TypeScript/);
  assert.deepEqual(cfg.worktree_links, ["node_modules"]);
  for (const role of Object.values(cfg.roles)) assert.equal(role.worktree, false);
});

test("CLAUDE.md imports AGENTS.md", () => {
  assert.equal(readFileSync(join(root, "CLAUDE.md"), "utf8").trim(), "@AGENTS.md");
});
