/**
 * Planned API (src/lease/explicit.ts). `createExplicitLeaseService` does not exist yet; this
 * file's import fails at load (ESM) until Task 6 lands it. It must not import any MCP module.
 *
 *   export type OwnerIdentity = {
 *     ownerKey: string; checkout: string; runId: string | null; attemptN: number | null;
 *     holder: { pid: number; start: string; bootId: string };
 *   };
 *   export type ExplicitServiceDeps = {
 *     dbPath: string; leaseDeps: LeaseDeps; cap: number | undefined; maxWaitS: number | undefined;
 *     sizeReader: HistoryReader; resolveOwner: () => OwnerIdentity;
 *   };
 *   export type AcquireResult =
 *     | { lease_id: number; state: "granted" }
 *     | { lease_id: number; state: "queued"; lease_position: number; lease_wait_s: number };
 *   export type PollResult = AcquireResult | { lease_id: number; state: "cancelled" | "released" | "expired" | "reclaimed" };
 *   export type TerminalResult = { lease_id: number; state: "cancelled" | "released" };
 *   export function createExplicitLeaseService(deps: ExplicitServiceDeps): {
 *     acquire(command: string): AcquireResult;
 *     poll(leaseId: number): PollResult;
 *     cancel(leaseId: number): TerminalResult;
 *     release(leaseId: number): TerminalResult;
 *   };
 *
 * `resolveOwner` is called fresh on every operation (re-resolved per call, never cached).
 * Errors are thrown `Error`s whose `.message` is exactly one of the approved UX strings: an
 * empty command, "lease wider than capacity", "lease threshold unknown",
 * "lease unavailable to this owner", "lease already granted; call lease_release",
 * "lease is queued; call lease_cancel".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createExplicitLeaseService, type OwnerIdentity } from "../../src/lease/explicit.ts";
import { admitExplicit, newProof, type ExplicitAdmitRequest, type LeaseDeps } from "../../src/lease/db.ts";
import type { HistoryReader } from "../../src/lease/size.ts";
import { fakeClock } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

function fixture() {
  const root = tempDir("maestro-explicit-service-");
  const home = join(root, "home");
  mkdirSync(join(home, ".maestro"), { recursive: true, mode: 0o700 });
  const dbPath = join(home, ".maestro", "leases.db");
  const clock = fakeClock(1_000);
  const starts = new Map<number, string>([
    [301, "start-301"], [302, "start-302"], [303, "start-303"],
    ...Array.from({ length: 9 }, (_, index) => [402 + index, `start-${402 + index}`] as const),
  ]);
  const leaseDeps: LeaseDeps = {
    env: { HOME: home },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => starts.get(pid) ?? null,
    bootId: () => "boot-a",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  return { dbPath, clock, starts, leaseDeps };
}

const noHistory: HistoryReader = () => [];

function owner(ownerKey: string, pid: number, over: Partial<OwnerIdentity> = {}): OwnerIdentity {
  return { ownerKey, checkout: "/checkout/a", runId: null, attemptN: null, holder: { pid, start: `start-${pid}`, bootId: "boot-a" }, ...over };
}

function service(fx: ReturnType<typeof fixture>, currentOwner: () => OwnerIdentity, over: { cap?: number; maxWaitS?: number; sizeReader?: HistoryReader; leaseDeps?: LeaseDeps } = {}) {
  return createExplicitLeaseService({
    dbPath: fx.dbPath,
    leaseDeps: over.leaseDeps ?? fx.leaseDeps,
    cap: "cap" in over ? over.cap : 1,
    maxWaitS: over.maxWaitS,
    sizeReader: over.sizeReader ?? noHistory,
    resolveOwner: currentOwner,
  });
}

test("F5 S1 acquire returns an immediate grant or a queued position/wait without blocking", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301));
  const b = service(fx, () => owner("owner-b", 302, { checkout: "/checkout/b" }));
  const granted = a.acquire("npm run build");
  assert.equal(granted.state, "granted");
  fx.clock.advance(2_500);
  const queued = b.acquire("npm run build");
  if (queued.state !== "queued") return assert.fail(`expected queued, got ${JSON.stringify(queued)}`);
  assert.equal(queued.lease_position, 1);
  assert.equal(queued.lease_wait_s, 0);
});

test("F10 S8 default explicit admission remains queue mode under pressure", () => {
  const fx = fixture();
  const first = service(fx, () => owner("owner-first", 301));
  const second = service(fx, () => owner("owner-second", 302, { checkout: "/checkout/b" }));
  assert.equal(first.acquire("npm run test:quiet").state, "granted");
  const queued = second.acquire("npm run test:quiet");
  assert.equal(queued.state, "queued");
  if (queued.state === "queued") assert.equal(queued.lease_position, 1);
});

function rowCount(dbPath: string): number {
  const raw = new DatabaseSync(dbPath);
  try { return (raw.prepare("SELECT count(*) AS n FROM lease").get() as { n: number }).n; } finally { raw.close(); }
}

function explicitRequest(ownerKey: string, pid: number, over: Partial<ExplicitAdmitRequest> = {}): ExplicitAdmitRequest {
  return {
    ownerKey, checkout: "/checkout/a", command: "npm run test:quiet",
    commands: [{ kind: "explicit", command: "npm run test:quiet" }],
    width: 1, rssBytes: 0, priority: 0, runId: null, attemptN: null,
    holder: { pid, start: `start-${pid}`, bootId: "boot-a" }, proof: newProof(), waitUntil: null,
    ...over,
  };
}

test("F10 S8 admitExplicit(..., 'immediate') inserts exactly one granted row on a grant", () => {
  const fx = fixture();
  const result = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-immediate-grant", 401), 10, "immediate");
  assert.equal(result.ok, "granted");
  assert.equal(rowCount(fx.dbPath), 1);
});

test("F10 S8 admitExplicit(..., 'immediate') refuses 'at capacity' and inserts nothing when already at capacity", () => {
  const fx = fixture();
  const holder = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-holder", 402), 1, "immediate");
  assert.equal(holder.ok, "granted");
  assert.equal(rowCount(fx.dbPath), 1);
  const pressured = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-pressured", 403, { checkout: "/checkout/b" }), 1, "immediate");
  assert.deepEqual(pressured, { ok: "refused", reason: "at capacity" });
  assert.equal(rowCount(fx.dbPath), 1, "no row for the refused owner was inserted");
});

test("F10 S8 admitExplicit(..., 'immediate') refuses 'at capacity' and inserts nothing when a queue already remains ahead of it", () => {
  const fx = fixture();
  const holder = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-holder", 404), 1, "immediate");
  assert.equal(holder.ok, "granted");
  const queued = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-queued", 405, { checkout: "/checkout/b" }), 1);
  assert.equal(queued.ok, "queued");
  assert.equal(rowCount(fx.dbPath), 2);
  const immediate = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-immediate", 406, { checkout: "/checkout/c" }), 1, "immediate");
  assert.deepEqual(immediate, { ok: "refused", reason: "at capacity" });
  assert.equal(rowCount(fx.dbPath), 2, "the remaining queue is untouched and no row was inserted for the immediate request");
});

test("F10 S8 admitExplicit(..., 'immediate') refuses 'lease threshold unknown' and inserts nothing", () => {
  const fx = fixture();
  const unknownDeps: LeaseDeps = { ...fx.leaseDeps, hostProbe: { ...fx.leaseDeps.hostProbe, cores: () => Number.NaN } };
  const result = admitExplicit(fx.dbPath, unknownDeps, explicitRequest("owner-unknown-threshold", 407), undefined, "immediate");
  assert.deepEqual(result, { ok: "refused", reason: "lease threshold unknown" });
  assert.equal(rowCount(fx.dbPath), 0);
});

test("F10 S8 admitExplicit(..., 'immediate') refuses 'lease wider than capacity' and inserts nothing", () => {
  const fx = fixture();
  const result = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-too-wide", 408, { width: 4 }), 1, "immediate");
  assert.deepEqual(result, { ok: "refused", reason: "lease wider than capacity" });
  assert.equal(rowCount(fx.dbPath), 0);
});

test("F10 S8 the default admitExplicit mode (no third argument) still queues under pressure, inserting a queued row", () => {
  const fx = fixture();
  const holder = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-holder-default", 409), 1);
  assert.equal(holder.ok, "granted");
  const queued = admitExplicit(fx.dbPath, fx.leaseDeps, explicitRequest("owner-queued-default", 410, { checkout: "/checkout/b" }), 1);
  assert.equal(queued.ok, "queued");
  assert.equal(rowCount(fx.dbPath), 2, "queue mode inserts a queued row instead of refusing");
});

test("F5 S2 poll transitions queued to granted and later reports terminal receipts without granting", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301));
  const b = service(fx, () => owner("owner-b", 302, { checkout: "/checkout/b" }));
  const granted = a.acquire("npm run build");
  if (granted.state !== "granted") return assert.fail();
  const queued = b.acquire("npm run build");
  if (queued.state !== "queued") return assert.fail();
  assert.deepEqual(b.poll(queued.lease_id), queued);
  a.release(granted.lease_id);
  assert.deepEqual(b.poll(queued.lease_id), { lease_id: queued.lease_id, state: "granted" });
  b.release(queued.lease_id);

  const c = service(fx, () => owner("owner-c", 303, { checkout: "/checkout/c" }));
  const held = c.acquire("npm run build");
  if (held.state !== "granted") return assert.fail();
  c.release(held.lease_id);
  assert.deepEqual(c.poll(held.lease_id), { lease_id: held.lease_id, state: "released" });
});

test("F5 S3 cancel removes a queued lease and errors with the next action for a grant", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301));
  const b = service(fx, () => owner("owner-b", 302, { checkout: "/checkout/b" }));
  const granted = a.acquire("npm run build");
  if (granted.state !== "granted") return assert.fail();
  const queued = b.acquire("npm run build");
  if (queued.state !== "queued") return assert.fail();
  assert.deepEqual(b.cancel(queued.lease_id), { lease_id: queued.lease_id, state: "cancelled" });
  assert.deepEqual(b.poll(queued.lease_id), { lease_id: queued.lease_id, state: "cancelled" });
  assert.deepEqual(b.cancel(queued.lease_id), { lease_id: queued.lease_id, state: "cancelled" });
  assert.throws(() => a.cancel(granted.lease_id), /^lease already granted; call lease_release$/);
});

test("F5 S4 release frees capacity immediately and errors with the next action for a queued lease", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301));
  const b = service(fx, () => owner("owner-b", 302, { checkout: "/checkout/b" }));
  const granted = a.acquire("npm run build");
  if (granted.state !== "granted") return assert.fail();
  const queued = b.acquire("npm run build");
  if (queued.state !== "queued") return assert.fail();
  assert.deepEqual(a.release(granted.lease_id), { lease_id: granted.lease_id, state: "released" });
  assert.deepEqual(b.poll(queued.lease_id), { lease_id: queued.lease_id, state: "granted" });
  assert.deepEqual(a.release(granted.lease_id), { lease_id: granted.lease_id, state: "released" });

  const c = service(fx, () => owner("owner-c", 303, { checkout: "/checkout/c" }));
  const stillQueued = c.acquire("npm run build");
  if (stillQueued.state !== "queued") return assert.fail("capacity is already held by owner-b's grant");
  assert.throws(() => c.release(stillQueued.lease_id), /^lease is queued; call lease_cancel$/);
});

test("F5 S5 foreign and unknown ids return the identical unavailable error", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301));
  const granted = a.acquire("npm run build");
  if (granted.state !== "granted") return assert.fail();
  const foreign = service(fx, () => owner("owner-foreign", 302, { checkout: "/checkout/a" }));
  assert.throws(() => foreign.poll(granted.lease_id), /^lease unavailable to this owner$/);
  assert.throws(() => foreign.cancel(granted.lease_id), /^lease unavailable to this owner$/);
  assert.throws(() => foreign.release(granted.lease_id), /^lease unavailable to this owner$/);
  assert.throws(() => a.poll(999999), /^lease unavailable to this owner$/);
  assert.throws(() => a.cancel(999999), /^lease unavailable to this owner$/);
  assert.throws(() => a.release(999999), /^lease unavailable to this owner$/);
});

test("F5 S6 a dead holder is reclaimed; a reused pid with a different start is still dead", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301));
  const b = service(fx, () => owner("owner-b", 302, { checkout: "/checkout/b" }));
  const granted = a.acquire("npm run build");
  if (granted.state !== "granted") return assert.fail();
  const queued = b.acquire("npm run build");
  if (queued.state !== "queued") return assert.fail();
  fx.starts.delete(301);
  assert.deepEqual(b.poll(queued.lease_id), { lease_id: queued.lease_id, state: "granted" });
  assert.deepEqual(a.poll(granted.lease_id), { lease_id: granted.lease_id, state: "reclaimed" });

  const c = service(fx, () => owner("owner-c", 303, { checkout: "/checkout/c" }));
  const queuedC = c.acquire("npm run build");
  if (queuedC.state !== "queued") return assert.fail("capacity is already held by owner-b's grant");
  fx.starts.set(303, "start-303-reused");
  assert.deepEqual(c.poll(queuedC.lease_id), { lease_id: queuedC.lease_id, state: "reclaimed" });
});

test("F5 S8 a same-identity acquire retry returns the same id, and distinct commands/checkouts hold separate rows", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301), { cap: 10 });
  const first = a.acquire("npm   run   build");
  const retry = a.acquire("npm run build");
  assert.deepEqual(first, retry);
  const distinct = a.acquire("npm run test");
  assert.notEqual(distinct.lease_id, first.lease_id);
});

test("F5 S9 acquire rejects an empty command before sizing or admission", () => {
  const fx = fixture();
  const svc = service(fx, () => owner("owner-a", 301));
  assert.throws(() => svc.acquire("   "), /empty command/i);
  const raw = new DatabaseSync(fx.dbPath);
  try { assert.equal((raw.prepare("SELECT count(*) AS n FROM lease").get() as { n: number }).n, 0); } finally { raw.close(); }
});

test("F5 S9 too-wide and unknown-threshold acquires throw their exact errors and insert no row", () => {
  const fx = fixture();
  const wideReader: HistoryReader = () => [1, 2, 3].map((cpuRatio, id) => ({ id, wallMs: 1, cpuRatio: 4, peakRssBytes: 0 }));
  const wide = service(fx, () => owner("owner-a", 301), { cap: 1, sizeReader: wideReader });
  assert.throws(() => wide.acquire("npm run build"), /^lease wider than capacity$/);
  const raw = new DatabaseSync(fx.dbPath);
  try { assert.equal((raw.prepare("SELECT count(*) AS n FROM lease").get() as { n: number }).n, 0); } finally { raw.close(); }

  const unknownDeps: LeaseDeps = { ...fx.leaseDeps, hostProbe: { ...fx.leaseDeps.hostProbe, cores: () => Number.NaN } };
  const unknown = service(fx, () => owner("owner-b", 302, { checkout: "/checkout/b" }), { cap: undefined, leaseDeps: unknownDeps });
  assert.throws(() => unknown.acquire("npm run build"), /^lease threshold unknown$/);
  const raw2 = new DatabaseSync(fx.dbPath);
  try { assert.equal((raw2.prepare("SELECT count(*) AS n FROM lease").get() as { n: number }).n, 0); } finally { raw2.close(); }
});

test("F5 S10 a queued lease expires before promotion, and the receipt prunes at the seven-day boundary", () => {
  const fx = fixture();
  const a = service(fx, () => owner("owner-a", 301));
  const granted = a.acquire("npm run build");
  if (granted.state !== "granted") return assert.fail();
  const b = service(fx, () => owner("owner-b", 302, { checkout: "/checkout/b" }), { maxWaitS: 5 });
  const queued = b.acquire("npm run build");
  if (queued.state !== "queued") return assert.fail();
  fx.clock.advance(5_001);
  a.release(granted.lease_id);
  assert.deepEqual(b.poll(queued.lease_id), { lease_id: queued.lease_id, state: "expired" });
  fx.clock.advance(7 * 24 * 60 * 60 * 1000 - 1_000);
  assert.deepEqual(b.poll(queued.lease_id), { lease_id: queued.lease_id, state: "expired" });
  fx.clock.advance(2_000);
  assert.throws(() => b.poll(queued.lease_id), /^lease unavailable to this owner$/);
});

test("#235 an owner with priority 1 enqueues at priority 1 and passes an older routine waiter; the default stays 0", () => {
  const fx = fixture();
  const holder = service(fx, () => owner("owner-holder", 301));
  const routine = service(fx, () => owner("owner-routine", 302, { checkout: "/checkout/b" }));
  const queueChild = service(fx, () => owner("owner-queue", 303, { checkout: "/checkout/c", priority: 1 }));
  const held = holder.acquire("npm run build");
  assert.equal(held.state, "granted");
  const older = routine.acquire("npm run build");
  const priority = queueChild.acquire("npm run build");
  if (older.state !== "queued" || priority.state !== "queued") return assert.fail("both waiters must queue");
  const raw = new DatabaseSync(fx.dbPath);
  try {
    const pri = (id: number) => (raw.prepare("SELECT priority FROM lease WHERE id = ?").get(id) as { priority: number }).priority;
    assert.equal(pri(held.lease_id), 0);
    assert.equal(pri(older.lease_id), 0);
    assert.equal(pri(priority.lease_id), 1);
  } finally { raw.close(); }
  assert.equal(priority.lease_position, 1);
  holder.release(held.lease_id);
  assert.equal(queueChild.poll(priority.lease_id).state, "granted");
  assert.equal(routine.poll(older.lease_id).state, "queued");
});
