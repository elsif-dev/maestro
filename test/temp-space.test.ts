import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { test } from "node:test";
import { makeRepo, repoWith, BASE } from "./config/helpers.ts";
import { makeProject } from "./helpers/project.ts";
import { leaseDbPath } from "../src/config/home.ts";
import { isRunServeChild, isStaleRunServeChild, parsePsServeLine, sweepStaleRunDirs } from "./global-setup.ts";

test("test worker lease storage is isolated from the user's Maestro home", () => {
  const realMaestroHome = join(homedir(), ".maestro");
  assert.ok(process.env.MAESTRO_HOME);
  assert.notEqual(process.env.MAESTRO_HOME, realMaestroHome);
  assert.ok(!process.env.MAESTRO_HOME.startsWith(realMaestroHome + sep));
  assert.notEqual(leaseDbPath(process.env, homedir), join(realMaestroHome, "leases.db"));
});

test("ps rows preserve roots with spaces and their owner uid", () => {
  const row = " 1234 1000 /usr/bin/node /checkout/src/cli/main.ts _proxy /tmp/claude-1000/maestro-test-run-a/project with spaces 28123 http://localhost:3000/ demo";
  assert.deepEqual(parsePsServeLine(row), {
    pid: 1234, uid: 1000,
    argv: ["", "/usr/bin/node /checkout/src/cli/main.ts", "_proxy", "/tmp/claude-1000/maestro-test-run-a/project with spaces", "28123"],
  });
  assert.equal(parsePsServeLine(row.replace("_proxy", "other")), undefined);
  assert.equal(parsePsServeLine(row.replace(" 1000 ", " nope ")), undefined);
});

test("signal cleanup leaves runner listeners installed", () => {
  const script = `
    import { globalSetup, globalTeardown } from './test/global-setup.ts';
    let called = 0;
    process.on('SIGTERM', () => { called++; });
    const originalKill = process.kill;
    process.kill = ((pid, signal) => pid === process.pid && signal === 'SIGTERM' ? true : originalKill(pid, signal));
    await globalSetup();
    process.emit('SIGTERM');
    if (called !== 1 || process.listenerCount('SIGTERM') !== 1) process.exitCode = 1;
    await globalTeardown();
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: process.env });
});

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

test("teardown recognizes foreground serve argv without mistaking detached serve argv", () => {
  const run = "/tmp/maestro-test-run-abc";
  const root = `${run}/project/worktree`;
  const foreground = ["/usr/bin/node", "/checkout/src/cli/main.ts", "serve", "--foreground", root];
  assert.equal(isRunServeChild(foreground, run), true);
  assert.equal(isRunServeChild(["/usr/bin/node", "/checkout/src/cli/main.ts", "serve", root, "28123"], run), false);
  assert.deepEqual(parsePsServeLine(`111 1000 /usr/bin/node /checkout/src/cli/main.ts serve --foreground ${root}`)?.argv.slice(2), ["serve", "--foreground", root]);
  assert.equal(isStaleRunServeChild(foreground, 1000, 1000, "/tmp", false, false), true);
});

test("stale child selection respects nested system temp dirs, uid, and live run owners", () => {
  const system = "/tmp/claude-1000";
  const argv = ["/usr/bin/node", "/checkout/src/cli/main.ts", "_serve", `${system}/maestro-test-run-abc/worktree`, "28123"];
  assert.equal(isStaleRunServeChild(argv, 1000, 1000, system, false, false), true);
  assert.equal(isStaleRunServeChild(argv, 1000, 1000, system, true, false), true);
  assert.equal(isStaleRunServeChild(argv, 1000, 1000, system, true, true), false);
  assert.equal(isStaleRunServeChild(argv, 1001, 1000, system, false, false), false);
  assert.equal(isStaleRunServeChild(argv, 1000, 1000, "/tmp", false, false), false);
  assert.equal(isStaleRunServeChild([argv[0]!, argv[1]!, "other", argv[3]!, argv[4]!], 1000, 1000, system, false, false), false);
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

test("serve host and MCP daemon state resolve inside the test run, not the user's ~/.local/state (#342)", async () => {
  const { serveHostDefaults } = await import("../src/serve/host-lifecycle.ts");
  const { daemonHostDefaults } = await import("../src/mcp/daemon-lifecycle.ts");
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const runDir = process.env.MAESTRO_HOME;
  assert.ok(runDir);
  for (const stateDir of [serveHostDefaults(env).stateDir, daemonHostDefaults(env).stateDir]) {
    assert.ok(stateDir.startsWith(runDir + sep), `${stateDir} is outside the test run ${runDir}`);
    assert.ok(!stateDir.startsWith(join(homedir(), ".local", "state")), `${stateDir} is the user's real state dir`);
  }
});

test("the state guard fails a test that touches the user's real ~/.local/state/maestro (#373)", async () => {
  const { realStateDir, isRealStatePath } = await import("./state-guard.ts");
  assert.equal(realStateDir, join(homedir(), ".local", "state", "maestro"));
  assert.equal(isRealStatePath(join(realStateDir, "serve-host.json.lock")), true);
  assert.equal(isRealStatePath(new URL(`file://${realStateDir}/serve-host-registry.json`)), true);
  assert.equal(isRealStatePath(realStateDir + "-other"), false);
  assert.equal(isRealStatePath(join(process.env.XDG_STATE_HOME!, "maestro", "serve-host.json")), false);
  const exitCode = process.exitCode;
  try {
    assert.throws(() => existsSync(join(realStateDir, "serve-host-registry.json")), /real Maestro state dir.*#373/);
    assert.throws(() => writeFileSync(join(realStateDir, "serve-host.json.lock"), "1", { flag: "wx" }), /real Maestro state dir/);
    const { readFile } = await import("node:fs/promises");
    await assert.rejects(readFile(join(realStateDir, "serve-host.token"), "utf8"), /real Maestro state dir.*promises\.readFile|promises\.readFile.*real Maestro/s);
    assert.equal(process.exitCode, 1, "a hit must fail the test file even when the caller swallows the error");
  } finally { process.exitCode = exitCode; }
});

test("the state guard fails a test that touches the user's real ~/.maestro lease home (#374)", async () => {
  const { realMaestroHome, isRealStatePath, unguarded } = await import("./state-guard.ts");
  assert.equal(realMaestroHome, join(homedir(), ".maestro"));
  assert.equal(isRealStatePath(join(realMaestroHome, "leases.db")), true);
  assert.equal(isRealStatePath(realMaestroHome + "-other"), false);
  assert.equal(isRealStatePath(leaseDbPath(process.env, homedir)), false, "the run's MAESTRO_HOME lease DB stays usable");
  assert.equal(typeof unguarded.existsSync(join(realMaestroHome, `absent-${process.pid}`)), "boolean",
    "a deliberate probe of the real home goes through the unguarded handle");
  const exitCode = process.exitCode;
  try {
    assert.throws(() => existsSync(join(realMaestroHome, "leases.db")), /real Maestro state.*~\/\.maestro|#374/s);
    const { stat } = await import("node:fs/promises");
    await assert.rejects(stat(join(realMaestroHome, "controller-owner.secret")), /real Maestro state/);
    assert.equal(process.exitCode, 1);
  } finally { process.exitCode = exitCode; }
});
