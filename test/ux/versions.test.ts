import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { init } from "../../src/ux/init.ts";
import { uxPaths } from "../../src/ux/paths.ts";
import { readRounds, revert, snapshot } from "../../src/ux/versions.ts";
import { UxError } from "../../src/ux/paths.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function setup() {
  const root = tempDir("maestro-ux-");
  init(root, "s", { sourceSha: "abc" });
  const paths = uxPaths(root, "s");
  writeFileSync(join(paths.mockups, "a.html"), "<html>a</html>");
  mkdirSync(join(paths.mockups, "assets"), { recursive: true });
  writeFileSync(join(paths.mockups, "assets", "tokens.css"), "body{}");
  return { root, paths };
}

let t0 = 1000;
const now = () => t0;

test("first snapshot is round 0 and copies mockups", () => {
  const { root, paths } = setup();
  const r = snapshot(root, "s", { summary: "current app", now });
  assert.equal(r.round, 0);
  assert.equal(readFileSync(join(paths.versions, "v0", "a.html"), "utf8"), readFileSync(join(paths.mockups, "a.html"), "utf8"));
  assert.equal(readFileSync(join(paths.versions, "v0", "assets", "tokens.css"), "utf8"), "body{}");
});

test("second snapshot is round 1 with at from now()", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", now });
  t0 = 2000;
  const r = snapshot(root, "s", { summary: "v1", now });
  assert.equal(r.round, 1);
  assert.equal(r.at, new Date(now()).toISOString());
  void paths;
});

test("editing mockups after a snapshot leaves the version unchanged", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", now });
  writeFileSync(join(paths.mockups, "a.html"), "<html>changed</html>");
  assert.equal(readFileSync(join(paths.versions, "v0", "a.html"), "utf8"), "<html>a</html>");
});

test("a symlink in mockups throws and leaves no version dir", () => {
  const { root, paths } = setup();
  symlinkSync(root, join(paths.mockups, "escape"));
  assert.throws(() => snapshot(root, "s", { summary: "bad", now }), UxError);
  assert.equal(existsSync(join(paths.versions, "v0")), false);
});

test("snapshot refuses a symlinked versions/ dir and touches nothing outside", () => {
  const { root, paths } = setup();
  const outside = tempDir("maestro-ux-outside-");
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  rmSync(paths.versions, { recursive: true, force: true });
  symlinkSync(outside, paths.versions);
  assert.throws(() => snapshot(root, "s", { summary: "bad", now }), UxError);
  assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"]);
});

test("snapshot refuses a symlinked mockups/ root and touches nothing outside", () => {
  const { root, paths } = setup();
  const outside = tempDir("maestro-ux-outside-");
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  rmSync(paths.mockups, { recursive: true, force: true });
  symlinkSync(outside, paths.mockups);
  assert.throws(() => snapshot(root, "s", { summary: "bad", now }), UxError);
  assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"]);
});

test("snapshot refuses when .maestro/docs/ux is symlinked to outside and touches nothing outside", () => {
  const { root, paths } = setup();
  const outside = tempDir("maestro-ux-outside-");
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  const uxParent = join(root, ".maestro", "docs", "ux");
  rmSync(uxParent, { recursive: true, force: true });
  symlinkSync(outside, uxParent);
  assert.throws(() => snapshot(root, "s", { summary: "bad", now }), UxError);
  assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"]);
  void paths;
});

test("snapshot refuses when .maestro itself is symlinked to outside and touches nothing outside", () => {
  const { root, paths } = setup();
  const outside = tempDir("maestro-ux-outside-");
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  const maestroDir = join(root, ".maestro");
  rmSync(maestroDir, { recursive: true, force: true });
  symlinkSync(outside, maestroDir);
  assert.throws(() => snapshot(root, "s", { summary: "bad", now }), UxError);
  assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"]);
  void paths;
});

