import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir } from "../helpers/tmp.ts";
import { unguarded } from "../state-guard.ts";

const script = new URL("../../scripts/f8-signoff.ts", import.meta.url).pathname;

function run(home: string | undefined, name: string) {
  return spawnSync(process.execPath, [script, name], {
    encoding: "utf8",
    env: { ...process.env, ...(home ? { MAESTRO_HOME: home } : { MAESTRO_HOME: "" }) },
  });
}

test("F8 sign-off cases report baseline, load, and successful terminal fields", () => {
  const root = tempDir("maestro-f8-signoff-test-");
  try {
    // Each run gets its own root, so concurrent suites cannot delete each other's fixture (#375).
    const home = join(root, "home");
    for (const [name, field, expected] of [
      ["baseline-fill", "cohort", "baseline"],
      ["load-above", "reason", "above_threshold"],
      ["never-started", "reason", "above_threshold"],
      ["host-failed", "reason", "above_threshold"],
      ["done", "status", "done"],
      ["null-identity", "status", "done"],
    ]) {
      const result = run(home, name);
      assert.equal(result.status, 0, result.stderr);
      const reports = Object.fromEntries(result.stdout.trim().split("\n").map((line) => {
        const index = line.indexOf(" ");
        return [line.slice(0, index), JSON.parse(line.slice(index + 1))];
      }));
      const report = name === "baseline-fill" ? reports.status : reports.wait.reports[0];
      const value = field === "reason" ? report.load_failure?.reason : report[field];
      assert.equal(value, expected, `${name}: ${result.stdout}`);
      if (name === "never-started" || name === "host-failed") {
        assert.equal(typeof report.load_failure?.failureAt, "number", `${name}: ${result.stdout}`);
        assert.equal(report.load_failure?.attributable, true, `${name}: ${result.stdout}`);
      }
      if (name === "done" || name === "null-identity") assert.equal("load_failure" in report, false);
      if (name === "null-identity") assert.equal(report.cohort_identity, null, `${name}: ${result.stdout}`);
      if (name === "baseline-fill") {
        assert.equal(reports.fixture.samples[0].cohorts.baseline.complete_in_window, 4);
        assert.deepEqual(reports.lease.rows_for_run, []);
      }
    }
    const brokered = run(home, "brokered-queue-contrast");
    assert.equal(brokered.status, 0, brokered.stderr);
    const leaseLine = brokered.stdout.split("\n").find(line => line.startsWith("lease "));
    assert.ok(leaseLine, brokered.stdout);
    const lease = JSON.parse(leaseLine.slice("lease ".length));
    assert.equal(lease.rows_for_run.length, 1, brokered.stdout);
    assert.equal(lease.rows_for_run[0].state, "queued", brokered.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F8 sign-off refuses the real Maestro home and an unset home", () => {
  const realHome = homedir();
  const unsafe = run(join(realHome, ".maestro"), "baseline-fill");
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /Refusing unsafe MAESTRO_HOME/);
  const nonexistentUnsafe = join(realHome, ".maestro", `f8-unsafe-${process.pid}-${Date.now()}`);
  assert.equal(unguarded.existsSync(nonexistentUnsafe), false);
  const refused = run(nonexistentUnsafe, "baseline-fill");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Refusing unsafe MAESTRO_HOME/);
  assert.equal(unguarded.existsSync(nonexistentUnsafe), false, "refusal must happen before creating the unsafe path");
  const missing = run(undefined, "baseline-fill");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /MAESTRO_HOME must be set/);
});

test("F8 sign-off refuses a MAESTRO_HOME outside the temp dir, whose sibling checkout it would create (#375)", () => {
  const outside = join(homedir(), `.f8-outside-${process.pid}`, "home");
  const refused = run(outside, "baseline-fill");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Refusing unsafe MAESTRO_HOME/);
});

test("F8 sign-off judges a not-yet-created MAESTRO_HOME by its canonical parent, not a symlinked one", () => {
  const root = tempDir("maestro-f8-symlink-");
  symlinkSync("/", join(root, "escape"));
  const refused = run(join(root, "escape", `f8-escape-${process.pid}`, "home"), "baseline-fill");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Refusing unsafe MAESTRO_HOME: \/f8-escape-\d+\/home must be <root>\/home/);
});
