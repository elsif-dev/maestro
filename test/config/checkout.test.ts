import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findMainCheckout } from "../../src/config/checkout.ts";
import { loadConfig } from "../../src/config/load.ts";
import { BASE, repoWith } from "./helpers.ts";
import { tempDir } from "../helpers/tmp.ts";

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" });

test("Review Focus 2: worktree resolves to the main checkout and its config", () => {
  const main = realpathSync(repoWith(BASE));
  git(main, "commit", "--allow-empty", "-q", "-m", "init");
  const wt = join(tempDir("maestro-wt-"), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  assert.equal(findMainCheckout(main), main);
  assert.equal(findMainCheckout(wt), main);
  const cfg = loadConfig(wt);
  assert.equal(cfg.mainCheckout, main);
  assert.equal(cfg.dir, join(main, ".maestro"));
});

test("#102: a worktree's committed config.yml is used, config.local.yml still comes from the main checkout", () => {
  const main = realpathSync(repoWith(BASE));
  writeFileSync(join(main, ".maestro", "config.local.yml"), "version: 1\nmultiplexer: herdr\n");
  git(main, "add", ".maestro/config.yml");
  git(main, "commit", "-q", "-m", "init");
  const wt = join(tempDir("maestro-wt-"), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  writeFileSync(join(wt, ".maestro", "config.yml"), BASE.replace("default_tier: sonnet", "default_tier: opus"));
  mkdirSync(join(wt, "sub"));

  for (const cwd of [wt, join(wt, "sub")]) {
    const cfg = loadConfig(cwd);
    assert.equal(cfg.roles.explorer?.default_tier, "opus");
    assert.equal(cfg.multiplexer, "herdr");
    assert.equal(cfg.mainCheckout, main);
    assert.equal(cfg.dir, join(main, ".maestro"));
  }
  assert.equal(loadConfig(main).roles.explorer?.default_tier, "sonnet");
});

test("#102: a worktree without its own config.yml falls back to the main checkout's", () => {
  const main = realpathSync(repoWith(BASE));
  git(main, "commit", "--allow-empty", "-q", "-m", "init");
  const wt = join(tempDir("maestro-wt-"), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  assert.equal(loadConfig(wt).roles.explorer?.default_tier, "sonnet");
});

test("#102: prompt files resolve from the worktree's .maestro/", () => {
  const role = "  writer:\n    description: Writes.\n    access: read\n    default_tier: sonnet\n    prompt_file: prompts/w.md\n";
  const main = realpathSync(repoWith(BASE + role, undefined, { "prompts/w.md": "main prompt" }));
  git(main, "add", ".maestro");
  git(main, "commit", "-q", "-m", "init");
  const wt = join(tempDir("maestro-wt-"), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  writeFileSync(join(wt, ".maestro", "prompts", "w.md"), "branch prompt");
  assert.equal(loadConfig(wt).roles.writer?.prompt, "branch prompt");
  assert.equal(loadConfig(main).roles.writer?.prompt, "main prompt");
});

test("#102: prompt files named by config.local.yml resolve from the main checkout's .maestro/", () => {
  const main = realpathSync(repoWith(BASE));
  git(main, "add", ".maestro/config.yml");
  git(main, "commit", "-q", "-m", "init");
  mkdirSync(join(main, ".maestro", "local"));
  writeFileSync(join(main, ".maestro", "local", "x.md"), "local prompt");
  writeFileSync(join(main, ".maestro", "local", "a.md"), "local append");
  writeFileSync(join(main, ".maestro", "config.local.yml"), "version: 1\nroles:\n  explorer:\n    prompt_file: local/x.md\n    prompt_append_file: local/a.md\n");
  const wt = join(tempDir("maestro-wt-"), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  assert.equal(loadConfig(wt).roles.explorer?.prompt, "local prompt\n\nlocal append");
});
