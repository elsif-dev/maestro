import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_PORT_RANGE } from "../../src/config/schema.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { claimPortSlot, PORT_SLOTS, releasePortSlot, TEST_PORT_RANGE } from "../global-setup.ts";

// Live worktree servers (`maestro serve` from start_work, service ports) take ports from the
// default range, and a test's temporary store cannot see them, so a test that shared that range
// could probe a port free and then lose it to a live server before binding (#142).
test("tests take ports from a range disjoint from the default range live servers use", () => {
  const p = makeProject();
  try {
    const [lo, hi] = p.ctx().cfg.ports.range;
    const [defaultLo, defaultHi] = DEFAULT_PORT_RANGE;
    assert.ok(hi < defaultLo || lo > defaultHi, `test range ${lo}-${hi} overlaps the default ${defaultLo}-${defaultHi}`);
    // Subprocesses (the CLI, MCP server) load their own config from the fixture env, so it must carry the range too.
    assert.equal(p.ctx().env.MAESTRO_PORTS_RANGE, `${lo}-${hi}`);
  } finally { p.store.close(); }
});

function runDir(parent: string, name: string, pid: number): string {
  const dir = join(parent, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "owner.pid"), String(pid));
  return dir;
}

function deadPid(): number {
  return Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
}

function bounds(range: string): [number, number] {
  return range.split("-").map(Number) as [number, number];
}

// Each test run has its own temporary store, so two concurrent runs cannot see each other's
// port rows; with one shared range they hash a fixture branch to the same block, both probe it
// free, and the slower run fails to bind (#160). Each run therefore claims its own slot.
test("concurrent test runs claim disjoint port slots inside the test range", () => {
  const dir = tempDir("port-slots-");
  try {
    const [poolLo, poolHi] = bounds(TEST_PORT_RANGE);
    const a = claimPortSlot(dir, runDir(dir, "maestro-test-run-a", process.pid));
    const b = claimPortSlot(dir, runDir(dir, "maestro-test-run-b", process.pid));
    const [aLo, aHi] = bounds(a.range);
    const [bLo, bHi] = bounds(b.range);
    for (const [lo, hi] of [[aLo, aHi], [bLo, bHi]]) {
      assert.ok(lo! >= poolLo && hi! <= poolHi, `${lo}-${hi} is outside ${TEST_PORT_RANGE}`);
      assert.equal((hi! - lo! + 1) % 10, 0);
    }
    assert.ok(aHi < bLo || bHi < aLo, `${a.range} overlaps ${b.range}`);

    releasePortSlot(a);
    const c = claimPortSlot(dir, runDir(dir, "maestro-test-run-c", process.pid));
    assert.equal(c.range, a.range, "a released slot is free again");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a port slot whose run has exited is reclaimed, and a full pool is an error", () => {
  const dir = tempDir("port-slots-");
  try {
    const live = Array.from({ length: PORT_SLOTS }, (_, i) => claimPortSlot(dir, runDir(dir, `maestro-test-run-${i}`, process.pid)));
    assert.equal(new Set(live.map((s) => s.range)).size, PORT_SLOTS);
    assert.throws(() => claimPortSlot(dir, runDir(dir, "maestro-test-run-full", process.pid)), /port slots/);

    writeFileSync(join(dir, "maestro-test-run-3", "owner.pid"), String(deadPid()));
    const reclaimed = claimPortSlot(dir, runDir(dir, "maestro-test-run-next", process.pid));
    assert.equal(reclaimed.range, live[3]!.range);

    rmSync(join(dir, "maestro-test-run-5"), { recursive: true });
    assert.equal(claimPortSlot(dir, runDir(dir, "maestro-test-run-after", process.pid)).range, live[5]!.range, "a slot whose run dir is gone is reclaimed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("this run's fixtures use one claimed slot of the test range", () => {
  const [lo, hi] = bounds(process.env.MAESTRO_PORTS_RANGE ?? "");
  const [poolLo, poolHi] = bounds(TEST_PORT_RANGE);
  assert.ok(lo >= poolLo && hi <= poolHi, `${lo}-${hi} is outside ${TEST_PORT_RANGE}`);
  assert.equal(hi - lo + 1, (poolHi - poolLo + 1) / PORT_SLOTS);
});
