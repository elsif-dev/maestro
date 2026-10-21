import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { settle } from "../../src/ux/settle.ts";
import { uxPaths } from "../../src/ux/paths.ts";
import { UxError } from "../../src/ux/paths.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const COMPLETE = `# s
**Status:** Draft
**Review:** s
**Source:** abc; reference screenshots: no

## Flows

some flow

## Screens and states

- Home — mockups/a.html

## Accessibility

notes

## Changes from current app

- added a button

## Revisions

v0: current app
`;

function gitEnv(root: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: root, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
}

function setup(uxMd: string) {
  const root = mkdtempSync(join(tmpdir(), "maestro-ux-"));
  roots.push(root);
  execFileSync("git", ["init", "-q", root]);
  const paths = uxPaths(root, "s");
  mkdirSync(join(paths.mockups, "assets"), { recursive: true });
  writeFileSync(join(paths.mockups, "a.html"), "<html></html>");
  writeFileSync(paths.ux, uxMd);
  const env = gitEnv(root);
  execFileSync("git", ["-C", root, "add", "-A"], { env });
  execFileSync("git", ["-C", root, "commit", "-qm", "init"], { env });
  return { root, paths, env };
}

test("settle commits ux.md and mockups, sets Approved", () => {
  const { root, paths, env } = setup(COMPLETE);
  const result = settle(root, "s", { env });
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  assert.equal(result.commit, head);
  const subject = execFileSync("git", ["-C", root, "log", "-1", "--format=%s"], { env, encoding: "utf8" }).trim();
  assert.equal(subject, "ux: approve s");
  assert.ok(readFileSync(paths.ux, "utf8").includes("**Status:** Approved"));
});

test("settle leaves unrelated changes unstaged and uncommitted", () => {
  const { root, env } = setup(COMPLETE);
  writeFileSync(join(root, "unrelated.txt"), "scratch");
  settle(root, "s", { env });
  const status = execFileSync("git", ["-C", root, "status", "--porcelain"], { env, encoding: "utf8" }).trim();
  assert.ok(status.includes("?? unrelated.txt"));
});

test("a failing check throws and leaves Status Draft", () => {
  const withoutAccessibility = COMPLETE.replace("## Accessibility\n\nnotes\n\n", "");
  const { root, paths, env } = setup(withoutAccessibility);
  assert.throws(() => settle(root, "s", { env }), UxError);
  assert.ok(readFileSync(paths.ux, "utf8").includes("**Status:** Draft"));
});

test("settle refuses when ux.md is a symlink, before rewriting or committing anything", () => {
  const { root, paths, env } = setup(COMPLETE);
  const outside = mkdtempSync(join(tmpdir(), "maestro-ux-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "other.md"), "not the real ux.md");
  const headBefore = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  rmSync(paths.ux);
  symlinkSync(join(outside, "other.md"), paths.ux);

  assert.throws(() => settle(root, "s", { env }), UxError);

  const headAfter = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  assert.equal(headAfter, headBefore);
  assert.equal(readFileSync(join(outside, "other.md"), "utf8"), "not the real ux.md");
  assert.deepEqual(readdirSync(outside).sort(), ["other.md"]);
});

test("settle refuses when mockups/ is a symlink, before rewriting or committing anything", () => {
  const { root, paths, env } = setup(COMPLETE);
  const outside = mkdtempSync(join(tmpdir(), "maestro-ux-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "a.html"), "<html>evil</html>");
  const headBefore = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  rmSync(paths.mockups, { recursive: true, force: true });
  symlinkSync(outside, paths.mockups);

  assert.throws(() => settle(root, "s", { env }), UxError);

  const headAfter = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  assert.equal(headAfter, headBefore);
  assert.equal(readFileSync(paths.ux, "utf8"), COMPLETE);
  assert.deepEqual(readdirSync(outside).sort(), ["a.html"]);
});
