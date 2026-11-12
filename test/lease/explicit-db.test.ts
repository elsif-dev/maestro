/**
 * Planned API (src/lease/db.ts, v2 explicit lease operations). None of these exist yet; this
 * file's imports fail at load (ESM) until Task 2 lands them, which is expected and does not
 * block test/lease/db.test.ts (that file imports only F1's existing exports).
 *
 *   export const LEASE_UNAVAILABLE = "lease unavailable to this owner";
 *   export const LEASE_ALREADY_GRANTED = "lease already granted; call lease_release";
 *   export const LEASE_IS_QUEUED = "lease is queued; call lease_cancel";
 *   export const LEASE_THRESHOLD_UNKNOWN = "lease threshold unknown";
 *   export const LEASE_WIDER_THAN_CAPACITY = "lease wider than capacity";
 *
 *   export type ExplicitCommand = { kind: "explicit"; command: string };
 *   export type ExplicitAdmitRequest = {
 *     ownerKey: string; checkout: string; command: string; commands: ExplicitCommand[];
 *     width: number; rssBytes: number; priority: number;
 *     runId: string | null; attemptN: number | null;
 *     holder: Holder; proof: string; waitUntil: number | null;
 *   };
 *   export type ExplicitOutcome =
 *     | { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number }
 *     | { ok: "rejected"; reason: "lease wider than capacity" | "lease threshold unknown" };
 *   export function admitExplicit(dbPath: string, deps: LeaseDeps, request: ExplicitAdmitRequest, cap: number | undefined): ExplicitOutcome;
 *
 *   export type ExplicitPollResult =
 *     | { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number }
 *     | { ok: "receipt"; id: number; state: "cancelled" | "released" | "expired" | "reclaimed" }
 *     | { ok: "unavailable" };
 *   export function pollExplicit(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, cap: number | undefined): ExplicitPollResult;
 *
 *   export type ExplicitActionResult =
 *     | { ok: "cancelled" | "released"; id: number }
 *     | { ok: "receipt"; id: number; state: "cancelled" | "released" | "expired" | "reclaimed" }
 *     | { ok: "error"; reason: string } | { ok: "unavailable" };
 *   export function cancelExplicit(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, cap: number | undefined): ExplicitActionResult;
 *   export function releaseExplicit(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, cap: number | undefined): ExplicitActionResult;
 *
 *   export function cleanupOwner(dbPath: string, deps: LeaseDeps, ownerKey: string, cap: number | undefined): { removed: number };
 *
 * `kind='explicit'` rows, `owner_key`, and `command_key` are v2 `lease` table columns; receipts
 * live in `explicit_receipt(lease_id, owner_key, terminal_state, ended_at)`. Both are asserted
 * directly against the raw SQLite file below, alongside the public API's observable outcomes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  admit, admitExplicit, cancelExplicit, cleanupOwner, LEASE_ALREADY_GRANTED, LEASE_IS_QUEUED,
  LEASE_THRESHOLD_UNKNOWN, LEASE_WIDER_THAN_CAPACITY, openLease, poll, pollExplicit, release, releaseExplicit,
  type ExplicitAdmitRequest, type LeaseDeps,
} from "../../src/lease/db.ts";
import { fakeClock } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

function setup() {
  const root = tempDir("maestro-explicit-db-");
  const home = join(root, "home");
  const leaseHome = join(home, ".maestro");
  mkdirSync(leaseHome, { recursive: true, mode: 0o700 });
  const dbPath = join(leaseHome, "leases.db");
  const clock = fakeClock(1_000);
  const starts = new Map([[201, "start-201"], [202, "start-202"], [203, "start-203"], [204, "start-204"]]);
  const deps: LeaseDeps = {
    env: { HOME: home, MAESTRO_HOME: leaseHome },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => starts.get(pid) ?? null,
    bootId: () => "boot-a",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  openLease(dbPath, deps);
  return { root, dbPath, clock, starts, deps };
}

function req(ownerKey: string, pid: number, over: Partial<ExplicitAdmitRequest> = {}): ExplicitAdmitRequest {
  return {
    ownerKey, checkout: "/checkout/a", command: "npm run build",
    commands: [{ kind: "explicit", command: "npm run build" }],
    width: 1, rssBytes: 0, priority: 0, runId: null, attemptN: null,
    holder: { pid, start: `start-${pid}`, bootId: "boot-a" }, proof: `proof-${ownerKey}`, waitUntil: null,
    ...over,
  };
}

function rawDb(path: string): DatabaseSync {
  return new DatabaseSync(path);
}

test("F5 S1 explicit admit grants immediately under capacity and queues with position beyond it", () => {
  const { dbPath, deps } = setup();
  const granted = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  assert.equal(granted.ok, "granted");
  const queued = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  if (queued.ok !== "queued") return assert.fail(`expected queued, got ${JSON.stringify(queued)}`);
  assert.equal(queued.position, 1);
  const raw = rawDb(dbPath);
  try {
    assert.equal((raw.prepare("SELECT count(*) AS n FROM lease WHERE kind='explicit'").get() as { n: number }).n, 2);
  } finally { raw.close(); }
});

test("F5 S2 poll reports queued then granted, and terminal receipts without granting", () => {
  const { dbPath, deps } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail("fixture should grant");
  const b = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  if (b.ok !== "queued") return assert.fail("fixture should queue");
  assert.deepEqual(pollExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "queued", id: b.id, position: 1 });
  assert.deepEqual(releaseExplicit(dbPath, deps, a.id, "owner-a", 1), { ok: "released", id: a.id });
  assert.deepEqual(pollExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "granted", id: b.id });

  const c = admitExplicit(dbPath, deps, req("owner-c", 203, { checkout: "/checkout/c" }), 1);
  if (c.ok !== "queued") return assert.fail("fixture should queue");
  assert.deepEqual(cancelExplicit(dbPath, deps, c.id, "owner-c", 1), { ok: "cancelled", id: c.id });
  assert.deepEqual(pollExplicit(dbPath, deps, c.id, "owner-c", 1), { ok: "receipt", id: c.id, state: "cancelled" });
  // A terminal receipt never grants even once polled repeatedly.
  assert.deepEqual(pollExplicit(dbPath, deps, c.id, "owner-c", 1), { ok: "receipt", id: c.id, state: "cancelled" });
});

test("F5 S3 cancel removes an owned queued row before promotion, retries its receipt, and errors on a grant", () => {
  const { dbPath, deps } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  const b = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  if (b.ok !== "queued") return assert.fail();
  assert.deepEqual(cancelExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "cancelled", id: b.id });
  const raw = rawDb(dbPath);
  try {
    assert.equal((raw.prepare("SELECT count(*) AS n FROM lease WHERE id = ?").get(b.id) as { n: number }).n, 0);
    assert.equal((raw.prepare("SELECT count(*) AS n FROM explicit_receipt WHERE lease_id = ? AND terminal_state = 'cancelled'").get(b.id) as { n: number }).n, 1);
  } finally { raw.close(); }
  assert.deepEqual(cancelExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "receipt", id: b.id, state: "cancelled" });
  assert.deepEqual(cancelExplicit(dbPath, deps, a.id, "owner-a", 1), { ok: "error", reason: LEASE_ALREADY_GRANTED });
});

test("F5 explicit retry promotes an older queued lease after reclaiming a dead holder", () => {
  const { dbPath, deps, starts } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  const b = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  if (b.ok !== "queued") return assert.fail();
  starts.delete(201);
  assert.deepEqual(admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1), { ok: "granted", id: b.id });
});

test("F5 cancel uses the active capacity override while promoting after removal", () => {
  const { dbPath, deps } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  const b = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  const c = admitExplicit(dbPath, deps, req("owner-c", 203, { checkout: "/checkout/c" }), 1);
  if (b.ok !== "queued" || c.ok !== "queued") return assert.fail();
  assert.deepEqual(cancelExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "cancelled", id: b.id });
  assert.deepEqual(pollExplicit(dbPath, deps, c.id, "owner-c", 1), { ok: "queued", id: c.id, position: 1 });
});

test("F5 cleanup uses the active capacity override while promoting after removal", () => {
  const { dbPath, deps } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  const b = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  const c = admitExplicit(dbPath, deps, req("owner-c", 203, { checkout: "/checkout/c" }), 1);
  if (b.ok !== "queued" || c.ok !== "queued") return assert.fail();
  assert.deepEqual(cleanupOwner(dbPath, deps, "owner-b", 1), { removed: 1 });
  assert.deepEqual(pollExplicit(dbPath, deps, c.id, "owner-c", 1), { ok: "queued", id: c.id, position: 1 });
});

test("F5 promotion preserves queue order across prefix and explicit leases", () => {
  const first = setup();
  const holder = admitExplicit(first.dbPath, first.deps, req("owner-a", 201), 1);
  if (holder.ok !== "granted") return assert.fail();
  first.clock.advance(10);
  const raw = rawDb(first.dbPath);
  const prefixId = Number(raw.prepare("INSERT INTO lease (run_id, attempt_n, checkout, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) VALUES ('prefix-waiter', 1, '/checkout/prefix', '[]', 1, 0, 'queued', 0, ?, NULL, 203, 'start-203', 'boot-a', 'prefix-proof', NULL)").run(first.clock.now()).lastInsertRowid);
  raw.close();
  first.clock.advance(10);
  const later = admitExplicit(first.dbPath, first.deps, req("owner-e", 204, { checkout: "/checkout/e" }), 1);
  if (later.ok !== "queued") return assert.fail();
  assert.deepEqual(releaseExplicit(first.dbPath, first.deps, holder.id, "owner-a", 1), { ok: "released", id: holder.id });
  const checkFirst = rawDb(first.dbPath);
  try {
    assert.equal((checkFirst.prepare("SELECT state FROM lease WHERE id=?").get(prefixId) as { state: string }).state, "granted");
    assert.equal((checkFirst.prepare("SELECT state FROM lease WHERE id=?").get(later.id) as { state: string }).state, "queued");
  } finally { checkFirst.close(); }

  const second = setup();
  const prefixHolder = admit(second.dbPath, second.deps, {
    runId: "prefix-holder", attemptN: 1, checkout: "/checkout/a", commands: [{ kind: "test", command: "npm test" }],
    width: 1, rssBytes: 0, priority: 0, holder: { pid: 201, start: "start-201", bootId: "boot-a" }, proof: "prefix-holder-proof", waitUntil: null,
  }, 1);
  if (prefixHolder.ok !== "granted") return assert.fail();
  second.clock.advance(10);
  const earlierExplicit = admitExplicit(second.dbPath, second.deps, req("owner-e", 203), 1);
  if (earlierExplicit.ok !== "queued") return assert.fail();
  second.clock.advance(10);
  const prefixWaiter = admit(second.dbPath, second.deps, {
    runId: "prefix-waiter", attemptN: 1, checkout: "/checkout/p", commands: [{ kind: "test", command: "npm test" }],
    width: 1, rssBytes: 0, priority: 0, holder: { pid: 204, start: "start-204", bootId: "boot-a" }, proof: "prefix-waiter-proof", waitUntil: null,
  }, 1);
  if (prefixWaiter.ok !== "queued") return assert.fail();
  assert.equal(release(second.dbPath, second.deps, "prefix-holder-proof").deleted, true);
  assert.deepEqual(poll(second.dbPath, second.deps, { runId: "prefix-waiter", attemptN: 1 }, 1), { state: "queued", id: prefixWaiter.id, position: 1 });
  assert.deepEqual(pollExplicit(second.dbPath, second.deps, earlierExplicit.id, "owner-e", 1), { ok: "granted", id: earlierExplicit.id });
});

test("F5 S4 release frees capacity for promotion, retries its receipt, and errors on a queued lease", () => {
  const { dbPath, deps } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  const b = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  if (b.ok !== "queued") return assert.fail();
  assert.deepEqual(releaseExplicit(dbPath, deps, a.id, "owner-a", 1), { ok: "released", id: a.id });
  assert.deepEqual(pollExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "granted", id: b.id });
  assert.deepEqual(releaseExplicit(dbPath, deps, a.id, "owner-a", 1), { ok: "receipt", id: a.id, state: "released" });
  assert.deepEqual(releaseExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "released", id: b.id });

  const c = admitExplicit(dbPath, deps, req("owner-c", 203, { checkout: "/checkout/c" }), 1);
  if (c.ok !== "granted") return assert.fail();
  const d = admitExplicit(dbPath, deps, req("owner-d", 204, { checkout: "/checkout/d" }), 1);
  if (d.ok !== "queued") return assert.fail();
  assert.deepEqual(releaseExplicit(dbPath, deps, d.id, "owner-d", 1), { ok: "error", reason: LEASE_IS_QUEUED });
});

test("F5 S5 foreign and unknown ids share the identical unavailable error, including after a receipt exists", () => {
  const { dbPath, deps } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  assert.deepEqual(pollExplicit(dbPath, deps, a.id, "owner-foreign", 1), { ok: "unavailable" });
  assert.deepEqual(cancelExplicit(dbPath, deps, a.id, "owner-foreign", 1), { ok: "unavailable" });
  assert.deepEqual(releaseExplicit(dbPath, deps, a.id, "owner-foreign", 1), { ok: "unavailable" });
  assert.deepEqual(pollExplicit(dbPath, deps, 999999, "owner-a", 1), { ok: "unavailable" });
  assert.deepEqual(cancelExplicit(dbPath, deps, 999999, "owner-a", 1), { ok: "unavailable" });
  assert.deepEqual(releaseExplicit(dbPath, deps, 999999, "owner-a", 1), { ok: "unavailable" });
  assert.deepEqual(releaseExplicit(dbPath, deps, a.id, "owner-a", 1), { ok: "released", id: a.id });
  assert.deepEqual(pollExplicit(dbPath, deps, a.id, "owner-foreign", 1), { ok: "unavailable" });
});

test("F5 S6 a dead holder is reclaimed; a reused pid with a different start token is still dead", () => {
  const { dbPath, deps, starts } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  const b = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 1);
  if (b.ok !== "queued") return assert.fail();
  starts.delete(201);
  assert.deepEqual(pollExplicit(dbPath, deps, b.id, "owner-b", 1), { ok: "granted", id: b.id });
  const raw = rawDb(dbPath);
  try {
    assert.equal((raw.prepare("SELECT count(*) AS n FROM explicit_receipt WHERE lease_id = ? AND terminal_state = 'reclaimed'").get(a.id) as { n: number }).n, 1);
  } finally { raw.close(); }
  assert.deepEqual(pollExplicit(dbPath, deps, a.id, "owner-a", 1), { ok: "receipt", id: a.id, state: "reclaimed" });

  const c = admitExplicit(dbPath, deps, req("owner-c", 203, { checkout: "/checkout/c" }), 1);
  if (c.ok !== "queued") return assert.fail("capacity is already held by owner-b's grant");
  starts.set(203, "start-203-reused");
  assert.deepEqual(pollExplicit(dbPath, deps, c.id, "owner-c", 1), { ok: "receipt", id: c.id, state: "reclaimed" });
});

test("F5 S8 a same-identity retry returns the same active row; distinct identities hold separate rows", () => {
  const { dbPath, deps } = setup();
  const first = admitExplicit(dbPath, deps, req("owner-a", 201), 10);
  const retry = admitExplicit(dbPath, deps, req("owner-a", 201), 10);
  assert.deepEqual(first, retry);
  const raw = rawDb(dbPath);
  try {
    assert.equal((raw.prepare("SELECT count(*) AS n FROM lease WHERE kind='explicit' AND owner_key='owner-a'").get() as { n: number }).n, 1);
  } finally { raw.close(); }

  const distinctCommand = admitExplicit(dbPath, deps, req("owner-a", 201, { command: "npm run test", commands: [{ kind: "explicit", command: "npm run test" }] }), 10);
  if (!("id" in distinctCommand) || !("id" in first)) return assert.fail();
  assert.notEqual(distinctCommand.id, first.id);
  const distinctCheckout = admitExplicit(dbPath, deps, req("owner-a", 201, { checkout: "/checkout/other" }), 10);
  if (!("id" in distinctCheckout)) return assert.fail();
  assert.notEqual(distinctCheckout.id, first.id);

  const raw2 = rawDb(dbPath);
  try {
    assert.equal((raw2.prepare("SELECT count(*) AS n FROM lease WHERE kind='explicit' AND owner_key='owner-a'").get() as { n: number }).n, 3);
  } finally { raw2.close(); }
});

test("F5 S9 too-wide requests and an unknown effective threshold return their exact errors and insert no row", () => {
  const { dbPath, deps: baseDeps } = setup();
  const tooWide = admitExplicit(dbPath, baseDeps, req("owner-a", 201, { width: 4 }), 1);
  assert.deepEqual(tooWide, { ok: "rejected", reason: LEASE_WIDER_THAN_CAPACITY });
  const raw = rawDb(dbPath);
  try { assert.equal((raw.prepare("SELECT count(*) AS n FROM lease").get() as { n: number }).n, 0); } finally { raw.close(); }

  const unknownDeps: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, cores: () => Number.NaN } };
  const unknownThreshold = admitExplicit(dbPath, unknownDeps, req("owner-b", 202), undefined);
  assert.deepEqual(unknownThreshold, { ok: "rejected", reason: LEASE_THRESHOLD_UNKNOWN });
  const raw2 = rawDb(dbPath);
  try { assert.equal((raw2.prepare("SELECT count(*) AS n FROM lease").get() as { n: number }).n, 0); } finally { raw2.close(); }
});

test("F5 S10 a queued explicit row expires before promotion, and its receipt prunes at the seven-day boundary", () => {
  const { dbPath, deps: baseDeps, clock } = setup();
  const a = admitExplicit(dbPath, baseDeps, req("owner-a", 201), 1);
  if (a.ok !== "granted") return assert.fail();
  const waitUntil = clock.now() + 5_000;
  const b = admitExplicit(dbPath, baseDeps, req("owner-b", 202, { checkout: "/checkout/b", waitUntil }), 1);
  if (b.ok !== "queued") return assert.fail();
  clock.advance(5_001);
  // A's release would otherwise free capacity, but B's deadline has already passed.
  assert.deepEqual(releaseExplicit(dbPath, baseDeps, a.id, "owner-a", 1), { ok: "released", id: a.id });
  assert.deepEqual(pollExplicit(dbPath, baseDeps, b.id, "owner-b", 1), { ok: "receipt", id: b.id, state: "expired" });
  const raw = rawDb(dbPath);
  try {
    assert.equal((raw.prepare("SELECT count(*) AS n FROM explicit_receipt WHERE lease_id = ? AND terminal_state = 'expired'").get(b.id) as { n: number }).n, 1);
  } finally { raw.close(); }

  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
  clock.advance(SEVEN_DAYS_MS - 1_000);
  assert.deepEqual(pollExplicit(dbPath, baseDeps, b.id, "owner-b", 1), { ok: "receipt", id: b.id, state: "expired" });
  clock.advance(2_000);
  assert.deepEqual(pollExplicit(dbPath, baseDeps, b.id, "owner-b", 1), { ok: "unavailable" });
});

test("F5 server close cleanup: cleanupOwner removes only that owner's active rows, leaving receipts and other owners", () => {
  const { dbPath, deps } = setup();
  const a = admitExplicit(dbPath, deps, req("owner-a", 201), 10);
  if (a.ok !== "granted") return assert.fail();
  const other = admitExplicit(dbPath, deps, req("owner-b", 202, { checkout: "/checkout/b" }), 10);
  if (other.ok !== "granted") return assert.fail();
  assert.deepEqual(cleanupOwner(dbPath, deps, "owner-a", 10), { removed: 1 });
  assert.deepEqual(pollExplicit(dbPath, deps, a.id, "owner-a", 10), { ok: "unavailable" });
  assert.deepEqual(pollExplicit(dbPath, deps, other.id, "owner-b", 10), { ok: "granted", id: other.id });
});

test("F5 prefix rows never gain receipts or explicit expiry during explicit transactions", () => {
  const { dbPath, deps } = setup();
  const raw = rawDb(dbPath);
  try {
    raw.exec("BEGIN IMMEDIATE");
    raw.prepare(
      "INSERT INTO lease (kind, run_id, attempt_n, checkout, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) VALUES ('prefix', 'prefix-run', 1, '/checkout/prefix', '[{\"kind\":\"test\",\"command\":\"npm test\"}]', 1, 0, 'queued', 0, 1000, NULL, 201, 'start-201', 'boot-a', 'proof-prefix-run', 1001)",
    ).run();
    raw.exec("COMMIT");
  } finally { raw.close(); }
  // Advance well past the prefix row's own wait_until; explicit admission must never touch it.
  const laterDeps: LeaseDeps = { ...deps, now: () => 10_000 };
  const queued = admitExplicit(dbPath, laterDeps, req("owner-a", 202), 1);
  assert.equal(queued.ok === "granted" || queued.ok === "queued", true);
  const raw2 = rawDb(dbPath);
  try {
    assert.equal((raw2.prepare("SELECT state FROM lease WHERE run_id = 'prefix-run'").get() as { state: string }).state, "granted");
    assert.equal((raw2.prepare("SELECT count(*) AS n FROM explicit_receipt WHERE lease_id = (SELECT id FROM lease WHERE run_id = 'prefix-run')").get() as { n: number }).n, 0);
  } finally { raw2.close(); }
});

test("F5 explicit rows require run_id and attempt_n to be both null or both present", () => {
  const { dbPath } = setup();
  const raw = rawDb(dbPath);
  try {
    assert.throws(() => raw.prepare("INSERT INTO lease (kind, owner_key, run_id, attempt_n, checkout, command_key, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) VALUES ('explicit', 'owner', 'run-only', NULL, '/checkout', 'cmd', '[]', 1, 0, 'granted', 0, 1000, 1000, 201, 'start-201', 'boot-a', 'proof', NULL)").run(), /CHECK constraint failed/);
    assert.throws(() => raw.prepare("INSERT INTO lease (kind, owner_key, run_id, attempt_n, checkout, command_key, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) VALUES ('explicit', 'owner', NULL, 1, '/checkout', 'cmd', '[]', 1, 0, 'granted', 0, 1000, 1000, 201, 'start-201', 'boot-a', 'proof', NULL)").run(), /CHECK constraint failed/);
  } finally { raw.close(); }
});
