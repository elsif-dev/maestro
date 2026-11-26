import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { admit, adopt, admitExplicit, openLease, poll, readLeaseSummary, readPrefixRow, release, type LeaseDeps } from "../../src/lease/db.ts";
import { parseDarwinMounts } from "../../src/runner/procs.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { fakeClock } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

const mounts = "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n";

function setup() {
  const root = tempDir("maestro-lease-");
  const home = join(root, "home");
  const leaseHome = join(home, ".maestro");
  mkdirSync(leaseHome, { recursive: true, mode: 0o700 });
  const dbPath = join(leaseHome, "leases.db");
  const clock = fakeClock(1_000);
  const starts = new Map([[101, "start-101"], [102, "start-102"], [103, "start-103"], [104, "start-104"]]);
  const deps: LeaseDeps = {
    env: { HOME: home, MAESTRO_HOME: leaseHome },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => starts.get(pid) ?? null,
    bootId: () => "boot-a",
    readMounts: () => mounts,
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  return { root, leaseHome, dbPath, clock, starts, deps };
}

function request(runId: string, pid: number, over: Partial<Parameters<typeof admit>[2]> = {}): Parameters<typeof admit>[2] {
  return {
    runId, attemptN: 1, checkout: `/checkout/${runId}`, commands: [{ kind: "test", command: "npm test" }],
    width: 1, rssBytes: 0, priority: 0, holder: { pid, start: `start-${pid}`, bootId: "boot-a" },
    proof: `proof-${runId}`, waitUntil: null, ...over,
  };
}

function rawDb(path: string): DatabaseSync {
  return new DatabaseSync(path);
}

function leasePriority(path: string, runId: string): number | undefined {
  const db = rawDb(path);
  try {
    const row = db.prepare("SELECT priority FROM lease WHERE run_id = ? AND kind = 'prefix'").get(runId) as { priority: number } | undefined;
    return row?.priority;
  } finally {
    db.close();
  }
}

function leaseBypassCount(path: string, runId: string): number {
  const db = rawDb(path);
  try {
    const row = db.prepare("SELECT bypass_count FROM lease WHERE run_id = ? AND kind = 'prefix'").get(runId) as { bypass_count: number } | undefined;
    return Number(row?.bypass_count ?? -1);
  } finally {
    db.close();
  }
}

test("F4 S3 priority waiter passes older and newer routine waiters", () => {
  const { dbPath, deps, clock } = setup();
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("holder", 101), 1).ok, "granted");

  assert.equal(admit(dbPath, deps, request("older-routine", 102), 1).ok, "queued");
  clock.advance(1);
  assert.equal(admit(dbPath, deps, request("priority", 103, { priority: 1 }), 1).ok, "queued");
  clock.advance(1);
  assert.equal(admit(dbPath, deps, request("newer-routine", 102), 1).ok, "queued");

  assert.equal(release(dbPath, deps, "proof-holder").deleted, true);
  assert.equal(poll(dbPath, deps, { runId: "older-routine", attemptN: 1 }, 1).state, "queued");
  assert.equal(readPrefixRow(dbPath, deps, "priority", 1)?.state, "granted");
  assert.equal(readPrefixRow(dbPath, deps, "older-routine", 1)?.state, "queued");
  assert.equal(readPrefixRow(dbPath, deps, "newer-routine", 1)?.state, "queued");
  assert.equal(leasePriority(dbPath, "priority"), 1);
});

test("F4 S4 equal-priority FIFO and non-fitting priority head blocks later rows", () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("holder", 101), 1).ok, "granted");
  assert.equal(admit(dbPath, deps, request("fifo-first", 102, { priority: 1 }), 1).ok, "queued");
  assert.equal(admit(dbPath, deps, request("fifo-second", 103, { priority: 1 }), 1).ok, "queued");
  assert.equal(release(dbPath, deps, "proof-holder").deleted, true);
  poll(dbPath, deps, { runId: "fifo-second", attemptN: 1 }, 1);
  assert.equal(readPrefixRow(dbPath, deps, "fifo-first", 1)?.state, "granted");
  assert.equal(readPrefixRow(dbPath, deps, "fifo-second", 1)?.state, "queued");

  const blockedBase = setup();
  const blockedDeps: LeaseDeps = {
    ...blockedBase.deps,
    hostProbe: { ...blockedBase.deps.hostProbe, load1: () => 2 },
  };
  openLease(blockedBase.dbPath, blockedDeps);
  assert.equal(admit(blockedBase.dbPath, blockedDeps, request("blocked-holder", 101), 3).ok, "granted");
  assert.equal(admit(blockedBase.dbPath, blockedDeps, request("priority-head", 102, { priority: 1, width: 2 }), 3).ok, "queued");
  // T296 S9: the narrow row advertises a short known duration, so packing grants it around the
  // non-fitting priority head instead of blocking strictly FIFO behind it.
  assert.equal(admit(blockedBase.dbPath, blockedDeps, request("narrow-routine", 103, { estDurationMs: 1_000 }), 3).ok, "queued");
  assert.equal(release(blockedBase.dbPath, blockedDeps, "proof-blocked-holder").deleted, true);
  poll(blockedBase.dbPath, blockedDeps, { runId: "narrow-routine", attemptN: 1 }, 3);
  assert.equal(readPrefixRow(blockedBase.dbPath, blockedDeps, "priority-head", 1)?.state, "queued");
  assert.equal(readPrefixRow(blockedBase.dbPath, blockedDeps, "narrow-routine", 1)?.state, "granted");
  assert.equal(leaseBypassCount(blockedBase.dbPath, "priority-head"), 1, "the blocked head was bypassed exactly once by packing");
});

