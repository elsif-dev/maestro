import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { makeRepo, repoWith, BASE } from "./config/helpers.ts";
import { makeProject } from "./helpers/project.ts";
import { isRunServeChild, sweepStaleRunDirs } from "./global-setup.ts";

test("teardown matches only Maestro serve children inside its own run directory", () => {
  const run = "/tmp/maestro-test-run-abc";
  const command = (kind: string, root: string) => ["/usr/bin/node", "/checkout/src/cli/main.ts", kind, root, "28123"];
  assert.equal(isRunServeChild(command("_serve", `${run}/project/worktree`), run), true);
  assert.equal(isRunServeChild(command("_proxy", `${run}/project/worktree`), run), true);
  assert.equal(isRunServeChild(command("_serve", "/tmp/maestro-test-run-abcd/project"), run), false);
  assert.equal(isRunServeChild(command("_serve", "/checkout/project"), run), false);
  assert.equal(isRunServeChild(["/usr/bin/node", "/other/program.ts", "_serve", `${run}/project`, "28123"], run), false);
  assert.equal(isRunServeChild(command("serve", `${run}/project`), run), false);
});

test("test workers and child processes use the per-run temp directory", (t) => {
  const runDir = tmpdir();
  if (!/^maestro-test-run-/.test(basename(runDir))) {
    t.skip("requires the npm test global setup");
    return;
  }
  assert.equal(process.env.TMPDIR, runDir);

  const childTmpdir = execFileSync(process.execPath, ["-e", "process.stdout.write(require('node:os').tmpdir())"], {
    encoding: "utf8",
  });
  assert.equal(childTmpdir, runDir);
  assert.equal(dirname(makeProject().root), runDir);
  assert.equal(dirname(makeRepo({ "config.yml": BASE })), runDir);
  assert.equal(dirname(repoWith(BASE)), runDir);
});

test("shared helpers remove their repos when a plain test process exits", () => {
  const isolatedTmp = mkdtempSync(join(tmpdir(), "maestro-helper-check-"));
  try {
    const script = `
      import { makeProject } from './test/helpers/project.ts';
      import { makeRepo, repoWith, BASE } from './test/config/helpers.ts';
      console.log(JSON.stringify([makeProject().root, makeRepo({ 'config.yml': BASE }), repoWith(BASE)]));
    `;
    const roots = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, TMPDIR: isolatedTmp },
      encoding: "utf8",
    })) as string[];
    assert.equal(roots.length, 3);
    for (const root of roots) assert.equal(existsSync(root), false, `${root} survived process exit`);
  } finally {
    rmSync(isolatedTmp, { recursive: true, force: true });
  }
});

test("no raw mkdtempSync/mkdtemp calls in test files outside allowed helpers", () => {
  // Static check: scan every test/**/*.ts file and fail if any calls mkdtempSync/mkdtemp
  // other than test/helpers/tmp.ts (and global-setup.ts). Also fail if any test/helpers
  // module that creates dirs bypasses the helper.
  const forbiddenFiles: string[] = [];
  const allowedFiles = new Set([
    "test/helpers/tmp.ts",
    "test/global-setup.ts",
    "test/temp-space.test.ts",
  ]);

  const testFiles = findTestFiles("test");
  for (const file of testFiles) {
    const content = readFileSync(file, "utf8");
    if (hasRawMkdtempCall(content) && !allowedFiles.has(file)) {
      forbiddenFiles.push(file);
    }
  }

  if (forbiddenFiles.length > 0) {
    throw new Error(
      `Found raw mkdtempSync/mkdtemp calls in test files (must use tempDir helper):\n` +
      forbiddenFiles.map(f => `  ${f}`).join("\n")
    );
  }
});

