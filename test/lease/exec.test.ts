/**
 * Planned API (src/lease/exec.ts), built from architecture.md's "wrapper" section and "## Interfaces"
 * (`AdmitMode`, `ImmediateRefusal`). `runLeaseExec` is not pinned to an exact deps shape by the
 * architecture doc; this file calls it with the deps below as the seam Task 9 must implement:
 *
 *   function runLeaseExec(opts: {
 *     command: string; toolUseId?: string; configured: ConfiguredCommand[];
 *     dbPath: string; leaseDeps: LeaseDeps; cap: number | undefined; sizeReader: HistoryReader;
 *     holder: { pid: number; start: string; bootId: string }; runId: string | null; attemptN: number | null;
 *     appendEvent: (e: { runtime: "claude"; outcome: "granted" | "refused" | "denied"; command: string; toolUseId?: string }) => void;
 *     spawn: (file: string, args: string[], opts: { detached: boolean }) => { pid: number; on(event: "exit" | "error", cb: (...a: unknown[]) => void): void };
 *     onSignal: (handler: (signal: NodeJS.Signals) => void) => void;
 *     bashExists: () => boolean;
 *   }): Promise<{ exitCode: number; stderr: string }>
 *
 * Does not exist yet (Task 9). This file's import fails at load until then.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runLeaseExec } from "../../src/lease/exec.ts";
import { admitExplicit, releaseExplicit, newProof, type LeaseDeps } from "../../src/lease/db.ts";
import type { HistoryReader } from "../../src/lease/size.ts";
import { fakeClock } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

const configured = [{ kind: "test" as const, command: "npm run test:quiet" }];
const REFUSAL_SENTENCE = (reason: string) =>
  `CPU lease was not granted immediately (${reason}). Nothing was queued. Call lease_acquire, then lease_poll until granted, run the command once, and lease_release. maestro lease exec does not wait.`;

function fixture() {
  const root = tempDir("maestro-lease-exec-");
  const home = join(root, "home");
  mkdirSync(join(home, ".maestro"), { recursive: true, mode: 0o700 });
  const dbPath = join(home, ".maestro", "leases.db");
  const clock = fakeClock(1_000);
  const leaseDeps: LeaseDeps = {
    env: { HOME: home },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => `start-${pid}`,
    bootId: () => "boot-a",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  return { dbPath, clock, leaseDeps };
}

const historyFor = (width: number, rssBytes: number): HistoryReader => () =>
  [1, 2, 3].map((id) => ({ id, wallMs: 1, cpuRatio: width, peakRssBytes: rssBytes }));

function rawRows(dbPath: string): Array<Record<string, unknown>> {
  const raw = new DatabaseSync(dbPath);
  try { return raw.prepare("SELECT * FROM lease").all() as Array<Record<string, unknown>>; } finally { raw.close(); }
}

function rawCount(dbPath: string, where = ""): number {
  const raw = new DatabaseSync(dbPath);
  try { return (raw.prepare(`SELECT count(*) AS n FROM lease ${where}`).get() as { n: number }).n; } finally { raw.close(); }
}

/** Seeds a granted explicit row directly, occupying `cap` worth of capacity without running the wrapper. */
function seedOccupyingGrant(fx: ReturnType<typeof fixture>, cap: number, width = 1): void {
  const result = admitExplicit(fx.dbPath, fx.leaseDeps, {
    ownerKey: "owner-occupying", checkout: "/w/repo", command: "npm run build",
    commands: [{ kind: "explicit", command: "npm run build" }], width, rssBytes: 0, priority: 0,
    runId: null, attemptN: null, holder: { pid: 900, start: "start-900", bootId: "boot-a" }, proof: newProof(), waitUntil: null,
  }, cap);
  if (result.ok !== "granted") assert.fail(`occupying seed row must be granted, got ${JSON.stringify(result)}`);
}

type FakeChild = { pid: number; on(event: string, cb: (...a: unknown[]) => void): void };

