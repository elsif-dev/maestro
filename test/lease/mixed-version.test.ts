import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createExplicitLeaseService } from "../../src/lease/explicit.ts";
import { admit, admitExplicit, deleteByRun, openLease, poll, pollExplicit, release, releaseExplicit, type LeaseDeps, type ExplicitAdmitRequest } from "../../src/lease/db.ts";
import { admit as admitV1, classify as classifyV1, deleteByRun as deleteByRunV1, openLease as openLeaseV1, poll as pollV1, release as releaseV1 } from "./fixtures/db-v1.ts";
import { fakeClock } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

function setup() {
  const root = tempDir("maestro-lease-mixed-");
  const home = join(root, "home");
  mkdirSync(join(home, ".maestro"), { recursive: true, mode: 0o700 });
  const dbPath = join(home, ".maestro", "leases.db");
  const clock = fakeClock(1_000);
  const starts = new Map<number, string>();
  for (let pid = 201; pid < 210; pid++) starts.set(pid, `start-${pid}`);
  const deps: LeaseDeps = { env: { HOME: home, MAESTRO_HOME: home }, homedir: () => home, now: clock.now, procStart: (pid) => starts.get(pid) ?? null,
    bootId: () => "boot-a", readMounts: () => "rootfs / ext4 rw 0 0\n", hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 } };
  return { root, dbPath, deps, clock, starts };
}
function prefix(runId: string, pid: number) { return { runId, attemptN: 1, checkout: `/checkout/${runId}`, commands: [{ kind: "test" as const, command: "npm test" }], width: 1, rssBytes: 0, priority: 0, holder: { pid, start: `start-${pid}`, bootId: "boot-a" }, proof: `proof-${runId}`, waitUntil: null }; }
function explicit(ownerKey: string, pid: number, runId: string | null = null, attemptN: number | null = null, command = "npm build"): ExplicitAdmitRequest { return { ownerKey, checkout: "/checkout/a", command, commands: [{ kind: "explicit", command }], width: 1, rssBytes: 0, priority: 0, runId, attemptN, holder: { pid, start: `start-${pid}`, bootId: "boot-a" }, proof: `proof-${ownerKey}`, waitUntil: null }; }
function raw(path: string) { return new DatabaseSync(path); }

test("F5 #218 mixed v1/v2 leases preserve the major format and shared capacity", () => {
  const f = setup();
  openLeaseV1(f.dbPath, f.deps);
  const first = admitV1(f.dbPath, f.deps, prefix("old-prefix", 201), 2);
  assert.equal(first.ok, "granted");
  openLease(f.dbPath, f.deps);
  let db = raw(f.dbPath);
  assert.equal((db.prepare("PRAGMA user_version").get() as any).user_version, 1);
  assert.equal((db.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as any).value, 3);
  assert.equal((db.prepare("SELECT id FROM lease WHERE run_id='old-prefix'").get() as any).id, first.ok === "granted" ? first.id : -1);
  db.close();
  assert.equal(admitV1(f.dbPath, f.deps, prefix("new-prefix", 202), 2).ok, "granted");
  assert.equal(pollV1(f.dbPath, f.deps, { runId: "new-prefix", attemptN: 1 }, 2).state, "granted");
  assert.equal(releaseV1(f.dbPath, f.deps, "proof-new-prefix").deleted, true);
  assert.ok(classifyV1(f.dbPath, f.deps, "old-prefix", 1));
  assert.equal(deleteByRunV1(f.dbPath, f.deps, "old-prefix", 1).deleted, true);
});

test("F5 #218 frozen v1 can use a fresh branch database and coexist with explicit identities", () => {
  const f = setup();
  openLease(f.dbPath, f.deps);
  assert.equal(admitV1(f.dbPath, f.deps, prefix("v1-prefix", 201), 2).ok, "granted");
  assert.equal(pollV1(f.dbPath, f.deps, { runId: "v1-prefix", attemptN: 1 }, 2).state, "granted");
  assert.equal(releaseV1(f.dbPath, f.deps, "proof-v1-prefix").deleted, true);
  const a = admitExplicit(f.dbPath, f.deps, explicit("owner", 202, "run", 1, "npm test"), 4);
  const b = admitExplicit(f.dbPath, f.deps, explicit("owner", 203, "run", 1, "npm lint"), 4);
  assert.equal(a.ok, "granted"); assert.equal(b.ok, "granted");
  assert.equal(admitV1(f.dbPath, f.deps, prefix("another-prefix", 204), 4).ok, "granted");
});

