import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { settle } from "../../src/ux/settle.ts";
import { uxPaths } from "../../src/ux/paths.ts";
import { UxError } from "../../src/ux/paths.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";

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
  const root = tempDir("maestro-ux-");
  roots.push(root);
  initRepo(root);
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

test("settle writes deterministic exact-byte hashes for the full nested renderable tree and commits the manifest", async () => {
  const { root, paths, env } = setup(COMPLETE);
  mkdirSync(join(paths.mockups, "nested"), { recursive: true });
  writeFileSync(join(paths.mockups, "nested", "unindexed.txt"), Buffer.from([0, 1, 255]));
  const helper = await import("../../src/ux/renderables.ts");
  const expected = helper.hashRenderables(paths.mockups);
  settle(root, "s", { env });
  const manifestPath = join(paths.dir, "settled.json");
  const firstManifestBytes = readFileSync(manifestPath);
  assert.deepEqual(JSON.parse(firstManifestBytes.toString()), expected);
  assert.ok(firstManifestBytes.toString().endsWith("\n"));
  assert.ok(!firstManifestBytes.toString().endsWith("\n\n"));
  assert.deepEqual(expected.files.map((file) => file.path), ["a.html", "nested/unindexed.txt"]);
  const committed = execFileSync("git", ["-C", root, "show", "--pretty=", "--name-only", "HEAD"], { env, encoding: "utf8" });
  assert.match(committed, /settled\.json/);
  assert.match(committed, /ux\.md/);
  assert.match(committed, /mockups\/nested\/unindexed\.txt/);
  settle(root, "s", { env });
  assert.deepEqual(readFileSync(manifestPath), firstManifestBytes);
});

test("re-settlement replaces the manifest with the current renderable bytes", async () => {
  const { root, paths, env } = setup(COMPLETE);
  settle(root, "s", { env });
  const previous = readFileSync(join(paths.dir, "settled.json"), "utf8");
  writeFileSync(join(paths.mockups, "a.html"), "changed bytes");
  settle(root, "s", { env });
  assert.notEqual(readFileSync(join(paths.dir, "settled.json"), "utf8"), previous);
  const helper = await import("../../src/ux/renderables.ts");
  assert.deepEqual(JSON.parse(readFileSync(join(paths.dir, "settled.json"), "utf8")), helper.hashRenderables(paths.mockups));
});

test("re-settlement commits removed mockups and drops them from the manifest", () => {
  const { root, paths, env } = setup(COMPLETE);
  const removedPath = join(paths.mockups, "nested", "removed.html");
  mkdirSync(join(paths.mockups, "nested"), { recursive: true });
  writeFileSync(removedPath, "<html>temporary</html>");
  settle(root, "s", { env });

  rmSync(removedPath);
  const result = settle(root, "s", { env });

  const committed = execFileSync("git", ["-C", root, "show", "--pretty=", "--name-status", result.commit], { env, encoding: "utf8" });
  assert.match(committed, /D\t\.maestro\/docs\/ux\/s\/mockups\/nested\/removed\.html/);
  assert.deepEqual(JSON.parse(readFileSync(paths.settled, "utf8")).files.map((file: { path: string }) => file.path), ["a.html"]);
});

test("post-commit mockup drift preserves the approved commit and reports re-review", () => {
  const { root, paths, env } = setup(COMPLETE);
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const shim = join(root, "git-bin"); mkdirSync(shim);
  writeFileSync(join(shim, "git"), `#!/bin/sh\nif [ "$1" = -C ] && [ "$3" = rev-parse ] && [ "$4" = HEAD ]; then\n  "${git}" "$@"\n  printf '<html>changed after commit</html>' > "${paths.mockups}/a.html"\n  exit $?\nfi\nexec "${git}" "$@"\n`, { mode: 0o755 });

  assert.throws(() => settle(root, "s", { env: { ...env, PATH: `${shim}:${env.PATH}` } }), (error: unknown) => {
    assert.ok(error instanceof UxError);
    assert.match(error.message, /commit [0-9a-f]+ was created/);
    assert.match(error.message, /mockups changed during settlement/);
    assert.match(error.message, /ux check will report the review changed and it must be re-reviewed/);
    return true;
  });
  const status = readFileSync(paths.ux, "utf8");
  assert.match(status, /\*\*Status:\*\* Approved/);
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  const committedStatus = execFileSync("git", ["-C", root, "show", `${head}:.maestro/docs/ux/s/ux.md`], { env, encoding: "utf8" });
  assert.match(committedStatus, /\*\*Status:\*\* Approved/);
  assert.notEqual(readFileSync(paths.settled, "utf8"), "");
});

test("settlement refuses missing and empty renderable trees before mutation", () => {
  for (const tree of ["missing", "empty"]) {
    const { root, paths, env } = setup(COMPLETE);
    if (tree === "missing") rmSync(paths.mockups, { recursive: true, force: true });
    else rmSync(join(paths.mockups, "a.html"));
    const before = readFileSync(paths.ux, "utf8");
    assert.throws(() => settle(root, "s", { env }));
    assert.equal(readFileSync(paths.ux, "utf8"), before);
    assert.equal(readdirSync(paths.dir).includes("settled.json"), false);
  }
});

test("settlement restores status and prior manifest bytes when git commit fails", () => {
  const { root, paths, env } = setup(COMPLETE);
  const manifestPath = join(paths.dir, "settled.json");
  writeFileSync(manifestPath, "prior manifest bytes\n");
  const uxBefore = readFileSync(paths.ux, "utf8");
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const shim = join(root, "git-bin"); mkdirSync(shim);
  writeFileSync(join(shim, "git"), `#!/bin/sh\nif [ "$1" = -C ] && [ "$3" = commit ]; then echo injected-commit-failure >&2; exit 73; fi\nexec "${git}" "$@"\n`, { mode: 0o755 });
  assert.throws(() => settle(root, "s", { env: { ...env, PATH: `${shim}:${env.PATH}` } }), /injected-commit-failure/);
  assert.equal(readFileSync(paths.ux, "utf8"), uxBefore);
  assert.equal(readFileSync(manifestPath, "utf8"), "prior manifest bytes\n");
  const staged = execFileSync("git", ["-C", root, "diff", "--cached", "--name-only"], { env, encoding: "utf8" }).trim();
  assert.equal(staged, "");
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
  const outside = tempDir("maestro-ux-outside-");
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
  const outside = tempDir("maestro-ux-outside-");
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