function fakeSpawn(calls: Array<{ file: string; args: string[]; opts: unknown }>) {
  let exitCb: ((...a: unknown[]) => void) | undefined;
  const spawn = (file: string, args: string[], opts: unknown): FakeChild => {
    calls.push({ file, args, opts });
    return {
      pid: 555,
      on(event, cb) {
        if (event === "exit") exitCb = cb;
      },
    };
  };
  return { spawn, fireExit: (code: number | null, signal: string | null) => exitCb?.(code, signal) };
}

function baseOpts(fx: ReturnType<typeof fixture>, over: Record<string, unknown> = {}) {
  return {
    command: "npm run test:quiet",
    configured,
    dbPath: fx.dbPath,
    leaseDeps: fx.leaseDeps,
    cap: 10,
    sizeReader: historyFor(1, 0),
    holder: { pid: 555, start: "start-555", bootId: "boot-a" },
    runId: null,
    attemptN: null,
    appendEvent: () => undefined,
    spawn: () => assert.fail("must not spawn"),
    onSignal: () => undefined,
    bashExists: () => true,
    ...over,
  };
}

test("F10 S5 a non-match exits 0 without a lease row and without spawn", async () => {
  const fx = fixture();
  const result = await runLeaseExec(baseOpts(fx, { command: "npm run build" }) as never);
  assert.equal(result.exitCode, 0);
});

test("F10 S5 an immediate grant spawns bash -c <original>, records one granted event, and releases on normal exit", async () => {
  const fx = fixture();
  const calls: Array<{ file: string; args: string[]; opts: unknown }> = [];
  const { spawn, fireExit } = fakeSpawn(calls);
  const events: Array<{ outcome: string; command: string }> = [];
  const promise = runLeaseExec(baseOpts(fx, { spawn, appendEvent: (e: { outcome: string; command: string }) => events.push(e) }) as never);
  await Promise.resolve();
  fireExit(0, null);
  const result = await promise;
  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, "/bin/bash");
  assert.deepEqual(calls[0]!.args, ["-c", "npm run test:quiet"]);
  assert.deepEqual(events, [{ outcome: "granted", command: "npm run test:quiet" }]);
});

test("F10 S5 spawns /bin/sh -c when bash does not exist", async () => {
  const fx = fixture();
  const calls: Array<{ file: string; args: string[]; opts: unknown }> = [];
  const { spawn, fireExit } = fakeSpawn(calls);
  const promise = runLeaseExec(baseOpts(fx, { spawn, bashExists: () => false }) as never);
  await Promise.resolve();
  fireExit(0, null);
  await promise;
  assert.equal(calls[0]!.file, "/bin/sh");
});

test("F10 S5 a forwarded SIGINT, SIGTERM, or SIGHUP releases once and exits 128 + signal number", async () => {
  for (const [signal, number] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) {
    const fx = fixture();
    const calls: Array<{ file: string; args: string[]; opts: unknown }> = [];
    const { spawn, fireExit } = fakeSpawn(calls);
    let forward: ((s: NodeJS.Signals) => void) | undefined;
    const promise = runLeaseExec(baseOpts(fx, { spawn, onSignal: (h: (s: NodeJS.Signals) => void) => { forward = h; } }) as never);
    await Promise.resolve();
    forward!(signal);
    fireExit(null, signal);
    const result = await promise;
    assert.equal(result.exitCode, 128 + number, signal);
  }
});

