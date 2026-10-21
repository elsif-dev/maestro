import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { init } from "../../src/ux/init.ts";
import { UxError, uxPaths, validSlug } from "../../src/ux/paths.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "maestro-ux-"));
  roots.push(root);
  return root;
}

test("validSlug accepts kebab-case up to five words", () => {
  assert.equal(validSlug("a"), "a");
  assert.equal(validSlug("big-new-thing-x-y"), "big-new-thing-x-y");
});

test("validSlug rejects bad slugs", () => {
  for (const bad of ["A", "a_b", "a-b-c-d-e-f", "../x", ""]) {
    assert.throws(() => validSlug(bad), UxError);
  }
});

test("init creates the review folder structure and ux.md", () => {
  const root = tempRoot();
  const result = init(root, "my-slug", { sourceSha: "abc123" });
  assert.equal(result.created, true);
  const paths = uxPaths(root, "my-slug");
  const md = readFileSync(paths.ux, "utf8");
  const lines = md.split("\n");
  assert.equal(lines[0], "# my-slug");
  assert.equal(lines[1], "**Status:** Draft");
  assert.equal(lines[2], "**Review:** my-slug");
  assert.equal(lines[3], "**Source:** abc123; reference screenshots: no");
  assert.ok(md.includes("## Flows"));
  assert.ok(md.includes("## Screens and states"));
  assert.ok(md.includes("## Accessibility"));
  assert.ok(md.includes("## Changes from current app"));
  assert.ok(md.includes("none"));
  assert.ok(md.includes("## Revisions"));
});

test("init second call is idempotent and leaves edits unchanged", () => {
  const root = tempRoot();
  init(root, "my-slug", { sourceSha: "abc123" });
  const paths = uxPaths(root, "my-slug");
  writeFileSync(paths.ux, "# edited\nsomeone changed this\n");
  const result = init(root, "my-slug", { sourceSha: "def456" });
  assert.equal(result.created, false);
  assert.equal(readFileSync(paths.ux, "utf8"), "# edited\nsomeone changed this\n");
});

test("init refuses when .maestro/docs/ux is symlinked and creates nothing outside", () => {
  const root = tempRoot();
  const outside = tempRoot();
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  mkdirSync(join(root, ".maestro", "docs"), { recursive: true });
  symlinkSync(outside, join(root, ".maestro", "docs", "ux"));
  assert.throws(() => init(root, "my-slug", { sourceSha: "abc" }), UxError);
  assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"]);
});
