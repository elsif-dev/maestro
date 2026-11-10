import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { admit, adopt, openLease, poll, readPrefixRow, release, type LeaseDeps } from "../../src/lease/db.ts";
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
  const starts = new Map([[101, "start-101"], [102, "start-102"], [103, "start-103"]]);
  const deps: LeaseDeps = {
    env: { HOME: home, MAESTRO_HOME: leaseHome },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => starts.get(pid) ?? null,
    bootId: () => "boot-a",
    readMounts: () => mounts,
    fits: (live, request, cap) => cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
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
    fits: (live, request, cap) => {
      if (request.width === 2) return false;
      return cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap;
    },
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

test("F1 S1 initializes a separate versioned lease store", () => {
  const { dbPath, deps } = setup();
  openLease(dbPath, deps);
  const db = rawDb(dbPath);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='lease'").get() as { n: number }).n, 1);
  assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get() as { n: number }).n, 0);
  db.close();
});

test("F1 S2 rejects unsupported and incomplete stores without changing bytes", () => {
  const { dbPath, deps, root } = setup();
  const newer = join(root, "newer.db");
  let db = rawDb(newer);
  db.exec("PRAGMA user_version = 2");
  db.close();
  const before = readFileSync(newer);
  assert.throws(() => openLease(newer, deps), /has format version 2, newer than supported version 1/);
  assert.deepEqual(readFileSync(newer), before);

  const partial = join(root, "partial.db");
  db = rawDb(partial);
  db.exec("CREATE TABLE lease (id INTEGER)");
  db.close();
  assert.throws(() => openLease(partial, deps), /incomplete version-0 format/i);

  assert.throws(() => openLease(join(root, "network.db"), { ...deps, readMounts: () => "server:/x /tmp nfs rw 0 0\n" }), /non-local or unverified filesystem \(nfs\)/);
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
    fits: (live, request, cap) => {
      if (live.length > 0 && request.width === 2) return false;
      return cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap;
    },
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