test("F4 S5 repeated priority admissions do not age routine waiters", () => {
  const { dbPath, deps: baseDeps, clock } = setup();
  let tick = 0;
  const deps: LeaseDeps = { ...baseDeps, now: () => clock.now() + tick++ };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("holder", 101, { width: 3 }), 3).ok, "granted");
  assert.equal(admit(dbPath, deps, request("routine", 102), 3).ok, "queued");

  const priorityRuns = ["priority-1", "priority-2", "priority-3"];
  for (const runId of priorityRuns) {
    clock.advance(60_000);
    assert.equal(admit(dbPath, deps, request(runId, 103, { priority: 1 }), 3).ok, "queued");
  }

  assert.equal(release(dbPath, deps, "proof-holder").deleted, true);
  poll(dbPath, deps, { runId: "routine", attemptN: 1 }, 3);
  for (const runId of priorityRuns) assert.equal(readPrefixRow(dbPath, deps, runId, 1)?.state, "granted");
  assert.equal(readPrefixRow(dbPath, deps, "routine", 1)?.state, "queued");
  const db = rawDb(dbPath);
  try {
    const granted = db.prepare("SELECT run_id FROM lease WHERE state = 'granted' AND priority = 1 ORDER BY granted_at ASC").all() as Array<{ run_id: string }>;
    assert.deepEqual(granted.map((row) => row.run_id), priorityRuns);
  } finally {
    db.close();
  }
});

test("F1 S1 initializes a separate versioned lease store at major 1 minor 3", () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const db = rawDb(dbPath);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  assert.equal((db.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 3);
  assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='lease'").get() as { n: number }).n, 1);
  assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get() as { n: number }).n, 0);
  db.close();
});

test("F1 S2 rejects unsupported and incomplete stores without changing bytes", () => {
  const { dbPath, deps, root } = setup();
  const newer = join(root, "newer.db");
  let db = rawDb(newer);
  db.exec("PRAGMA user_version = 3");
  db.close();
  const before = readFileSync(newer);
  assert.throws(() => openLease(newer, deps), /has format version 3, newer than supported version 1/);
  assert.deepEqual(readFileSync(newer), before);

  const partial = join(root, "partial.db");
  db = rawDb(partial);
  db.exec("CREATE TABLE lease (id INTEGER)");
  db.close();
  assert.throws(() => openLease(partial, deps), /incomplete version-0 format/i);

  assert.throws(() => openLease(join(root, "network.db"), { ...deps, readMounts: () => "server:/x /tmp nfs rw 0 0\n" }), /non-local or unverified filesystem \(nfs\)/);
  for (const type of ["smbfs", "afpfs", "webdav", "macfuse"]) {
    assert.throws(() => openLease(join(root, `${type}.db`), { ...deps, readMounts: () => `server:/x /tmp ${type} rw 0 0\n` }), new RegExp(`non-local or unverified filesystem \\(${type}\\)`));
  }
  const darwinMounts = parseDarwinMounts("/dev/disk3s1s1 on / (apfs, sealed, local, read-only)\n//user@server/share on /Volumes/my share (smbfs, nodev, nosuid)");
  assert.ok(darwinMounts?.includes("/Volumes/my\\040share smbfs"));
  openLease(join(root, "local-apfs.db"), { ...deps, readMounts: () => darwinMounts });
  assert.throws(() => openLease(join(root, "unknown.db"), { ...deps, readMounts: () => null }), /non-local or unverified filesystem \(unknown\)/);
});

test("F1 S3 enforces private directory, database, and sidecar modes", () => {
  const { dbPath, leaseHome, deps } = setup();
  chmodSync(leaseHome, 0o755);
  writeFileSync(dbPath, "", { mode: 0o644 });
  chmodSync(dbPath, 0o644);
  openLease(dbPath, deps);
  assert.equal(statSync(leaseHome).mode & 0o777, 0o700);
  assert.equal(statSync(dbPath).mode & 0o777, 0o600);
  const keepSidecars = rawDb(dbPath);
  try {
    keepSidecars.exec("PRAGMA journal_mode = WAL");
    keepSidecars.prepare("SELECT name FROM sqlite_master").all();
    admit(dbPath, deps, request("mode", 101), 1);
    for (const suffix of ["", "-wal", "-shm"]) {
      const path = dbPath + suffix;
      assert.ok(existsSync(path), `${path} exists`);
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
  } finally {
    keepSidecars.close();
  }
});

test("F1 S4 reclaims stale holders and skips a dead queue head", () => {
  const { dbPath, deps, starts, root } = setup();
  openLease(dbPath, deps);
  const holder = admit(dbPath, deps, request("holder", 101), 1);
  assert.equal(holder.ok, "granted");
  if (holder.ok !== "granted") assert.fail("holder fixture should be granted");
  const holderRow = readPrefixRow(dbPath, deps, "holder", 1);
  assert.ok(holderRow);
  assert.equal(typeof holderRow.proof, "string");
  assert.deepEqual(holderRow, {
    id: holder.id,
    state: "granted",
    holderPid: 101,
    holderStart: "start-101",
    bootId: "boot-a",
    proof: "proof-holder",
    waitUntil: null,
  });
  assert.equal(admit(dbPath, deps, request("dead-head", 102), 1).ok, "queued");
  assert.equal(admit(dbPath, deps, request("live-next", 103), 1).ok, "queued");
  starts.set(101, "reused-pid-start");
  starts.delete(102);
  const promoted = poll(dbPath, deps, { runId: "live-next", attemptN: 1 }, 1);
  assert.deepEqual(promoted, { state: "granted", id: readPrefixRow(dbPath, deps, "live-next", 1)?.id });
  assert.equal(readPrefixRow(dbPath, deps, "dead-head", 1), undefined);

  starts.set(105, "start-105");
  starts.set(106, "start-106");
  const bootDbPath = join(root, "boot-leases.db");
  openLease(bootDbPath, deps);
  assert.equal(admit(bootDbPath, deps, request("old-boot-holder", 105), 1).ok, "granted");
  assert.equal(admit(bootDbPath, deps, request("new-boot-waiter", 106, {
    holder: { pid: 106, start: "start-106", bootId: "boot-b" },
  }), 1).ok, "queued");
  const changedBoot = { ...deps, bootId: () => "boot-b" };
  assert.deepEqual(poll(bootDbPath, changedBoot, { runId: "new-boot-waiter", attemptN: 1 }, 1), {
    state: "granted",
    id: readPrefixRow(bootDbPath, changedBoot, "new-boot-waiter", 1)?.id,
  });
  assert.equal(readPrefixRow(bootDbPath, changedBoot, "old-boot-holder", 1), undefined);

  starts.set(107, "start-107");
  starts.set(108, "start-108");
  const adopted = admit(dbPath, deps, request("adopted", 107), undefined);
  if (adopted.ok !== "granted") assert.fail("adoption fixture should be granted");
  const adoptedRow = readPrefixRow(dbPath, deps, "adopted", 1);
  assert.ok(adoptedRow);
  assert.equal(adopt(dbPath, deps, adopted.id, "proof-adopted", 108).updated, true);
  assert.equal(readPrefixRow(dbPath, deps, "adopted", 1)?.holderPid, 108);
  const nullStart = { ...deps, procStart: (pid: number) => pid === 109 ? null : deps.procStart(pid) };
  assert.deepEqual(adopt(dbPath, nullStart, adopted.id, "proof-adopted", 109), { updated: false });
  assert.equal(readPrefixRow(dbPath, deps, "adopted", 1)?.holderPid, 108);
});

test("F1 S5 serializes capacity-one admissions and leaves unset capacity unlimited", () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const first = admit(dbPath, deps, request("one", 101), 1);
  const second = admit(dbPath, deps, request("two", 102), 1);
  assert.deepEqual([first.ok, second.ok].sort(), ["granted", "queued"].sort());
  assert.equal(admit(dbPath, deps, request("unlimited-a", 101), undefined).ok, "granted");
  assert.equal(admit(dbPath, deps, request("unlimited-b", 102), undefined).ok, "granted");
});