test("F5 #218 prefix and explicit rows queue and promote across versions", () => {
  const f = setup();
  openLease(f.dbPath, f.deps);
  const explicitGrant = admitExplicit(f.dbPath, f.deps, explicit("owner", 201), 1);
  assert.equal(explicitGrant.ok, "granted");
  assert.equal(admitV1(f.dbPath, f.deps, prefix("prefix-waiter", 202), 1).ok, "queued");
  assert.equal(classifyV1(f.dbPath, f.deps, "prefix-waiter", 1).waiter, "live");
  if (explicitGrant.ok === "granted") releaseExplicit(f.dbPath, f.deps, explicitGrant.id, "owner", 1);
  assert.equal(pollV1(f.dbPath, f.deps, { runId: "prefix-waiter", attemptN: 1 }, 1).state, "granted");
  assert.equal(releaseV1(f.dbPath, f.deps, "proof-prefix-waiter").deleted, true);
  const v1Grant = admitV1(f.dbPath, f.deps, prefix("prefix-holder", 203), 1);
  assert.equal(v1Grant.ok, "granted");
  const waiter = admitExplicit(f.dbPath, f.deps, explicit("owner2", 204), 1);
  assert.equal(waiter.ok, "queued");
  releaseV1(f.dbPath, f.deps, "proof-prefix-holder");
  if (waiter.ok === "queued") assert.equal(pollExplicit(f.dbPath, f.deps, waiter.id, "owner2", 1).ok, "granted");
});

test("F5 #218 explicit service shares the compatible DB with frozen v1 prefix operations", () => {
  const f = setup();
  const service = createExplicitLeaseService({ dbPath: f.dbPath, leaseDeps: f.deps, cap: 2, maxWaitS: undefined, sizeReader: () => [],
    resolveOwner: () => ({ ownerKey: "service-owner", checkout: "/checkout/service", runId: null, attemptN: null, holder: { pid: 205, start: "start-205", bootId: "boot-a" } }) });
  const acquired = service.acquire("npm run build");
  assert.equal(acquired.state, "granted");
  const prefixResult = admitV1(f.dbPath, f.deps, prefix("service-prefix", 206), 2);
  assert.equal(prefixResult.ok, "granted");
  const db = raw(f.dbPath);
  assert.equal((db.prepare("PRAGMA user_version").get() as any).user_version, 1); db.close();
  assert.equal(service.release(acquired.lease_id).state, "released");
  assert.equal(pollV1(f.dbPath, f.deps, { runId: "service-prefix", attemptN: 1 }, 2).state, "granted");
  assert.equal(releaseV1(f.dbPath, f.deps, "proof-service-prefix").deleted, true);
});

test("F5 #218 accepts restored format-2 DBs and v1 reclaim degrades to unavailable", () => {
  const f = setup();
  const old = admitExplicit(f.dbPath, f.deps, explicit("owner", 201), 2);
  assert.equal(old.ok, "granted");
  if (old.ok === "granted") assert.equal(releaseExplicit(f.dbPath, f.deps, old.id, "owner", 2).ok, "released");
  const db = raw(f.dbPath); db.exec("DROP TABLE lease_meta; PRAGMA user_version=2"); db.close();
  openLease(f.dbPath, f.deps);
  const check = raw(f.dbPath);
  assert.equal((check.prepare("PRAGMA user_version").get() as any).user_version, 1);
  assert.equal((check.prepare("SELECT count(*) AS n FROM explicit_receipt").get() as any).n, 1); check.close();
  const active = admitExplicit(f.dbPath, f.deps, explicit("owner", 201), 2);
  assert.equal(active.ok, "granted");
  assert.equal(admitV1(f.dbPath, f.deps, prefix("dead-trigger", 202), 2).ok, "granted");
  f.starts.delete(201);
  admitV1(f.dbPath, f.deps, prefix("another", 203), 2);
  if (active.ok === "granted") assert.deepEqual(pollExplicit(f.dbPath, f.deps, active.id, "owner", 2), { ok: "unavailable" });
});

test("F5 #218 rejects unrelated major-2 files before changing them", () => {
  const f = setup();
  const path = join(f.root, "unsupported.db");
  const db = raw(path); db.exec("CREATE TABLE unrelated (value TEXT); PRAGMA user_version=2"); db.close();
  const before = readFileSync(path);
  assert.throws(() => openLease(path, f.deps), /has format version 2, newer than supported version 1/);
  assert.deepEqual(readFileSync(path), before);
});

