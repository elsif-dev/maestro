import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../src/config/load.ts";
import { makeRepo } from "./helpers.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Copies this repo's .miestro files into a temp repo, so the test also passes from a linked worktree. */
function copyOfRepoConfig(): string {
  const files: Record<string, string> = { "config.yml": readFileSync(join(root, ".miestro", "config.yml"), "utf8") };
  for (const f of readdirSync(join(root, ".miestro", "roles"))) {
    files[`roles/${f}`] = readFileSync(join(root, ".miestro", "roles", f), "utf8");
  }
  return makeRepo(files);
}

test("this repo's .miestro/config.yml loads with its four roles", () => {
  const cfg = loadConfig(copyOfRepoConfig());
  const access = Object.fromEntries(Object.entries(cfg.roles).map(([n, r]) => [n, r.access]));
  assert.deepEqual(access, { explorer: "read", reviewer: "read", "ts-writer": "write", "docs-writer": "docs" });
  assert.equal(cfg.multiplexer, "none");
  assert.equal(cfg.reference_tier, "sonnet");
  assert.deepEqual(cfg.tiers.map((t) => t.name), ["free-local", "free-cloud", "luna", "sonnet", "sol", "opus"]);
  assert.equal(cfg.roles["ts-writer"]!.default_tier, undefined);
  assert.equal(cfg.roles["ts-writer"]!.grants.network, false);
  assert.equal(cfg.roles.reviewer!.default_tier, "sol");
});

test("CLAUDE.md imports AGENTS.md", () => {
  assert.equal(readFileSync(join(root, "CLAUDE.md"), "utf8").trim(), "@AGENTS.md");
});
