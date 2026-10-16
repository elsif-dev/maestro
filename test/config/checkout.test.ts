import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findMainCheckout } from "../../src/config/checkout.ts";
import { loadConfig } from "../../src/config/load.ts";
import { BASE, repoWith } from "./helpers.ts";

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" });

test("Review Focus 2: worktree resolves to the main checkout and its config", () => {
  const main = realpathSync(repoWith(BASE));
  git(main, "commit", "--allow-empty", "-q", "-m", "init");
  const wt = join(mkdtempSync(join(tmpdir(), "miestro-wt-")), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  assert.equal(findMainCheckout(main), main);
  assert.equal(findMainCheckout(wt), main);
  const cfg = loadConfig(wt);
  assert.equal(cfg.mainCheckout, main);
  assert.equal(cfg.dir, join(main, ".miestro"));
});