// T296 S17: each of the four upgrade starting points reaches minor 3 in one openLease() call,
// and the frozen pre-#296 db-v1.ts helpers keep admitting/polling/releasing prefix leases against
// the upgraded file — they simply ignore lease_sample and the checkpoint columns.
const MINOR_2_SCHEMA = `CREATE TABLE lease (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL DEFAULT 'prefix' CHECK (kind IN ('prefix','explicit')),
  owner_key TEXT, run_id TEXT, attempt_n INTEGER, checkout TEXT NOT NULL, command_key TEXT,
  commands TEXT NOT NULL, width INTEGER NOT NULL CHECK (width > 0), rss_bytes INTEGER NOT NULL CHECK (rss_bytes >= 0),
  state TEXT NOT NULL CHECK (state IN ('queued', 'granted')), priority INTEGER NOT NULL DEFAULT 0,
  enqueued_at INTEGER NOT NULL, granted_at INTEGER, holder_pid INTEGER NOT NULL, holder_start TEXT NOT NULL,
  boot_id TEXT NOT NULL, proof TEXT NOT NULL, wait_until INTEGER,
  CHECK ((kind='prefix' AND owner_key IS NULL AND command_key IS NULL AND run_id IS NOT NULL AND attempt_n IS NOT NULL) OR
         (kind='explicit' AND owner_key IS NOT NULL AND command_key IS NOT NULL AND ((run_id IS NULL AND attempt_n IS NULL) OR (run_id IS NOT NULL AND attempt_n IS NOT NULL)))),
  CHECK ((state='queued' AND granted_at IS NULL) OR (state='granted' AND granted_at IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX lease_prefix_identity ON lease(run_id, attempt_n) WHERE kind='prefix';
CREATE UNIQUE INDEX lease_explicit_identity ON lease(owner_key, checkout, command_key) WHERE kind='explicit';
CREATE TABLE explicit_receipt (
  lease_id INTEGER NOT NULL, owner_key TEXT NOT NULL,
  terminal_state TEXT NOT NULL CHECK (terminal_state IN ('cancelled','released','expired','reclaimed')),
  ended_at INTEGER NOT NULL, PRIMARY KEY (lease_id, owner_key)
) STRICT;
CREATE TABLE lease_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
INSERT INTO lease_meta (key, value) VALUES ('minor', 2);
PRAGMA user_version = 1`;

function assertUpgradedAndFrozenV1Works(f: ReturnType<typeof setup>, label: string): void {
  const db = raw(f.dbPath);
  try {
    assert.equal((db.prepare("PRAGMA user_version").get() as any).user_version, 1, label);
    assert.equal((db.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as any).value, 3, label);
  } finally { db.close(); }
  const grant = admitV1(f.dbPath, f.deps, prefix(`v1-${label}`, 201), 2);
  assert.equal(grant.ok, "granted", label);
  assert.equal(pollV1(f.dbPath, f.deps, { runId: `v1-${label}`, attemptN: 1 }, 2).state, "granted", label);
  assert.equal(releaseV1(f.dbPath, f.deps, `proof-v1-${label}`).deleted, true, label);
}

test("S17 a fresh version-0 database opens at minor 3 and still serves frozen v1 helpers", () => {
  const f = setup();
  openLease(f.dbPath, f.deps);
  assertUpgradedAndFrozenV1Works(f, "fresh");
});

test("S17 a version-1 database with no lease_meta migrates to minor 3 and still serves frozen v1 helpers", () => {
  const f = setup();
  openLeaseV1(f.dbPath, f.deps);
  openLease(f.dbPath, f.deps);
  assertUpgradedAndFrozenV1Works(f, "v1-nometa");
});

test("S17 a version-1 minor-2 database migrates to minor 3 in one call and still serves frozen v1 helpers", () => {
  const f = setup();
  const db = raw(f.dbPath);
  db.exec(MINOR_2_SCHEMA);
  db.close();
  openLease(f.dbPath, f.deps);
  assertUpgradedAndFrozenV1Works(f, "minor2");
});

test("S17 a legacy version-2 database migrates to minor 3 and still serves frozen v1 helpers", () => {
  const f = setup();
  const old = admitExplicit(f.dbPath, f.deps, explicit("owner", 201), 2);
  assert.equal(old.ok, "granted");
  if (old.ok === "granted") assert.equal(releaseExplicit(f.dbPath, f.deps, old.id, "owner", 2).ok, "released");
  const db = raw(f.dbPath);
  db.exec("DROP TABLE lease_meta; PRAGMA user_version=2");
  db.close();
  openLease(f.dbPath, f.deps);
  assertUpgradedAndFrozenV1Works(f, "legacy2");
});
