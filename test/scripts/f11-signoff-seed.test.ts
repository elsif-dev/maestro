import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { settle } from "../../src/ux/settle.ts";
import { createDocsServer } from "../../src/serve/server.ts";
import { initRepo } from "../helpers/git.ts";
import { tempDir } from "../helpers/tmp.ts";

const FOLDER = ".maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page";
const SLUG = "f11-rendered-review";
const STATE_FILE = "f11-signoff-seed-worktree";
const MARKER = ".f11-signoff-seed-worktree";
const FIXTURE_FILES = [
  "ux.md",
  "mockups/checkout.html",
  "mockups/output.txt",
  "mockups/errors/failure.ansi",
  "mockups/nested/confirmation.htm",
  "mockups/style.css",
];
const COMMITTED_FILES = [
  `.maestro/docs/ux/${SLUG}/ux.md`,
  `.maestro/docs/ux/${SLUG}/settled.json`,
  `.maestro/docs/ux/${SLUG}/mockups/checkout.html`,
  `.maestro/docs/ux/${SLUG}/mockups/output.txt`,
  `.maestro/docs/ux/${SLUG}/mockups/errors/failure.ansi`,
  `.maestro/docs/ux/${SLUG}/mockups/nested/confirmation.htm`,
];

function gitEnv(home: string, tmp: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: tmp,
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  };
}

function fixture() {
  const root = tempDir("maestro-f11-seed-root-");
  const tmp = tempDir("maestro-f11-seed-tmp-");
  initRepo(root);
  const script = join(root, FOLDER, "signoff-seed.sh");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, readFileSync(join(process.cwd(), FOLDER, "signoff-seed.sh")));
  writeFileSync(join(root, "README.md"), "original checkout\n");
  const env = gitEnv(root, tmp);
  execFileSync("git", ["-C", root, "add", "-A"], { env });
  execFileSync("git", ["-C", root, "commit", "-qm", "init"], { env });
  const gitCommon = execFileSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"], { env, encoding: "utf8" }).trim();
  const stateFile = join(gitCommon, STATE_FILE);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).trim();
  const run = (...args: string[]) => execFileSync("bash", [script, ...args], { env, encoding: "utf8" });
  const reset = (...args: string[]) => spawnSync("bash", [script, ...args], { env, encoding: "utf8" });
  return { root, tmp, script, env, stateFile, git, run, reset };
}

function readThrowaway(f: ReturnType<typeof fixture>): string {
  const path = readFileSync(f.stateFile, "utf8").trim();
  assert.ok(path, "seed must record the throwaway worktree path");
  return path;
}

