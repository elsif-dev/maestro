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

test("this repo's .maestro/config.yml loads with its four roles", () => {
  const cfg = loadConfig(copyOfRepoConfig());
  const access = Object.fromEntries(Object.entries(cfg.roles).map(([n, r]) => [n, r.access]));
  assert.deepEqual(access, { explorer: "read", analyst: "docs", pm: "docs", "ux-designer": "docs", architect: "docs", po: "docs", dev: "write", reviewer: "read", "tech-writer": "docs", "ts-writer": "write", "docs-writer": "docs" });
  assert.equal(cfg.multiplexer, "herdr");
  assert.equal(cfg.reference_tier, "sonnet");
  assert.deepEqual(cfg.tiers.map((t) => t.name), ["free-local", "free-cloud", "luna", "sonnet", "sol", "opus"]);
  assert.equal(cfg.roles["ts-writer"]!.default_tier, undefined);
  assert.equal(cfg.roles["ts-writer"]!.grants.network, true);
  assert.equal(cfg.roles.reviewer!.default_tier, "sol");
  assert.deepEqual(cfg.worktree_links, ["node_modules"]);
  assert.equal(cfg.roles["ts-writer"]!.worktree, true);
  assert.equal(cfg.roles["docs-writer"]!.worktree, true);
  assert.equal(cfg.roles.explorer!.worktree, false);
  assert.equal(cfg.roles.reviewer!.worktree, false);
});

test("CLAUDE.md imports AGENTS.md", () => {
  assert.equal(readFileSync(join(root, "CLAUDE.md"), "utf8").trim(), "@AGENTS.md");
});
