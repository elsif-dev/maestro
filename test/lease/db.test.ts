import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { admit, adopt, openLease, poll, readPrefixRow, release, type LeaseDeps } from "../../src/lease/db.ts";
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
  assert.equal(admit(blockedBase.dbPath, blockedDeps, request("narrow-routine", 103), 3).ok, "queued");
  assert.equal(release(blockedBase.dbPath, blockedDeps, "proof-blocked-holder").deleted, true);
  poll(blockedBase.dbPath, blockedDeps, { runId: "narrow-routine", attemptN: 1 }, 3);
  assert.equal(readPrefixRow(blockedBase.dbPath, blockedDeps, "priority-head", 1)?.state, "queued");
  assert.equal(readPrefixRow(blockedBase.dbPath, blockedDeps, "narrow-routine", 1)?.state, "queued");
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

test("F1 S1 initializes a separate versioned lease store at major 1 minor 2", () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const db = rawDb(dbPath);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  assert.equal((db.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 2);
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

test("F5 S7 adds minor-2 lease shape at user_version 1, preserving v1 prefix behavior and failing closed on newer majors", () => {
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
    assert.equal((upgraded.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 2);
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

  // A fresh database is created directly with major version 1 and minor revision 2.
  const freshPath = join(root, "fresh-v1.db");
  openLease(freshPath, deps);
  const fresh = rawDb(freshPath);
  try {
    assert.equal((fresh.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    assert.equal((fresh.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 2);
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
    assert.equal((before.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 2);
  } finally { before.close(); }

  // Opening and migrating a checkout database (src/store/sqlite.ts), which applies F10's
  // bypass_events migration, is an entirely separate file and code path from leases.db
  // (src/lease/db.ts); this asserts that migration leaves the latter's version untouched.
  const checkoutStore = openStore(join(root, "maestro.db"));
  checkoutStore.close();

  const after = new DatabaseSync(dbPath);
  try {
    assert.equal((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    assert.equal((after.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number }).value, 2);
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