test("running test files directly does not leak temp directories", () => {
  // Behavioral check: run a leak-prone test file as a child process with TMPDIR
  // set to a fresh isolated dir, WITHOUT the global setup, then assert that dir
  // is empty afterwards.
  // Use a known leak-prone test file
  const leakyTestFiles = [
    "test/store/migrations.test.ts",
    "test/worktree/worktree.test.ts",
  ];

  for (const testFile of leakyTestFiles) {
    const isolatedTmp = mkdtempSync(join(tmpdir(), "maestro-leak-check-"));
    try {
      // Run the test file directly with node --test, NO global setup
      execFileSync(process.execPath, [
        "--test",
        testFile,
      ], {
        cwd: process.cwd(),
        // Drop NODE_TEST_CONTEXT, or the nested runner skips the files.
        env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: isolatedTmp },
        stdio: "pipe",
      });

      // Check that the isolated tmp dir is empty (no leaked dirs)
      const remaining = readDirRecursive(isolatedTmp);
      if (remaining.length > 0) {
        throw new Error(
          `Test file ${testFile} leaked ${remaining.length} temp directories:\n` +
          remaining.map(d => `  ${d}`).join("\n")
        );
      }
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

function findTestFiles(dir: string): string[] {
  const files: string[] = [];
  try {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        files.push(...findTestFiles(fullPath));
      } else if (entry.endsWith(".ts")) {
        files.push(fullPath);
      }
    }
  } catch {
    // Ignore
  }
  return files;
}

function hasRawMkdtempCall(content: string): boolean {
  // Match mkdtempSync( or mkdtemp( calls
  return /\bmkdtempSync\(|\bmkdtemp\(/.test(content);
}

function readDirRecursive(dir: string): string[] {
  const results: string[] = [];
  try {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      const fullPath = join(dir, entry);
      try {
        const stat = statSync(fullPath);
        if (stat.isDirectory()) {
          results.push(fullPath);
          results.push(...readDirRecursive(fullPath));
        }
      } catch {
        // Ignore errors
      }
    }
  } catch {
    // Directory doesn't exist or can't read
  }
  return results;
}

test("sweepStaleRunDirs removes only old maestro-test-run-* dirs owned by current uid", () => {
  const isolatedTmp = mkdtempSync(join(tmpdir(), "maestro-sweep-test-"));
  try {
    const now = Date.now();
    const uid = process.getuid?.() ?? 0;

    // Create a fresh dir (should not be removed)
    const fresh = mkdtempSync(join(isolatedTmp, "maestro-test-run-"));
    writeFileSync(join(fresh, "x"), "x");

    // Create an old dir (should be removed)
    const old = mkdtempSync(join(isolatedTmp, "maestro-test-run-"));
    writeFileSync(join(old, "x"), "x");
    // Set mtime to 2 hours ago (utimesSync expects seconds)
    const oldTimeSec = Math.floor((now - 2 * 60 * 60 * 1000) / 1000);
    utimesSync(old, oldTimeSec, oldTimeSec);

    // Create an old dir whose owner process is still alive (should not be removed)
    const live = mkdtempSync(join(isolatedTmp, "maestro-test-run-"));
    writeFileSync(join(live, "owner.pid"), String(process.pid));
    utimesSync(live, oldTimeSec, oldTimeSec);

    // Create a dir with different prefix (should not be removed)
    const other = mkdtempSync(join(isolatedTmp, "other-prefix-"));
    writeFileSync(join(other, "x"), "x");

    const removed = sweepStaleRunDirs(isolatedTmp, now, uid);
    assert.equal(removed, 1, `expected 1 removed, got ${removed}`);

    // Fresh dir should still exist
    assert.equal(existsSync(fresh), true, "fresh dir was removed");
    // Old dir should be removed
    assert.equal(existsSync(old), false, "old dir was not removed");
    // Old dir with a live owner should still exist
    assert.equal(existsSync(live), true, "live run dir was removed");
    // Other prefix dir should still exist
    assert.equal(existsSync(other), true, "other prefix dir was removed");
  } finally {
    rmSync(isolatedTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
