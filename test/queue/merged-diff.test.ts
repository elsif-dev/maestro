import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

test("S20: patch-id ignores line offset and detects a content change in a temp repo", async t => {
  const modulePath = "../../src/queue/merged-diff.ts";
  const mod = await import(modulePath).catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.gitPatchId, "function", "F7 gitPatchId is not implemented");
  const gitPatchId = mod.gitPatchId as (repo: string, env: Record<string, string>, parentTree: string, resultTree: string) => string;

  const dir = mkdtempSync(join(tmpdir(), "maestro-patch-id-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const env = { PATH: process.env.PATH ?? "" };
  execFileSync("git", ["init", "-q", dir]);
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "--allow-empty", "-qm", "base");
  const baseTree = git("rev-parse", "HEAD^{tree}");

  // A leading blank line shifts every later line by one without changing its content.
  writeFileSync(join(dir, "file.txt"), "one\ntwo\nthree\n");
  git("add", "file.txt");
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "-qm", "offset base");
  const offsetBase = git("rev-parse", "HEAD^{tree}");

  writeFileSync(join(dir, "file.txt"), "one\ntwo\nthree\nfour\n");
  git("add", "file.txt");
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "-qm", "append four, no offset");
  const resultNoOffset = git("rev-parse", "HEAD^{tree}");

  writeFileSync(join(dir, "file.txt"), "zero\none\ntwo\nthree\nfour\n");
  git("add", "file.txt");
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "-qm", "append four, with a leading-line offset");
  const resultWithOffset = git("rev-parse", "HEAD^{tree}");

  const idNoOffset = gitPatchId(dir, env, baseTree, resultNoOffset);
  const idWithOffset = gitPatchId(dir, env, offsetBase, resultWithOffset);
  assert.equal(idNoOffset, idWithOffset, "a pure line-offset difference between parents must not change the patch id");
  assert.equal(idNoOffset, gitPatchId(dir, env, baseTree, resultNoOffset), "patch id is deterministic for the same pair");

  writeFileSync(join(dir, "file.txt"), "one\ntwo\nthree\nFOUR-CHANGED\n");
  git("add", "file.txt");
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "-qm", "different content change");
  const differentContent = git("rev-parse", "HEAD^{tree}");
  const idDifferentContent = gitPatchId(dir, env, baseTree, differentContent);
  assert.notEqual(idDifferentContent, idNoOffset, "a one-line content change must produce a different patch id");

  assert.throws(() => gitPatchId(dir, env, baseTree, baseTree), /empty|patch/i, "an empty diff has no patch-id output");
});

test("S20: gitMergedDiff's port closes over repo and env and delegates to gitPatchId", async t => {
  const modulePath = "../../src/queue/merged-diff.ts";
  const mod = await import(modulePath).catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.gitMergedDiff, "function", "F7 gitMergedDiff is not implemented");
  const dir = mkdtempSync(join(tmpdir(), "maestro-merged-diff-port-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", dir]);
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "--allow-empty", "-qm", "base");
  const baseTree = git("rev-parse", "HEAD^{tree}");
  writeFileSync(join(dir, "file.txt"), "a\n");
  git("add", "file.txt");
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "-qm", "add a");
  const resultTree = git("rev-parse", "HEAD^{tree}");
  const gitMergedDiff = mod.gitMergedDiff as (repo: string, env: Record<string, string>) => { patchId(parentTree: string, resultTree: string): string };
  const port = gitMergedDiff(dir, { PATH: process.env.PATH ?? "" });
  const gitPatchId = mod.gitPatchId as (repo: string, env: Record<string, string>, parentTree: string, resultTree: string) => string;
  assert.equal(port.patchId(baseTree, resultTree), gitPatchId(dir, { PATH: process.env.PATH ?? "" }, baseTree, resultTree));
});