test("F1 S8 preserves FIFO and rejects a request wider than capacity", () => {
  const { dbPath, deps: baseDeps } = setup();
  const deps: LeaseDeps = {
    ...baseDeps,
    hostProbe: { ...baseDeps.hostProbe, load1: () => 2 },
  };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("holder", 101), 3).ok, "granted");
  assert.equal(admit(dbPath, deps, request("wide-head", 102, { width: 2 }), 3).ok, "queued");
  assert.equal(admit(dbPath, deps, request("blocked", 103), 3).ok, "queued");
  const rejected = admit(dbPath, deps, request("too-wide", 103, { width: 4 }), 3);
  assert.deepEqual(rejected, { ok: "rejected", reason: "lease wider than capacity" });
  assert.equal(readPrefixRow(dbPath, deps, "too-wide", 1), undefined);
  assert.equal(readPrefixRow(dbPath, deps, "wide-head", 1)?.state, "queued");
  assert.equal(readPrefixRow(dbPath, deps, "blocked", 1)?.state, "queued");
});

test("F2 S1 grants when max(load, reserved) plus request fits automatic capacity", () => {
  const grantedFixture = setup();
  grantedFixture.deps.hostProbe = { ...grantedFixture.deps.hostProbe, load1: () => 10 };
  openLease(grantedFixture.dbPath, grantedFixture.deps);
  assert.equal(admit(grantedFixture.dbPath, grantedFixture.deps, request("reserved-eight", 101, { width: 8 }), undefined).ok, "granted");
  const grant = admit(grantedFixture.dbPath, grantedFixture.deps, request("binding-grant", 102, { width: 4 }), undefined);
  assert.equal(grant.ok, "granted");
});

test("F2 S2 queues when reserved width is the binding capacity constraint", () => {
  const queuedFixture = setup();
  queuedFixture.deps.hostProbe = { ...queuedFixture.deps.hostProbe, load1: () => 10 };
  openLease(queuedFixture.dbPath, queuedFixture.deps);
  assert.equal(admit(queuedFixture.dbPath, queuedFixture.deps, request("reserve-a", 101, { width: 9 }), undefined).ok, "granted");
  assert.equal(admit(queuedFixture.dbPath, queuedFixture.deps, request("reserve-b", 102, { width: 9 }), undefined).ok, "granted");
  const denied = admit(queuedFixture.dbPath, queuedFixture.deps, request("binding-queue", 103, { width: 4 }), undefined);
  assert.equal(denied.ok, "queued");
});

test("F2 S3 queues below RSS and grants at the memory boundary", () => {
  const { dbPath, deps: baseDeps } = setup();
  const deps: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, freeMemBytes: () => 99 } };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("memory-low", 101, { rssBytes: 100 }), 24).ok, "queued");
  assert.equal(readPrefixRow(dbPath, deps, "memory-low", 1)?.state, "queued");
  deps.hostProbe = { ...deps.hostProbe, freeMemBytes: () => 100 };
  assert.equal(admit(dbPath, deps, request("memory-equal", 102, { rssBytes: 100 }), 24).ok, "granted");
});

