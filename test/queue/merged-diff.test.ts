import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir } from "../helpers/tmp.ts";

test("S20: patch-id ignores line offset and detects a content change in a temp repo", async () => {
  const modulePath = "../../src/queue/merged-diff.ts";
  const mod = await import(modulePath).catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.gitPatchId, "function", "F7 gitPatchId is not implemented");
  const gitPatchId = mod.gitPatchId as (repo: string, env: Record<string, string>, parentTree: string, resultTree: string) => string;

  const dir = tempDir("maestro-patch-id-");
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const env = { PATH: process.env.PATH ?? "" };
  execFileSync("git", ["init", "-q", dir]);
  git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "--allow-empty", "-qm", "base");

  const commit = (content: string, message: string) => {
    writeFileSync(join(dir, "file.txt"), content);
    git("add", "file.txt");
    git("-c", "user.name=test", "-c", "user.email=test@test", "commit", "-qm", message);
    return git("rev-parse", "HEAD^{tree}");
  };

  // 20 numbered lines, long enough that the default 3-line diff context around a change in the
  // middle never reaches the extra lines prepended ahead of it below.
  const base = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
  const withInsertion = (text: string, extra: string[], index: number) => {
    const lines = text.split("\n").filter(line => line.length > 0);
    lines.splice(15 + index, 0, ...extra);
    return lines.join("\n") + "\n";
  };

  // Pair A: the insertion lands directly after line15 of the 20-line base.
  const parentA = commit(base, "parent A");
  const resultA = commit(withInsertion(base, ["inserted"], 0), "result A: insert after line15");

  // Pair B: two unrelated lines are prepended ahead of the same base content, shifting every
  // later line number by 2 — but the insertion itself is still "after the original line15" and
  // its surrounding context lines are byte-for-byte identical to pair A's. Only the diff hunk
  // header's line numbers (which patch-id must ignore) differ between the two pairs.
  const shiftedBase = "extra1\nextra2\n" + base;
  const parentB = commit(shiftedBase, "parent B: two unrelated lines prepended");
  const resultB = commit(withInsertion(shiftedBase, ["inserted"], 2), "result B: same insertion, shifted by the prepended lines");

  const idA = gitPatchId(dir, env, parentA, resultA);
  const idB = gitPatchId(dir, env, parentB, resultB);
  assert.equal(idA, idB, "a pure line-offset difference between parents must not change the patch id");
  assert.equal(idA, gitPatchId(dir, env, parentA, resultA), "patch id is deterministic for the same pair");

  const differentContent = commit(withInsertion(base, ["inserted-but-different"], 0), "different content change");
  const idDifferentContent = gitPatchId(dir, env, parentA, differentContent);
  assert.notEqual(idDifferentContent, idA, "a one-line content change must produce a different patch id");

  assert.throws(() => gitPatchId(dir, env, parentA, parentA), /empty|patch/i, "an empty diff has no patch-id output");
});

test("S20: gitPatchId streams a diff over 1 MiB without ENOBUFS", async () => {
  const modulePath = "../../src/queue/merged-diff.ts";
  const mod = await import(modulePath) as { gitPatchId: (repo: string, env: Record<string, string>, parentTree: string, resultTree: string) => string };
  const env = { PATH: process.env.PATH ?? "" };
  const dir = tempDir("maestro-patch-id-large-");
  const git = (...args: string[]) => execFileSync(
    "git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@test", ...args],
    { encoding: "utf8" },
  ).trim();
  execFileSync("git", ["init", "-q", dir]);

  const lines = Array.from({ length: 300_000 }, (_, i) => `line-${i.toString().padStart(8, "0")}`);
  const big = `${lines.join("\n")}\n`;
  assert.ok(big.length > 3 * 1024 * 1024, "the fixture diff is comfortably over 1 MiB");

  writeFileSync(join(dir, "big.txt"), "");
  git("add", "big.txt");
  git("commit", "-qm", "base");
  const parentTree = git("rev-parse", "HEAD^{tree}");

  writeFileSync(join(dir, "big.txt"), big);
  git("add", "big.txt");
  git("commit", "-qm", "big change");
  const resultTree = git("rev-parse", "HEAD^{tree}");

  const patch = execFileSync("git", ["-C", dir, "diff-tree", "-p", parentTree, resultTree], {
    env, maxBuffer: 512 * 1024 * 1024,
  });
  const expected = execFileSync("git", ["-C", dir, "patch-id", "--stable"], {
    env, input: patch, maxBuffer: 512 * 1024 * 1024, encoding: "utf8",
  }).trim().split(/\s+/)[0];

  const id = mod.gitPatchId(dir, env, parentTree, resultTree);
  assert.match(id, /^[0-9a-f]{40}$/);
  assert.equal(id, expected);
});

test("S20: gitMergedDiff's port closes over repo and env and delegates to gitPatchId", async () => {
  const modulePath = "../../src/queue/merged-diff.ts";
  const mod = await import(modulePath).catch(() => ({})) as Record<string, unknown>;
  assert.equal(typeof mod.gitMergedDiff, "function", "F7 gitMergedDiff is not implemented");
  const dir = tempDir("maestro-merged-diff-port-");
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