test("default F11 seed serves the current checkout without a worktree or git changes", async () => {
  const f = fixture();
  const output = f.run();
  const review = join(f.root, ".maestro/docs/ux", SLUG);
  assert.match(output, new RegExp(`/ux/${SLUG}/`));
  assert.match(output, /--settle-copy/);
  assert.equal(existsSync(f.stateFile), false);
  assert.equal(f.git(f.root, "worktree", "list", "--porcelain").match(/worktree /g)?.length, 1);
  assert.equal(readFileSync(join(review, ".gitignore"), "utf8"), "*\n");
  for (const file of FIXTURE_FILES) assert.ok(existsSync(join(review, file)), file);
  assert.deepEqual(readFileSync(join(review, "mockups/errors/failure.ansi")).subarray(0, 2), Buffer.from([0x1b, 0x5b]));
  assert.equal(f.git(f.root, "status", "--porcelain"), "");

  const bytes = FIXTURE_FILES.map((file) => readFileSync(join(review, file)));
  f.run();
  assert.deepEqual(FIXTURE_FILES.map((file) => readFileSync(join(review, file))), bytes);
  assert.equal(existsSync(f.stateFile), false);

  const server = createDocsServer({ root: f.root, env: {} });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  try {
    const response = await fetch(`http://127.0.0.1:${port}/ux/${SLUG}/`);
    const html = await response.text();
    assert.equal(response.status, 200);
    const listed = [...html.matchAll(new RegExp(`href="/ux/${SLUG}/([^"?#]+)"`, "g"))].map((match) => decodeURIComponent(match[1]!)).sort();
    assert.deepEqual(listed, ["checkout.html", "errors/failure.ansi", "nested/confirmation.htm", "output.txt"]);
    assert.doesNotMatch(html, /style\.css|\.gitignore/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  const throwawayOutput = f.run("--settle-copy");
  const throwaway = readThrowaway(f);
  assert.ok(throwawayOutput.includes(throwaway));
  assert.deepEqual(FIXTURE_FILES.map((file) => readFileSync(join(throwaway, ".maestro/docs/ux", SLUG, file))), bytes);
  f.run("--reset");
  assert.equal(existsSync(review), false);
  assert.equal(existsSync(throwaway), false);
  assert.equal(existsSync(f.stateFile), false);
  assert.equal(f.reset("--reset").status, 0);
});

test("F11 seed rejects unsupported arguments", () => {
  const f = fixture();
  for (const args of [["--bad"], ["--reset", "extra"], ["--settle-copy", "extra"]]) {
    const result = f.reset(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Usage:/);
  }
  assert.equal(existsSync(f.stateFile), false);
  assert.equal(existsSync(join(f.root, ".maestro/docs/ux", SLUG)), false);
});

test("F11 seed and reset refuse a symlinked current checkout path", () => {
  const f = fixture();
  const ux = join(f.root, ".maestro/docs/ux");
  const outside = join(f.tmp, "outside");
  mkdirSync(outside);
  symlinkSync(outside, ux);
  for (const args of [[], ["--reset"]]) {
    const result = f.reset(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing unsafe ux seed path/);
  }
  assert.equal(existsSync(f.stateFile), false);
  assert.deepEqual(readdirSync(outside), []);
});

test("the F11 seed settles in a detached worktree without moving the original checkout", async () => {
  const f = fixture();
  const output = f.run("--settle-copy");
  const throwaway = readThrowaway(f);
  assert.ok(output.includes(throwaway), `output should show the throwaway path: ${output}`);
  assert.match(output, /node src\/cli\/bin\.ts serve/);
  assert.match(output, new RegExp(`/ux/${SLUG}/`));
  assert.match(output, /ux settle f11-rendered-review/);
  assert.match(output, /ux check f11-rendered-review/);
  assert.match(output, new RegExp(`cd .*${throwaway.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(output, /controller MCP tools must not be used/i);
  assert.notEqual(throwaway, f.root);
  assert.equal(existsSync(throwaway), true);

  const review = join(throwaway, ".maestro/docs/ux", SLUG);
  for (const file of FIXTURE_FILES) assert.ok(existsSync(join(review, file)), `missing seeded ${file}`);
  assert.equal(existsSync(join(review, ".gitignore")), false, "the fixture must not be ignored");
  assert.equal(existsSync(join(throwaway, ".gitignore")), false);
  for (const file of FIXTURE_FILES) {
    const ignored = spawnSync("git", ["-C", throwaway, "check-ignore", "--no-index", "-q", `.maestro/docs/ux/${SLUG}/${file}`], { env: f.env, encoding: "utf8" });
    assert.equal(ignored.status, 1, `${file} must not be ignored by git: ${ignored.stderr}`);
  }
  assert.equal(f.git(throwaway, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "the throwaway must be detached");
  assert.equal(existsSync(join(f.root, ".maestro/docs/ux", SLUG)), false, "the original checkout must stay clean");

  const server = createDocsServer({ root: throwaway, env: {} });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  try {
    const response = await fetch(`http://127.0.0.1:${port}/ux/${SLUG}/`);
    const html = await response.text();
    assert.equal(response.status, 200);
    const listed = [...html.matchAll(new RegExp(`href="/ux/${SLUG}/([^"?#]+)"`, "g"))].map((match) => decodeURIComponent(match[1]!)).sort();
    assert.deepEqual(listed, ["checkout.html", "errors/failure.ansi", "nested/confirmation.htm", "output.txt"]);
    assert.doesNotMatch(html, /style\.css|\.f11-signoff-seed-worktree/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  const originalHead = f.git(f.root, "rev-parse", "HEAD");
  const originalBranch = f.git(f.root, "rev-parse", "--abbrev-ref", "HEAD");
  const result = settle(throwaway, SLUG, { env: { ...f.env, HOME: throwaway } });

  const settledHead = f.git(throwaway, "rev-parse", "HEAD");
  assert.equal(result.commit, settledHead);
  assert.notEqual(settledHead, originalHead);
  assert.equal(f.git(throwaway, "log", "-1", "--format=%s"), `ux: approve ${SLUG}`);
  const committed = f.git(throwaway, "show", "--pretty=", "--name-only", "HEAD").split("\n").filter(Boolean);
  assert.equal(committed.includes(MARKER), false, "seed marker must not be committed");
  for (const path of COMMITTED_FILES) assert.ok(committed.includes(path), `${path} not committed:\n${committed.join("\n")}`);
  assert.equal(existsSync(join(review, "settled.json")), true);
  assert.match(readFileSync(join(review, "ux.md"), "utf8"), /\*\*Status:\*\* Approved/);
  assert.equal(f.git(f.root, "rev-parse", "HEAD"), originalHead, "the original branch HEAD must not move");
  assert.equal(f.git(f.root, "rev-parse", "--abbrev-ref", "HEAD"), originalBranch);

  f.run("--reset");
  assert.equal(existsSync(throwaway), false);
  assert.equal(existsSync(f.stateFile), false);
  assert.equal(f.git(f.root, "worktree", "list", "--porcelain").includes(throwaway), false);
  assert.equal(f.git(f.root, "rev-parse", "HEAD"), originalHead);
  assert.equal(readFileSync(join(f.root, "README.md"), "utf8"), "original checkout\n");
});

test("the F11 seed is repeatable and only its own worktree is reset", () => {
  const f = fixture();
  f.run("--settle-copy");
  const first = readThrowaway(f);
  const bytes = FIXTURE_FILES.map((file) => readFileSync(join(first, ".maestro/docs/ux", SLUG, file)));
  f.run("--settle-copy");
  const second = readThrowaway(f);
  assert.notEqual(second, first);
  assert.equal(existsSync(first), false, "reseeding removes the previous throwaway");
  assert.deepEqual(FIXTURE_FILES.map((file) => readFileSync(join(second, ".maestro/docs/ux", SLUG, file))), bytes);
  f.run("--reset");
  assert.equal(existsSync(second), false);
  assert.equal(f.git(f.root, "rev-parse", "--abbrev-ref", "HEAD"), "master");
});

test("the F11 --reset refuses records that do not name a worktree it created", () => {
  const f = fixture();
  f.run("--settle-copy");
  const throwaway = readThrowaway(f);
  const originalHead = f.git(f.root, "rev-parse", "HEAD");

  const plantedMarker = join(f.root, MARKER);
  writeFileSync(plantedMarker, "planted\n");
  writeFileSync(f.stateFile, `${f.root}\n`);
  let refused = f.reset("--reset");
  assert.notEqual(refused.status, 0, refused.stderr);
  assert.match(refused.stderr, /Refusing/);
  assert.equal(f.git(f.root, "rev-parse", "HEAD"), originalHead);
  assert.equal(readFileSync(join(f.root, "README.md"), "utf8"), "original checkout\n");
  rmSync(plantedMarker);

  const unrelated = tempDir("maestro-f11-seed-unrelated-");
  writeFileSync(join(unrelated, MARKER), "planted\n");
  writeFileSync(f.stateFile, `${unrelated}\n`);
  refused = f.reset("--reset");
  assert.notEqual(refused.status, 0, refused.stderr);
  assert.match(refused.stderr, /Refusing/);
  assert.equal(existsSync(unrelated), true);

  writeFileSync(f.stateFile, `${throwaway}\n`);
  const reset = f.reset("--reset");
  assert.equal(reset.status, 0, reset.stderr);
  assert.equal(existsSync(throwaway), false);
});

test("the F11 --reset refuses a validly marked non-detached worktree", () => {
  const f = fixture();
  const branchWorktree = join(f.tmp, "branch-worktree");
  f.git(f.root, "worktree", "add", "-b", "f11-nondetached", branchWorktree, "HEAD");
  writeFileSync(join(branchWorktree, MARKER), "f11-signoff-seed throwaway worktree\n");
  writeFileSync(f.stateFile, `${branchWorktree}\n`);
  const result = f.reset("--reset");
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /not a detached worktree/);
  assert.equal(existsSync(branchWorktree), true);
  assert.equal(readFileSync(join(branchWorktree, MARKER), "utf8"), "f11-signoff-seed throwaway worktree\n");
});

test("the F11 --reset clears a missing recorded path and is harmless without state", () => {
  const f = fixture();
  writeFileSync(f.stateFile, `${join(f.tmp, "already-gone")}\n`);
  assert.equal(f.reset("--reset").status, 0);
  assert.equal(existsSync(f.stateFile), false);

  const head = f.git(f.root, "rev-parse", "HEAD");
  const readme = readFileSync(join(f.root, "README.md"), "utf8");
  assert.equal(f.reset("--reset").status, 0);
  assert.equal(existsSync(f.stateFile), false);
  assert.equal(f.git(f.root, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(f.root, "README.md"), "utf8"), readme);
});

test("the F11 --reset refuses the current checkout even with its valid marker", () => {
  const f = fixture();
  writeFileSync(join(f.root, MARKER), "f11-signoff-seed throwaway worktree\n");
  writeFileSync(f.stateFile, `${f.root}\n`);
  const result = f.reset("--reset");
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /current checkout/);
  assert.equal(existsSync(join(f.root, MARKER)), true);
  assert.equal(existsSync(f.stateFile), true);
});
