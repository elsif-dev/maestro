import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approve } from "../../src/feature/approve.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";

const env = { ...process.env } as Record<string, string>;
const rel = ".maestro/docs/prd/2026-10-20-demo.md";
const original = "# Demo\n**Status:** Draft\n\n## Problem\nA problem.\n\n## Who it serves\nUsers.\n\n## Outcomes\nA result.\n\n## Out of scope\nNothing.\n\n## Risks and open questions\nNone.\n\n## Sub-features\n\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | Demo | E1 | users | — | — |\n\n### F1. Demo\n- Given a thing When approved Then ready\n";
const ref: FeatureRef = { kind: "prd", prd: "demo", prdPath: rel, id: null, title: "Demo", slug: "demo", key: "demo", folder: null, branch: "prd/demo", issue: null };

function repo(text = original) {
  const root = mkdtempSync(join(tmpdir(), "maestro-approve-"));
  execFileSync("git", ["init", "-q", root]);
  const path = join(root, rel);
  mkdirSync(join(root, ".maestro/docs/prd"), { recursive: true });
  writeFileSync(path, text);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return { root, path };
}
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();

test("approval commits only the doc and preserves unrelated staged and unstaged work", async () => {
  const { root, path } = repo();
  writeFileSync(join(root, "staged.txt"), "staged\n");
  git(root, "add", "staged.txt");
  writeFileSync(join(root, "modified.txt"), "modified\n");
  await approve({ root, path: rel, ref, roles: ["dev"], env });
  assert.deepEqual(git(root, "show", "--pretty=format:", "--name-only").split("\n").filter(Boolean), [rel]);
  assert.equal(git(root, "diff", "--cached", "--name-only"), "staged.txt");
  assert.equal(git(root, "status", "--porcelain", "modified.txt"), "?? modified.txt");
  assert.match(readFileSync(path, "utf8"), /\*\*Status:\*\* Approved/);
});

test("findings refuse approval without changing the doc", async () => {
  const bad = "# Broken\n**Status:** Draft\n";
  const { root, path } = repo(bad);
  await assert.rejects(approve({ root, path: rel, ref, roles: ["dev"], env }), /findings/);
  assert.equal(readFileSync(path, "utf8"), bad);
});

test("mirror failures are returned without undoing the commit", async () => {
  const { root } = repo();
  const result = await approve({ root, path: rel, ref, roles: ["dev"], env, mirror: async () => { throw new Error("offline"); } });
  assert.deepEqual(result.mirror, { error: "offline" });
  assert.equal(git(root, "log", "-1", "--pretty=%s"), "prd: approve demo");
});

test("approval without a mirror reports skipped", async () => {
  const { root } = repo();
  assert.equal((await approve({ root, path: rel, ref, roles: ["dev"], env })).mirror, "skipped");
});

test("re-approving an unchanged approved doc is a no-op", async () => {
  const { root } = repo();
  const first = await approve({ root, path: rel, ref, roles: ["dev"], env });
  const second = await approve({ root, path: rel, ref, roles: ["dev"], env });
  assert.equal(second.commit, first.commit);
  assert.equal(second.mirror, "skipped");
  assert.equal(git(root, "rev-list", "--count", "HEAD"), "2");
});