test("F10 S5 a child killed by SIGKILL does not release; a later immediate admission reclaims the dead wrap: holder", async () => {
  const fx = fixture();
  const calls: Array<{ file: string; args: string[]; opts: unknown }> = [];
  const { spawn, fireExit } = fakeSpawn(calls);
  const firstHolder = { pid: 555, start: "start-555", bootId: "boot-a" };
  const promise = runLeaseExec(baseOpts(fx, { spawn, holder: firstHolder, cap: 1, sizeReader: historyFor(1, 0) }) as never);
  await Promise.resolve();
  fireExit(null, "SIGKILL");
  const result = await promise;
  assert.equal(result.exitCode, 128 + 9, "the wrapper still reports the signal exit even though it skipped the release");

  const held = rawRows(fx.dbPath).filter((r) => r.state === "granted" && Number(r.holder_pid) === 555);
  assert.equal(held.length, 1, "the granted row for the SIGKILLed holder remains because SIGKILL skipped releaseExplicit");

  // The first holder's pid is now dead; the second wrapper's own pid is alive, so a later
  // immediate admission under the same capacity-1 threshold reclaims the dead row and grants.
  const deadDeps: LeaseDeps = { ...fx.leaseDeps, procStart: (pid: number) => (pid === 555 ? null : `start-${pid}`) };
  const calls2: Array<{ file: string; args: string[]; opts: unknown }> = [];
  const { spawn: spawn2, fireExit: fireExit2 } = fakeSpawn(calls2);
  const secondHolder = { pid: 777, start: "start-777", bootId: "boot-a" };
  const promise2 = runLeaseExec(baseOpts(fx, { spawn: spawn2, leaseDeps: deadDeps, holder: secondHolder, cap: 1, sizeReader: historyFor(1, 0) }) as never);
  while (calls2.length === 0) await new Promise<void>(resolve => setImmediate(resolve));
  const grantedRows = rawRows(fx.dbPath);
  assert.ok(grantedRows.some((r) => r.state === "granted" && Number(r.holder_pid) === 777), "the new wrapper holds a fresh granted row before child exit");
  assert.equal(grantedRows.some((r) => Number(r.holder_pid) === 555), false, "the dead wrap: holder row was reclaimed");
  fireExit2(0, null);
  const result2 = await promise2;
  assert.equal(result2.exitCode, 0, "the dead holder's row was reclaimed, freeing capacity for the new wrapper");
  assert.equal(calls2.length, 1, "the second wrapper did spawn once it was granted");

  const rowsAfter = rawRows(fx.dbPath);
  assert.equal(rowsAfter.some((r) => Number(r.holder_pid) === 555), false, "the dead wrap: holder row is gone");
  assert.equal(rowsAfter.some((r) => Number(r.holder_pid) === 777), false, "the new wrapper released its row after child exit");
});

test("F10 S6 each immediate-admission refusal exits 75, spawns nothing, leaves no queued row, and prints the exact stderr sentence", async () => {
  const scenarios: Array<[string, (fx: ReturnType<typeof fixture>) => Record<string, unknown>]> = [
    ["at capacity", (fx) => { seedOccupyingGrant(fx, 1); return { cap: 1, sizeReader: historyFor(1, 0) }; }],
    ["lease threshold unknown", (fx) => ({ cap: undefined, leaseDeps: { ...fx.leaseDeps, hostProbe: { ...fx.leaseDeps.hostProbe, cores: () => Number.NaN } } })],
    ["lease wider than capacity", () => ({ cap: 1, sizeReader: historyFor(4, 0) })],
  ];
  for (const [reason, build] of scenarios) {
    const fx = fixture();
    const events: Array<{ outcome: string }> = [];
    const extra = build(fx);
    const opts = baseOpts(fx, { ...extra, holder: { pid: 556, start: "start-556", bootId: "boot-a" }, appendEvent: (e: { outcome: string }) => events.push(e) });
    const result = await runLeaseExec(opts as never);
    assert.equal(result.exitCode, 75, reason);
    assert.equal(result.stderr, REFUSAL_SENTENCE(reason), reason);
    assert.ok(events.some((e) => e.outcome === "refused"), reason);
    assert.equal(rawCount(fx.dbPath, "WHERE state = 'queued'"), 0, `${reason}: no queued row anywhere, including for the wrapper's own owner`);
    assert.equal(rawCount(fx.dbPath, "WHERE holder_pid = 556"), 0, `${reason}: no row at all for the wrapper's own holder`);
  }
});