test("F2 S4 reclaim happens before the reservation snapshot", () => {
  const { dbPath, deps: baseDeps, starts } = setup();
  const deps: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, load1: () => 0 } };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("dead-wide", 101, { width: 8 }), 10).ok, "granted");
  assert.equal(admit(dbPath, deps, request("live-four", 102, { width: 4 }), 10).ok, "queued");
  assert.equal(admit(dbPath, deps, request("queued-four", 103, { width: 4 }), 10).ok, "queued");
  starts.delete(101);
  const candidate = admit(dbPath, deps, request("candidate-four", 102, { width: 4 }), 10);
  assert.equal(candidate.ok, "queued");
  assert.equal(readPrefixRow(dbPath, deps, "dead-wide", 1), undefined);
  assert.equal(readPrefixRow(dbPath, deps, "queued-four", 1)?.state, "granted");
  assert.equal(readPrefixRow(dbPath, deps, "candidate-four", 1)?.state, "queued");
});

test("F2 S5 promotion counts each promoted row before testing the next head", () => {
  const { dbPath, deps: baseDeps } = setup();
  const deps: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, load1: () => 0 } };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("holder", 101), 4).ok, "granted");
  deps.hostProbe = { ...deps.hostProbe, load1: () => 4 };
  assert.equal(admit(dbPath, deps, request("first-head", 102, { width: 2 }), 4).ok, "queued");
  assert.equal(admit(dbPath, deps, request("second-head", 103, { width: 2 }), 4).ok, "queued");
  assert.equal(admit(dbPath, deps, request("candidate", 104), 4).ok, "queued");
  deps.hostProbe = { ...deps.hostProbe, load1: () => 0 };
  assert.deepEqual(poll(dbPath, deps, { runId: "candidate", attemptN: 1 }, 4), { state: "queued", id: readPrefixRow(dbPath, deps, "candidate", 1)?.id, position: 2 });
  assert.equal(readPrefixRow(dbPath, deps, "first-head", 1)?.state, "granted");
  assert.equal(readPrefixRow(dbPath, deps, "second-head", 1)?.state, "queued");
});

test("F2 S6 admit applies the explicit capacity override", () => {
  const { dbPath, deps } = setup();
  deps.hostProbe = { ...deps.hostProbe, load1: () => 10, cores: () => 2 };
  openLease(dbPath, deps);
  const first = admit(dbPath, deps, request("reserved-eight", 101, { width: 8 }), 24);
  assert.equal(first.ok, "granted");
  const result = admit(dbPath, deps, request("override-binding", 102, { width: 4 }), 24);
  assert.equal(result.ok, "granted");
});

test("F2 S8 rejects requests wider than override or automatic capacity before insert", () => {
  const { dbPath, deps: baseDeps } = setup();
  openLease(dbPath, baseDeps);
  assert.deepEqual(admit(dbPath, baseDeps, request("too-wide-override", 101, { width: 2 }), 1), { ok: "rejected", reason: "lease wider than capacity" });
  assert.equal(readPrefixRow(dbPath, baseDeps, "too-wide-override", 1), undefined);
  const oneCore: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, cores: () => 1 } };
  assert.deepEqual(admit(dbPath, oneCore, request("too-wide-auto", 102), undefined), { ok: "rejected", reason: "lease wider than capacity" });
  assert.equal(readPrefixRow(dbPath, oneCore, "too-wide-auto", 1), undefined);
});

test("F2 S12 queues with unknown cores without an override and uses a valid override", () => {
  const { dbPath, deps: baseDeps } = setup();
  const deps: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, cores: () => Number.NaN } };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("unknown-capacity", 101), undefined).ok, "queued");
  assert.equal(admit(dbPath, deps, request("override-valid", 102), 24).ok, "granted");
});

test("F2 S13 probe failures and invalid readings do not abort admission", () => {
  for (const [name, hostProbe, rssBytes, expected] of [
    ["throw-load", { load1: () => { throw new Error("probe failed"); }, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 }, 0, "granted"],
    ["nan-load", { load1: () => Number.NaN, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 }, 0, "granted"],
    ["inf-memory", { load1: () => 0, freeMemBytes: () => Number.POSITIVE_INFINITY, cores: () => 24 }, 100, "queued"],
    ["negative-cores", { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => -1 }, 0, "granted"],
  ] as const) {
    const { dbPath, deps: baseDeps } = setup();
    openLease(dbPath, baseDeps);
    if (expected === "queued") {
      assert.equal(admit(dbPath, baseDeps, request(`${name}-holder`, 101), 24).ok, "granted");
    }
    const result = admit(dbPath, { ...baseDeps, hostProbe }, request(name, 102, { rssBytes }), 24);
    assert.equal(result.ok, expected, name);
  }
  for (const [name, freeMemBytes] of [
    ["throw-memory", () => { throw new Error("probe failed"); }],
    ["negative-memory", () => -1],
  ] as const) {
    const { dbPath, deps: baseDeps } = setup();
    openLease(dbPath, baseDeps);
    const probeDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, freeMemBytes } };
    assert.equal(admit(dbPath, probeDeps, request(`${name}-holder`, 101), 24).ok, "granted");
    assert.equal(admit(dbPath, probeDeps, request(name, 102, { rssBytes: 100 }), 24).ok, "queued", name);
  }
  const { dbPath, deps: baseDeps } = setup();
  openLease(dbPath, baseDeps);
  const invalid: LeaseDeps["hostProbe"] = {
    load1: () => { throw new Error("probe failed"); },
    freeMemBytes: () => Number.NaN,
    cores: () => Number.NaN,
  };
  assert.equal(admit(dbPath, { ...baseDeps, hostProbe: invalid }, request("unknown-core", 103), undefined).ok, "queued");
});

test("F2 S14 lease transactions use only the injected HostProbe", () => {
  const { dbPath, deps } = setup();
  let reads = 0;
  deps.hostProbe = {
    load1: () => { reads++; return 0; },
    freeMemBytes: () => { reads++; return 8 * 1024 ** 3; },
    cores: () => { reads++; return 24; },
  };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("injected-only", 101), undefined).ok, "granted");
  assert.ok(reads > 0);
});