test("revert replaces mockups with the target version and records a round", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", now }); // round 0
  writeFileSync(join(paths.mockups, "b.html"), "<html>b</html>");
  snapshot(root, "s", { summary: "v1", now }); // round 1, has a.html + b.html
  const r = revert(root, "s", 0, { now });
  assert.equal(readFileSync(join(paths.mockups, "a.html"), "utf8"), "<html>a</html>");
  assert.equal(existsSync(join(paths.mockups, "b.html")), false);
  const rounds = readRounds(root, "s");
  assert.equal(rounds.length, 4);
  assert.equal(rounds[0]?.kind, "snapshot");
  assert.equal(rounds[1]?.kind, "snapshot");
  assert.equal(rounds[2]?.kind, "snapshot");
  assert.equal(rounds[2]?.summary, "before revert to v0");
  assert.equal(rounds[3]?.kind, "revert");
  assert.equal(rounds[3]?.from, 0);
  assert.equal(r.round, 3);
  assert.equal(r.kind, "revert");
});

test("revert to an unknown version throws and writes nothing", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", now });
  assert.throws(() => revert(root, "s", 9, { now }), UxError);
  const rounds = readRounds(root, "s");
  assert.equal(rounds.length, 1);
  void paths;
});

test("revert refuses when the target version is a symlink and touches nothing outside", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", now });
  const outside = tempDir("maestro-ux-outside-");
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  rmSync(join(paths.versions, "v0"), { recursive: true, force: true });
  symlinkSync(outside, join(paths.versions, "v0"));
  const before = readFileSync(join(paths.mockups, "a.html"), "utf8");
  assert.throws(() => revert(root, "s", 0, { now }), UxError);
  assert.equal(readFileSync(join(paths.mockups, "a.html"), "utf8"), before);
  assert.deepEqual(readdirSync(outside).sort(), ["sentinel.txt"]);
});

test("feedback_through carries forward and readRounds skips garbage", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", feedbackThrough: "2026-01-01T00:00:00.000Z", now });
  snapshot(root, "s", { summary: "v1", now });
  writeFileSync(paths.rounds, readFileSync(paths.rounds, "utf8") + "not json\n", "utf8");
  const rounds = readRounds(root, "s");
  assert.equal(rounds.length, 2);
  assert.equal(rounds[1]?.feedback_through, "2026-01-01T00:00:00.000Z");
});

test("feedback_through cursor is monotonic: a chat-only round (null) keeps the previous cursor", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", feedbackThrough: "2026-01-01T00:00:05.000Z", now });
  const r = snapshot(root, "s", { summary: "v1", feedbackThrough: null, now });
  assert.equal(r.feedback_through, "2026-01-01T00:00:05.000Z");
  void paths;
});

test("feedback_through cursor is monotonic: an older given value keeps the previous cursor", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", feedbackThrough: "2026-01-01T00:00:05.000Z", now });
  const r = snapshot(root, "s", { summary: "v1", feedbackThrough: "2026-01-01T00:00:01.000Z", now });
  assert.equal(r.feedback_through, "2026-01-01T00:00:05.000Z");
  void paths;
});

test("feedback_through cursor is monotonic: a newer given value advances the cursor", () => {
  const { root, paths } = setup();
  snapshot(root, "s", { summary: "v0", feedbackThrough: "2026-01-01T00:00:05.000Z", now });
  const r = snapshot(root, "s", { summary: "v1", feedbackThrough: "2026-01-01T00:00:09.000Z", now });
  assert.equal(r.feedback_through, "2026-01-01T00:00:09.000Z");
  void paths;
});

test("readRounds skips a null line and a line with the wrong shape", () => {
  const { root, paths } = setup();
  const badLines = ["null", JSON.stringify({ round: "x", at: "t", kind: "snapshot", summary: "s", feedback_through: null })].join("\n");
  writeFileSync(paths.rounds, `${badLines}\n`, "utf8");
  assert.deepEqual(readRounds(root, "s"), []);
  const r = snapshot(root, "s", { summary: "v0", now });
  assert.equal(r.round, 0);
});