test("F10 S6 a mount failure (lease database unavailable) refuses without a 5s busy wait", async () => {
  const fx = fixture();
  const brokenDeps: LeaseDeps = { ...fx.leaseDeps, readMounts: () => null };
  const start = Date.now();
  const result = await runLeaseExec(baseOpts(fx, { leaseDeps: brokenDeps }) as never);
  assert.equal(result.exitCode, 75);
  assert.equal(result.stderr, REFUSAL_SENTENCE("lease database unavailable"));
  assert.ok(Date.now() - start < 1000);
});

test("F10 S6 a refusal still allows the transaction to promote another waiter; the wrapper's own owner gains no row", async () => {
  const fx = fixture();
  // Seed a queued waiter ahead of capacity, then let the wrapper's own immediate request fail to
  // grant (an existing queue remains ahead of it). admitExplicit's shared promote step may still
  // promote that other waiter; the wrapper itself must still refuse and insert nothing.
  const holder = admitExplicit(fx.dbPath, fx.leaseDeps, {
    ownerKey: "owner-holder", checkout: "/checkout/holder", command: "npm run build",
    commands: [{ kind: "explicit", command: "npm run build" }], width: 1, rssBytes: 0, priority: 0,
    runId: null, attemptN: null, holder: { pid: 900, start: "start-900", bootId: "boot-a" }, proof: newProof(), waitUntil: null,
  }, 1);
  assert.equal(holder.ok, "granted");
  const waiter = admitExplicit(fx.dbPath, fx.leaseDeps, {
    ownerKey: "owner-waiter", checkout: "/checkout/waiter", command: "npm run build",
    commands: [{ kind: "explicit", command: "npm run build" }], width: 1, rssBytes: 0, priority: 0,
    runId: null, attemptN: null, holder: { pid: 901, start: "start-901", bootId: "boot-a" }, proof: newProof(), waitUntil: null,
  }, 1);
  assert.equal(waiter.ok, "queued");
  if (holder.ok !== "granted") return assert.fail();
  const released = releaseExplicit(fx.dbPath, fx.leaseDeps, holder.id, "owner-holder", 1);
  assert.equal(released.ok, "released");

  // Capacity is now free for exactly one grantee. The wrapper's own immediate request competes
  // with the promote step inside the very same admitExplicit transaction and loses: the queued
  // waiter is promoted first, so the wrapper refuses and gains no row.
  const result = await runLeaseExec(baseOpts(fx, {
    cap: 1, sizeReader: historyFor(1, 0), holder: { pid: 601, start: "start-601", bootId: "boot-a" },
  }) as never);
  assert.equal(result.exitCode, 75);
  assert.equal(rawCount(fx.dbPath, "WHERE holder_pid = 601"), 0, "the wrapper's own owner gained no row");
  assert.ok(rawRows(fx.dbPath).some((r) => Number(r.holder_pid) === 901 && r.state === "granted"), "the other waiter was promoted");
});

test("F10 S7 a backgrounded command refuses before sizing, admission, and spawn, with one denied event and the background reason", async () => {
  const fx = fixture();
  const events: Array<{ outcome: string; command: string }> = [];
  let sized = false;
  const result = await runLeaseExec(baseOpts(fx, {
    command: "npm run test:quiet &",
    sizeReader: () => { sized = true; return []; },
    appendEvent: (e: { outcome: string; command: string }) => events.push(e),
  }) as never);
  assert.equal(result.exitCode, 75);
  assert.equal(sized, false);
  assert.deepEqual(events, [{ outcome: "denied", command: "npm run test:quiet" }]);
  assert.match(result.stderr, /backgrounded with &/);
});

test("#235 the priority option is recorded on the wrapper's lease row; it defaults to 0", async () => {
  for (const [priority, expected] of [[undefined, 0], [1, 1]] as const) {
    const fx = fixture();
    const calls: Array<{ file: string; args: string[]; opts: unknown }> = [];
    const { spawn, fireExit } = fakeSpawn(calls);
    const promise = runLeaseExec(baseOpts(fx, { spawn, ...(priority === undefined ? {} : { priority }) }) as never);
    await Promise.resolve();
    const rows = rawRows(fx.dbPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.priority, expected);
    fireExit(0, null);
    assert.equal((await promise).exitCode, 0);
  }
});