test("F5 S7 adds minor-3 lease shape at user_version 1, preserving v1 prefix behavior and failing closed on newer majors", () => {
  const { dbPath, deps, root } = setup();
  // Build a real v1 database by hand, using the exact v1 schema (before any F5 code runs).
  const seed = rawDb(dbPath);
  seed.exec(`CREATE TABLE lease (
 id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, attempt_n INTEGER NOT NULL, checkout TEXT NOT NULL,
 commands TEXT NOT NULL, width INTEGER NOT NULL, rss_bytes INTEGER NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('queued', 'granted')), priority INTEGER NOT NULL DEFAULT 0,
 kind TEXT NOT NULL DEFAULT 'prefix', enqueued_at INTEGER NOT NULL, granted_at INTEGER,
 holder_pid INTEGER NOT NULL, holder_start TEXT NOT NULL, boot_id TEXT NOT NULL, proof TEXT NOT NULL,
 wait_until INTEGER, UNIQUE (run_id, attempt_n, kind)
) STRICT`);
  seed.exec("PRAGMA user_version = 1");
  const insertedGranted = seed.prepare(
    "INSERT INTO lease (run_id, attempt_n, checkout, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) VALUES ('v1-granted', 1, '/checkout/v1-granted', '[{\"kind\":\"test\",\"command\":\"npm test\"}]', 1, 0, 'granted', 0, 1000, 1000, 101, 'start-101', 'boot-a', 'proof-v1-granted', NULL)",
  ).run();
  const grantedId = Number(insertedGranted.lastInsertRowid);
  const insertedQueued = seed.prepare(
    "INSERT INTO lease (run_id, attempt_n, checkout, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) VALUES ('v1-queued', 1, '/checkout/v1-queued', '[{\"kind\":\"test\",\"command\":\"npm test\"}]', 1, 0, 'queued', 0, 1001, NULL, 102, 'start-102', 'boot-a', 'proof-v1-queued', NULL)",
  ).run();
  const queuedId = Number(insertedQueued.lastInsertRowid);
  seed.close();

  // Opening with the new code adds the explicit shape without advancing the major version.
  openLease(dbPath, deps);
  const upgraded = rawDb(dbPath);
  try {
    assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    assert.equal((upgraded.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 3);
    const rows = upgraded.prepare("SELECT id, run_id, kind, state FROM lease ORDER BY id").all() as Array<{ id: number; run_id: string; kind: string; state: string }>;
    assert.deepEqual(rows.map((r) => [r.id, r.run_id, r.kind, r.state]), [
      [grantedId, "v1-granted", "prefix", "granted"],
      [queuedId, "v1-queued", "prefix", "queued"],
    ]);
    assert.equal((upgraded.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='explicit_receipt'").get() as { n: number }).n, 1);
  } finally { upgraded.close(); }

  // Prefix admission/release/poll behavior is unchanged post-migration.
  assert.equal(release(dbPath, deps, "proof-v1-granted").deleted, true);
  assert.deepEqual(poll(dbPath, deps, { runId: "v1-queued", attemptN: 1 }, 1), { state: "granted", id: queuedId });
  assert.equal(admit(dbPath, deps, request("post-migration", 103), 1).ok, "queued");

  // A fresh database is created directly with major version 1 and minor revision 3.
  const freshPath = join(root, "fresh-v1.db");
  openLease(freshPath, deps);
  const fresh = rawDb(freshPath);
  try {
    assert.equal((fresh.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    assert.equal((fresh.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 3);
    assert.equal((fresh.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='explicit_receipt'").get() as { n: number }).n, 1);
  } finally { fresh.close(); }

  // A newer-than-supported format still fails closed before any write pragma.
  const newer = join(root, "newer-v3.db");
  const newerDb = rawDb(newer);
  newerDb.exec("PRAGMA user_version = 3");
  newerDb.close();
  const before = readFileSync(newer);
  assert.throws(() => openLease(newer, deps), /has format version 3, newer than supported version 1/);
  assert.deepEqual(readFileSync(newer), before);
});

test("F10 S11 opening the checkout database's bypass_events migration does not change a separate leases.db's major/minor version", () => {
  const { dbPath, deps, root } = setup();
  openLease(dbPath, deps);
  const before = new DatabaseSync(dbPath);
  try {
    assert.equal((before.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    assert.equal((before.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 3);
  } finally { before.close(); }

  // Opening and migrating a checkout database (src/store/sqlite.ts), which applies F10's
  // bypass_events migration, is an entirely separate file and code path from leases.db
  // (src/lease/db.ts); this asserts that migration leaves the latter's version untouched.
  const checkoutStore = openStore(join(root, "maestro.db"));
  checkoutStore.close();

  const after = new DatabaseSync(dbPath);
  try {
    assert.equal((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    assert.equal((after.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 3);
  } finally { after.close(); }
});

test("F1 S10 busy retry retries the whole operation through its five-second budget", () => {
  const { dbPath, deps: baseDeps } = setup();
  let now = 1_000;
  const observed: number[] = [];
  const deps: LeaseDeps = {
    ...baseDeps,
    now: () => {
      now += 250;
      observed.push(now);
      return now;
    },
  };
  openLease(dbPath, deps);
  const blocker = rawDb(dbPath);
  blocker.exec("BEGIN IMMEDIATE");
  const startedAt = now;
  try {
    assert.throws(() => admit(dbPath, deps, request("busy", 101), 1), /remained busy beyond the 5s retry budget/i);
    assert.ok(observed.length > 1, "busy retry should consult injected time repeatedly");
    assert.ok(observed.at(-1)! - startedAt >= 5_000, "retry should stop after the injected five-second budget");
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
  }
  assert.equal(readPrefixRow(dbPath, deps, "busy", 1), undefined);
});

// #277: every lease operation opens and closes its own connection, and the last connection
// to close removes the -wal and -shm sidecars. Another process's prepare() must tolerate a
// sidecar that vanishes while it checks the file modes, or its operation (a runner's adopt)
// dies with ENOENT and the lease is never adopted.
test("#277 lease operations survive another process removing the WAL sidecars mid-open", async () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const dbModule = new URL("../../src/lease/db.ts", import.meta.url).href;
  const peer = `
    const { readPrefixRow } = await import(${JSON.stringify(dbModule)});
    const deps = { env: {}, homedir: () => "", now: Date.now, procStart: () => null, bootId: () => "boot-a",
      readMounts: () => ${JSON.stringify(mounts)}, hostProbe: { load1: () => 0, freeMemBytes: () => 0, cores: () => 1 } };
    const end = Date.now() + 1500;
    while (Date.now() < end) readPrefixRow(${JSON.stringify(dbPath)}, deps, "peer", 1);
  `;
  const { spawn } = await import("node:child_process");
  const peers = [0, 1].map(() => spawn(process.execPath, ["--input-type=module", "-e", peer], { stdio: ["ignore", "ignore", "pipe"] }));
  const exits = peers.map((child) => new Promise<string>((resolve) => {
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code) => resolve(code === 0 ? "" : stderr));
  }));
  const errors: string[] = [];
  const live = { ...deps, now: Date.now };
  const end = Date.now() + 1500;
  while (Date.now() < end) {
    try { readPrefixRow(dbPath, live, "local", 1); }
    catch (error) { errors.push(String(error)); break; }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const peerErrors = (await Promise.all(exits)).filter(Boolean);
  assert.deepEqual([...errors, ...peerErrors], []);
});

// T296 S10: packing around a non-fitting head is capped at MAX_HEAD_BYPASS cycles; once the cap
// is reached the queue waits for the head, and the head is granted as soon as headroom admits it.
test("S10 packing stops at MAX_HEAD_BYPASS and never starves the queued head", () => {
  const { dbPath, deps: baseDeps } = setup();
  const deps: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, load1: () => 5 } };
  openLease(dbPath, deps);
  // Under load1=5 with cap 10, head width 6 needs 11 > 10; each narrow width-1 row fits at 6.
  assert.equal(admit(dbPath, deps, request("head", 101, { width: 6 }), 10).ok, "queued");
  for (const id of ["narrow-1", "narrow-2", "narrow-3", "narrow-4"]) {
    assert.equal(admit(dbPath, deps, request(id, 102, { estDurationMs: 1_000 }), 10).ok, "queued", id);
  }
  assert.equal(leaseBypassCount(dbPath, "head"), 3, "the head was bypassed up to the cap of 3");

  // One more promotion cycle cannot pack another row once the cap is reached.
  poll(dbPath, deps, { runId: "head", attemptN: 1 }, 10);
  assert.equal(readPrefixRow(dbPath, deps, "head", 1)?.state, "queued");
  assert.equal(readPrefixRow(dbPath, deps, "narrow-4", 1)?.state, "queued", "packing stopped at the cap");
  assert.equal(leaseBypassCount(dbPath, "head"), 3, "the cap is not exceeded");

  // Once headroom alone admits the head, it is granted on its own turn.
  deps.hostProbe = { ...deps.hostProbe, load1: () => 0 };
  assert.equal(poll(dbPath, deps, { runId: "head", attemptN: 1 }, 10).state, "granted");
});

// T296 S11: the persisted read model surfaces estimates for both prefix and explicit rows, and
// omitting estDurationMs entirely still works and simply leaves est_duration absent.
test("S11 readLeaseSummary exposes est_cores/est_rss/est_duration for prefix and explicit rows", () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("prefix-est", 101, { width: 3, rssBytes: 2048, estDurationMs: 3_000 }), undefined).ok, "granted");
  const explicit = admitExplicit(dbPath, deps, {
    ownerKey: "owner-explicit-est", runId: null, attemptN: null, checkout: "/checkout/explicit-est",
    command: "npm run build", width: 2, rssBytes: 1024, priority: 0,
    holder: { pid: 102, start: "start-102", bootId: "boot-a" }, proof: "proof-explicit-est", waitUntil: null,
    estDurationMs: 1_500,
  }, undefined);
  assert.equal(explicit.ok, "granted");
  // Omitting estDurationMs entirely must not throw; est_cores/est_rss are still always present.
  assert.equal(admit(dbPath, deps, request("no-est", 103), undefined).ok, "granted");

  const summary = readLeaseSummary(dbPath, deps);
  const prefixRow = summary.holders.find((row) => row.run_id === "prefix-est");
  const explicitRow = summary.holders.find((row) => row.checkout === "/checkout/explicit-est");
  const noEstRow = summary.holders.find((row) => row.run_id === "no-est");
  assert.ok(prefixRow && explicitRow && noEstRow);
  assert.deepEqual([prefixRow.est_cores, prefixRow.est_rss, prefixRow.est_duration], [3, 2048, 3_000]);
  assert.deepEqual([explicitRow.est_cores, explicitRow.est_rss, explicitRow.est_duration], [2, 1024, 1_500]);
  assert.deepEqual([noEstRow.est_cores, noEstRow.est_rss], [1, 0]);
  assert.equal("est_duration" in noEstRow, false, "no history means no fabricated zero duration");
});

// T296 S14 (persisted half): a queued row carries the short held-back reason in the summary.
test("S14 a queued row's held-back reason is surfaced by readLeaseSummary", () => {
  const { dbPath, deps: baseDeps } = setup();
  const deps: LeaseDeps = { ...baseDeps, hostProbe: { ...baseDeps.hostProbe, freeMemBytes: () => 0 } };
  openLease(dbPath, deps);
  assert.equal(admit(dbPath, deps, request("held-back", 101, { rssBytes: 100 }), 24).ok, "queued");
  const summary = readLeaseSummary(dbPath, deps);
  const row = summary.queue.find((item) => item.run_id === "held-back");
  assert.ok(row);
  assert.equal(row.held_back_reason, "insufficient memory");
});

// T296 S16: the new storage is additive — major stays 1, minor advances to 3, and the new table
// and columns are present with the documented names.
test("S16 a fresh leases.db adds minor-3 sample storage without changing the major version", () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const db = rawDb(dbPath);
  try {
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    assert.equal((db.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 3);
    const leaseColumns = (db.prepare("PRAGMA table_info(lease)").all() as Array<{ name: string }>).map((column) => column.name);
    for (const column of ["checkpoint_at", "checkpoint_wall_ms", "checkpoint_cpu_ms", "checkpoint_peak_cores", "checkpoint_rss_bytes", "held_back_reason", "bypass_count"]) {
      assert.ok(leaseColumns.includes(column), `lease.${column} exists`);
    }
    const sampleColumns = (db.prepare("PRAGMA table_info(lease_sample)").all() as Array<{ name: string }>).map((column) => column.name).sort();
    assert.deepEqual(sampleColumns, [
      "avg_cores", "checkout", "command", "complete", "cpu_ms", "ended_at", "id", "lease_id",
      "peak_cores", "peak_rss_bytes", "profile_key", "started_at", "terminal", "wall_ms",
    ]);
    const indexes = db.prepare("PRAGMA index_list(lease_sample)").all() as Array<{ name: string; partial: number }>;
    const uniqueLease = indexes.find((index) => index.name === "lease_sample_lease_id");
    assert.ok(uniqueLease, "the unique lease_id index exists");
    assert.equal(uniqueLease.partial, 1, "uniqueness applies only where lease_id is not null");
  } finally { db.close(); }
});

// T296 S18: a database written and reopened by the same build round-trips a sample and a
// checkpoint, and a repeated checkpoint is an UPDATE of the single existing row's latest values.
test("S18 a same-minor reopen round-trips samples and checkpoint rows", async () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const granted = admit(dbPath, deps, request("sample-target", 101), undefined);
  if (granted.ok !== "granted") assert.fail("sample target must be granted");
  const db = await import("../../src/lease/db.ts");
  const checkpoint = {
    checkpointAt: 9_500, checkpoint_at: 9_500,
    wallMs: 1_000, wall_ms: 1_000,
    cpuMs: 500, cpu_ms: 500,
    peakCores: 2.5, peak_cores: 2.5,
    peakRssBytes: 4_096, peak_rss_bytes: 4_096,
  };
  db.writeCheckpoint(dbPath, deps, granted.id, checkpoint as never);
  const sample = {
    leaseId: granted.id, lease_id: granted.id,
    checkout: "/checkout/sample-target",
    profileKey: "npm test <file>", profile_key: "npm test <file>",
    command: "npm test test/foo_test.exs",
    startedAt: 8_500, started_at: 8_500, endedAt: 9_500, ended_at: 9_500,
    wallMs: 1_000, wall_ms: 1_000, cpuMs: 500, cpu_ms: 500,
    peakCores: 2.5, peak_cores: 2.5, avgCores: 0.5, avg_cores: 0.5,
    peakRssBytes: 4_096, peak_rss_bytes: 4_096,
    complete: true, terminal: "exec",
  };
  db.insertSample(dbPath, deps, sample as never);
  db.insertSample(dbPath, deps, sample as never); // INSERT OR IGNORE: no duplicate-key error

  const read = () => {
    const raw = rawDb(dbPath);
    try {
      return {
        samples: raw.prepare("SELECT * FROM lease_sample").all() as Array<Record<string, unknown>>,
        checkpoint: raw.prepare("SELECT checkpoint_at, checkpoint_wall_ms, checkpoint_cpu_ms, checkpoint_peak_cores, checkpoint_rss_bytes FROM lease WHERE id = ?").get(granted.id) as Record<string, unknown>,
      };
    } finally { raw.close(); }
  };
  const first = read();
  assert.equal(first.samples.length, 1);
  assert.equal(first.samples[0]!.terminal, "exec");
  assert.equal(first.samples[0]!.lease_id, granted.id);
  assert.equal(first.samples[0]!.wall_ms, 1_000);
  assert.equal(first.checkpoint.checkpoint_at, 9_500);
  assert.equal(first.checkpoint.checkpoint_cpu_ms, 500);

  // Reopening the same file (the same-minor concurrent-build case) preserves both rows.
  openLease(dbPath, deps);
  const second = read();
  assert.deepEqual(second, first, "a same-minor reopen preserves the sample and checkpoint");
  db.writeCheckpoint(dbPath, deps, granted.id, { ...checkpoint, checkpointAt: 10_000, checkpoint_at: 10_000, cpuMs: 700, cpu_ms: 700 } as never);
  const third = read();
  assert.equal(third.samples.length, 1);
  assert.equal(third.checkpoint.checkpoint_at, 10_000);
  assert.equal(third.checkpoint.checkpoint_cpu_ms, 700, "a repeat checkpoint is an UPDATE to latest values");
});

// #306: lease INTEGER STRICT columns reject REAL values. The darwin sampler's cpu time (ps
// seconds x 1000) and an even-count median can be fractional, so writes round them.
test("#306 fractional durations, cpu and rss round into INTEGER lease columns", async () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const granted = admit(dbPath, deps, request("frac", 101, { estDurationMs: 1_000.5, rssBytes: 4_096.4 }), undefined);
  if (granted.ok !== "granted") assert.fail("fractional request must be granted");
  const explicit = admitExplicit(dbPath, deps, {
    ownerKey: "wrap:frac", runId: null, attemptN: null, checkout: "/checkout/frac-x", command: "npm test", commands: [{ kind: "explicit", command: "npm test" }],
    width: 1, rssBytes: 0, priority: 0, estDurationMs: 2_000.5, holder: { pid: 102, start: "start-102", bootId: "boot-a" },
    proof: "proof-frac-x", waitUntil: null,
  }, undefined, "immediate");
  if (explicit.ok !== "granted") assert.fail("fractional explicit request must be granted");
  const db = await import("../../src/lease/db.ts");
  db.writeCheckpoint(dbPath, deps, granted.id, { checkpointAt: 9_500, wallMs: 1_000.5, cpuMs: 70.00000000000001, peakCores: 2.5, peakRssBytes: 4_096.5 });
  db.insertSample(dbPath, deps, {
    leaseId: granted.id, checkout: "/checkout/frac", profileKey: "npm test", command: "npm test",
    startedAt: 8_500, endedAt: 9_500, wallMs: 1_000.5, cpuMs: 70.00000000000001, peakCores: 2.5, avgCores: 0.07,
    peakRssBytes: 4_096.5, complete: true, terminal: "exec",
  });
  const raw = rawDb(dbPath);
  try {
    const lease = raw.prepare("SELECT est_duration_ms, rss_bytes, checkpoint_wall_ms, checkpoint_cpu_ms, checkpoint_rss_bytes FROM lease WHERE id = ?").get(granted.id) as Record<string, unknown>;
    assert.deepEqual({ ...lease }, { est_duration_ms: 1_001, rss_bytes: 4_097, checkpoint_wall_ms: 1_001, checkpoint_cpu_ms: 70, checkpoint_rss_bytes: 4_097 });
    const sample = raw.prepare("SELECT wall_ms, cpu_ms, peak_rss_bytes FROM lease_sample").get() as Record<string, unknown>;
    assert.deepEqual({ ...sample }, { wall_ms: 1_001, cpu_ms: 70, peak_rss_bytes: 4_097 });
    const explicitRow = raw.prepare("SELECT est_duration_ms FROM lease WHERE id = ?").get(explicit.id) as Record<string, unknown>;
    assert.equal(explicitRow.est_duration_ms, 2_001, "admitExplicit rounds its estimate too");
  } finally { raw.close(); }
});

// T296 S2: reclaiming a dying holder that has a checkpoint writes exactly one terminal sample,
// built from that row's own command/checkpoint columns; no checkpoint means no sample at all.
test("S2 reclaim of a checkpointed holder writes one reclaimed sample; no checkpoint writes none", async () => {
  const { dbPath, deps, starts } = setup();
  openLease(dbPath, deps);
  // Checkpoints come from `lease exec`, which holds an explicit lease: prefix rows have no
  // command_key, so exercise the real reclaim path with an explicit holder.
  const commandKey = "npm test test/foo_test.exs";
  const granted = admitExplicit(dbPath, deps, {
    ownerKey: "owner-reclaim", runId: null, attemptN: null, checkout: "/checkout/reclaim",
    command: commandKey, width: 1, rssBytes: 0, priority: 0,
    holder: { pid: 101, start: "start-101", bootId: "boot-a" },
    proof: "proof-reclaim", waitUntil: null,
  }, undefined);
  if (granted.ok !== "granted") assert.fail("reclaim target must be granted");
  const db = rawDb(dbPath);
  db.prepare("UPDATE lease SET checkpoint_at = ?, checkpoint_wall_ms = ?, checkpoint_cpu_ms = ?, checkpoint_peak_cores = ?, checkpoint_rss_bytes = ? WHERE id = ?")
    .run(10_000, 1_000, 800, 2, 4_096, granted.id);
  db.close();
  starts.delete(101); // holder is now dead; the next lease operation reclaims it
  const { profileKey } = await import("../../src/lease/command-key.ts");
  poll(dbPath, deps, { runId: "trigger-reclaim", attemptN: 1 }, undefined); // every lease op runs reclaim() first
  const sampleDb = rawDb(dbPath);
  const samples = sampleDb.prepare("SELECT * FROM lease_sample").all() as Array<Record<string, unknown>>;
  assert.equal((sampleDb.prepare("SELECT count(*) AS n FROM lease WHERE id = ?").get(granted.id) as { n: number }).n, 0, "the reclaimed lease row is gone");
  sampleDb.close();
  assert.equal(samples.length, 1);
  const sample = samples[0]!;
  assert.equal(sample.terminal, "reclaimed");
  assert.equal(sample.complete, 0);
  assert.equal(sample.checkout, "/checkout/reclaim");
  assert.equal(sample.command, commandKey);
  assert.equal(sample.profile_key, profileKey(commandKey));
  assert.equal(sample.wall_ms, 1_000);
  assert.equal(sample.cpu_ms, 800);
  assert.equal(sample.avg_cores, 0.8);
  assert.equal(sample.started_at, 9_000);
  assert.equal(sample.ended_at, 10_000);

  // A second holder reclaimed before any checkpoint produces no sample at all.
  const second = admit(dbPath, deps, request("no-checkpoint", 102), undefined);
  if (second.ok !== "granted") assert.fail("second reclaim target must be granted");
  starts.delete(102);
  poll(dbPath, deps, { runId: "no-checkpoint", attemptN: 1 }, undefined);
  const finalDb = rawDb(dbPath);
  assert.equal((finalDb.prepare("SELECT count(*) AS n FROM lease_sample").get() as { n: number }).n, 1, "no fabricated sample for a holder with no checkpoint");
  finalDb.close();
});
