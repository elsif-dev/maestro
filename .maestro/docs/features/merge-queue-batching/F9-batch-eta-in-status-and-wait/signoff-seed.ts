#!/usr/bin/env node
/*
 * Disposable F9 sign-off stores. Every path this helper writes lives under ROOT,
 * a fixed directory inside the OS temp dir that the companion signoff-seed.sh
 * owns and marks. The shell refuses a bad root; this file inserts through the
 * project store and checks the fixture invariants.
 */
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../../../../src/config/load.ts";
import { openStore } from "../../../../../src/store/sqlite.ts";
import type { Store } from "../../../../../src/store/store.ts";
import { initRepo } from "../../../../../test/helpers/git.ts";
import { CONFIG } from "../../../../../test/helpers/project.ts";

const HELPER = fileURLToPath(import.meta.url);
const SOURCE = resolve(dirname(HELPER), "../../../../..");
const TEMP = realpathSync(tmpdir());
const ROOT = process.env.F9_SIGNOFF_ROOT ?? join(TEMP, "maestro-f9-batch-eta-signoff");
const MARKER = join(ROOT, ".f9-batch-eta-signoff-marker");
const MARKER_VALUE = "maestro-f9-batch-eta-signoff-v1\n";
const MERGED_SHA = "7aa1e31f0478c921df9673645530b513b7ecb8a1";
const FALLBACK_CONFIG = `${CONFIG}merge_queue: {eta_fallback_s: 10}\n`;

const CLAIMED = "claimed-and-projected";
const DEPTH = "depth-1-fallback";
const EMPTY = "status-empty";
const WAIT_ACTIVE = "wait-pending-active-batch";
const WAIT_PROJECTED = "wait-pending-projected";
const WAIT_MERGED = "wait-merged-unchanged";
const DEAD = "dead-driver";
const FALLBACK = "fallback-10";

const FIXTURES = [CLAIMED, DEPTH, EMPTY, WAIT_ACTIVE, WAIT_PROJECTED, WAIT_MERGED, DEAD, FALLBACK] as const;

const COMMANDS: Record<(typeof FIXTURES)[number], readonly string[]> = {
  [CLAIMED]: ["maestro queue status", "maestro queue status --json"],
  [DEPTH]: ["maestro queue status", "maestro queue status --json", "maestro queue wait --pr 2 --for 0"],
  [EMPTY]: ["maestro queue status", "maestro queue status --json"],
  [WAIT_ACTIVE]: ["maestro queue wait --pr 482 --for 0"],
  [WAIT_PROJECTED]: ["maestro queue wait --pr 490 --for 0"],
  [WAIT_MERGED]: ["maestro queue wait --pr 482 --for 0"],
  [DEAD]: ["maestro queue status"],
  [FALLBACK]: ["maestro queue status", "maestro queue status --json"],
};

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function real(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

/** Rejects symlinks, paths outside ROOT, and any overlap with the user's Maestro state. */
function assertSafe(path: string, label: string): void {
  const target = resolve(path);
  if (!within(ROOT, target)) throw new Error(`${label} is outside the sign-off root: ${target}`);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${label} is a symlink: ${path}`);
  const resolved = real(path);
  if (!within(ROOT, resolved)) throw new Error(`${label} resolves outside the sign-off root: ${resolved}`);
}

function safeRoot(): void {
  if (ROOT !== join(TEMP, "maestro-f9-batch-eta-signoff") || !within(TEMP, ROOT)) {
    throw new Error(`unsafe fixture root ${ROOT}; expected ${join(TEMP, "maestro-f9-batch-eta-signoff")}`);
  }
  if (lstatSync(ROOT, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing symlinked fixture root ${ROOT}`);
  if (existsSync(ROOT)) {
    if (!lstatSync(ROOT).isDirectory()) throw new Error(`fixture root is not a directory: ${ROOT}`);
    if (real(ROOT) !== ROOT || ROOT === sep) throw new Error(`refusing unresolved fixture root ${ROOT}`);
    if (!existsSync(MARKER) || readFileSync(MARKER, "utf8") !== MARKER_VALUE) throw new Error(`unmarked fixture root ${ROOT}`);
  }
  const protectedPaths = [
    join(homedir(), ".maestro"),
    join(homedir(), ".maestro", "leases.db"),
    join(SOURCE, ".maestro"),
    join(SOURCE, ".maestro", "maestro.db"),
    SOURCE,
  ];
  for (const path of protectedPaths) {
    const guarded = resolve(path);
    if (within(guarded, ROOT) || within(ROOT, guarded)) throw new Error(`fixture root overlaps protected path ${guarded}`);
  }
}

function dbFile(dir: string): string {
  return join(dir, ".maestro", "maestro.db");
}

function configFile(dir: string): string {
  return join(dir, ".maestro", "config.yml");
}

/** Drop SQLite sidecars so the only database file left is maestro.db. */
function seal(dbPath: string): void {
  assertSafe(dbPath, "maestro.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = dbPath + suffix;
    if (!existsSync(sidecar)) continue;
    assertSafe(sidecar, "sqlite sidecar");
    rmSync(sidecar);
  }
}

function withStore<T>(dir: string, fn: (store: Store) => T): T {
  const dbPath = dbFile(dir);
  assertSafe(dbPath, "maestro.db");
  const store = openStore(dbPath);
  let result: T;
  try {
    result = fn(store);
  } finally {
    store.close();
  }
  seal(dbPath);
  return result;
}

function runningLock(store: Store): void {
  store.mergeQueue.setLock({ driver_id: "f9-signoff", state: "running", heartbeat_at: Date.now() });
}

function classedDuration(store: Store, pr: number, claimedAt: number, durationMs: number): number {
  const entry = store.mergeQueue.insert({
    pr, branch: `hist-${pr}`, worktree: `/w/${pr}`, report_to: "o",
    enqueued_at: claimedAt, state: "merged", merge_sha: `sha-${pr}`, updated_at: claimedAt,
  });
  const batch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: claimedAt });
  assert.equal(store.mergeQueue.batches.recordQa(batch.id, { qa_class: "green", qa_run_id: `qa-${pr}`, updated_at: claimedAt + 1 }), true);
  assert.equal(store.mergeQueue.batches.closeTerminal(batch.id, claimedAt + durationMs), true);
  return entry.id;
}

/**
 * History rows must not appear in list({ all: true }). Close the store first, then
 * delete member rows before queue rows. Foreign keys stay off: the runtime never
 * sets PRAGMA foreign_keys = ON outside the migration window. Closed batch rows stay.
 */
function dropSacrificial(dir: string, entryIds: readonly number[]): void {
  const dbPath = dbFile(dir);
  assertSafe(dbPath, "maestro.db");
  const db = new DatabaseSync(dbPath);
  try {
    const members = db.prepare("DELETE FROM merge_queue_batch_members WHERE entry_id = ?");
    const rows = db.prepare("DELETE FROM merge_queue WHERE id = ?");
    for (const id of entryIds) members.run(id);
    for (const id of entryIds) rows.run(id);
  } finally {
    db.close();
  }
  seal(dbPath);
}

function prepare(dir: string, config: string): void {
  assertSafe(dir, "fixture");
  mkdirSync(join(dir, ".maestro"), { recursive: true });
  const target = configFile(dir);
  assertSafe(target, "config");
  writeFileSync(target, config);
  // maestro queue status resolves the project with git rev-parse, so each fixture is its own checkout.
  initRepo(dir);
}

function seedClaimed(dir: string): void {
  const sacrificial = withStore(dir, (store) => [
    classedDuration(store, 9001, 1_000_000, 10_000),
    classedDuration(store, 9002, 2_000_000, 30_000),
  ]);
  dropSacrificial(dir, sacrificial);
  withStore(dir, (store) => {
    const merging = store.mergeQueue.insert({
      pr: 482, branch: "feat-482", worktree: "/work/pr-482", report_to: "controller",
      enqueued_at: 10, state: "merging", updated_at: 10,
    });
    const mate = store.mergeQueue.insert({
      pr: 483, branch: "feat-483", worktree: "/work/pr-483", report_to: "controller",
      enqueued_at: 20, state: "queued", updated_at: 20,
    });
    store.mergeQueue.insert({
      pr: 490, branch: "feat-490", worktree: "/work/pr-490", report_to: "controller",
      enqueued_at: 30, state: "queued", updated_at: 30,
    });
    store.mergeQueue.insert({
      pr: 491, branch: "feat-491", worktree: "/work/pr-491", report_to: "controller",
      enqueued_at: 40, state: "queued", updated_at: 40,
    });
    store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [merging.id, mate.id], at: 50 });
    runningLock(store);
  });
}

function seedDepth1(dir: string, lock: boolean): void {
  withStore(dir, (store) => {
    store.mergeQueue.insert({
      pr: 2, branch: "feat-2", worktree: "/work/pr-2", report_to: "controller",
      enqueued_at: 1, state: "queued", updated_at: 1,
    });
    if (lock) runningLock(store);
  });
}

function copyStore(from: string, to: string): void {
  const srcDb = dbFile(from);
  const destDb = dbFile(to);
  const srcConfig = configFile(from);
  const destConfig = configFile(to);
  assertSafe(srcDb, "source database");
  assertSafe(destDb, "copied database");
  assertSafe(destConfig, "copied config");
  copyFileSync(srcConfig, destConfig);
  copyFileSync(srcDb, destDb);
}

function markMerged(dir: string): void {
  withStore(dir, (store) => {
    const latest = store.mergeQueue.latest(482);
    assert.ok(latest, "missing PR 482");
    assert.equal(store.mergeQueue.cas(latest.id, { state: "merging" }, {
      state: "merged", merge_sha: MERGED_SHA, updated_at: latest.updated_at + 1,
    }), true);
  });
}

function expectRunningLock(store: Store): void {
  const lock = store.mergeQueue.lock();
  assert.ok(lock?.driver_id, "missing driver_id");
  assert.equal(lock.state, "running");
  assert.equal(typeof lock.heartbeat_at, "number");
  assert.equal(lock.driver_pid, undefined);
}

function expectClaimedShape(store: Store, merged: boolean): void {
  const entries = store.mergeQueue.list({ all: true });
  assert.deepEqual(entries.map((entry) => entry.pr), [482, 483, 490, 491]);
  assert.deepEqual(entries.map((entry) => entry.state), merged
    ? ["merged", "queued", "queued", "queued"]
    : ["merging", "queued", "queued", "queued"]);
  assert.deepEqual(store.mergeQueue.batches.recentDurations(20), [30_000, 10_000]);
  const open = store.mergeQueue.batches.listOpen();
  assert.equal(open.length, 1);
  assert.deepEqual(open[0]!.members.map((member) => member.entry_id), [entries[0]!.id, entries[1]!.id]);
  assert.equal(store.mergeQueue.batches.forEntry(entries[0]!.id), open[0]!.id);
  assert.equal(store.mergeQueue.batches.forEntry(entries[1]!.id), open[0]!.id);
  assert.equal(store.mergeQueue.batches.forEntry(entries[2]!.id), undefined);
  assert.equal(store.mergeQueue.batches.forEntry(entries[3]!.id), undefined);
  expectRunningLock(store);
  if (!merged) return;
  const latest = store.mergeQueue.latest(482);
  assert.equal(latest?.state, "merged");
  assert.equal(latest?.merge_sha, MERGED_SHA);
}

function expectDepth1(store: Store, lock: boolean): void {
  const entries = store.mergeQueue.list({ all: true });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.pr, 2);
  assert.equal(entries[0]!.state, "queued");
  assert.deepEqual(store.mergeQueue.batches.listOpen(), []);
  assert.deepEqual(store.mergeQueue.batches.recentDurations(20), []);
  assert.equal(store.mergeQueue.batches.forEntry(entries[0]!.id), undefined);
  if (lock) expectRunningLock(store);
  else assert.equal(store.mergeQueue.lock(), undefined);
}

function expectConfig(dir: string, fallback: boolean): void {
  const text = readFileSync(configFile(dir), "utf8");
  assert.equal(text.startsWith("version: 1\n"), true);
  assert.equal(text.includes("batch_size"), false);
  if (fallback) assert.equal(text.endsWith("merge_queue: {eta_fallback_s: 10}\n"), true);
  else assert.equal(text.includes("merge_queue"), false);
  const cfg = loadConfig(dir, { HOME: dir, MAESTRO_HOME: dir });
  assert.equal(cfg.dir, join(dir, ".maestro"));
  assert.equal(cfg.mainCheckout, dir);
  assert.equal(cfg.merge_queue.batch_size, 4);
  assert.equal(cfg.merge_queue.eta_fallback_s, fallback ? 10 : 1080);
}

function checkFixture(name: (typeof FIXTURES)[number]): void {
  const dir = join(ROOT, name);
  expectConfig(dir, name === FALLBACK);
  withStore(dir, (store) => {
    if (name === CLAIMED || name === WAIT_ACTIVE || name === WAIT_PROJECTED) expectClaimedShape(store, false);
    else if (name === WAIT_MERGED) expectClaimedShape(store, true);
    else if (name === EMPTY) {
      assert.deepEqual(store.mergeQueue.list({ all: true }), []);
      assert.equal(store.mergeQueue.lock(), undefined);
      assert.deepEqual(store.mergeQueue.batches.recentDurations(20), []);
    } else if (name === DEAD) expectDepth1(store, false);
    else expectDepth1(store, true);
  });
}

function assertNoLeases(): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = realpathSync(path);
        if (!within(ROOT, resolved)) throw new Error(`symlink escapes the sign-off root: ${path}`);
        continue;
      }
      if (entry.name === "leases.db" || entry.name.startsWith("leases.db-")) throw new Error(`leases database created: ${path}`);
      if (entry.name.endsWith(".db") && entry.name !== "maestro.db") throw new Error(`unexpected database ${path}`);
      if (entry.isDirectory()) walk(path);
    }
  };
  walk(ROOT);
}

function replaceFixtures(): void {
  mkdirSync(ROOT, { recursive: true });
  assertSafe(MARKER, "marker");
  writeFileSync(MARKER, MARKER_VALUE);
  for (const name of readdirSync(ROOT)) {
    if (name === basename(MARKER)) continue;
    const path = join(ROOT, name);
    if (lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlinked child ${path}`);
    assertSafe(path, "fixture cleanup");
    rmSync(path, { recursive: true, force: true });
  }
}

function instructions(): void {
  console.log(`# F9 batch ETA sign-off. Fixture root: ${ROOT}`);
  console.log("# queueDriverHealth reports running for ten minutes (DRIVER_STALE_HEARTBEAT_MS). Re-run this script when that window has passed.");
  console.log("# Login: none. Compare tokens to the mockups; entry ids and batch row ids differ from the illustrative ones.");
  for (const name of FIXTURES) {
    const dir = join(ROOT, name);
    console.log("");
    console.log(dir);
    console.log(`HOME=${dir} MAESTRO_HOME=${dir}`);
    console.log(`# cwd: ${dir}`);
    for (const command of COMMANDS[name]) console.log(`# ${command}`);
  }
}

function setup(): void {
  safeRoot();
  replaceFixtures();
  const claimed = join(ROOT, CLAIMED);
  prepare(claimed, CONFIG);
  seedClaimed(claimed);
  for (const name of [WAIT_ACTIVE, WAIT_PROJECTED, WAIT_MERGED]) {
    const dir = join(ROOT, name);
    prepare(dir, CONFIG);
    copyStore(claimed, dir);
  }
  markMerged(join(ROOT, WAIT_MERGED));
  prepare(join(ROOT, DEPTH), CONFIG);
  seedDepth1(join(ROOT, DEPTH), true);
  prepare(join(ROOT, EMPTY), CONFIG);
  withStore(join(ROOT, EMPTY), () => undefined);
  prepare(join(ROOT, DEAD), CONFIG);
  seedDepth1(join(ROOT, DEAD), false);
  prepare(join(ROOT, FALLBACK), FALLBACK_CONFIG);
  seedDepth1(join(ROOT, FALLBACK), true);
  for (const name of FIXTURES) checkFixture(name);
  assertNoLeases();
  instructions();
}

function main(): void {
  if (process.argv.length > 2) {
    console.error(`Usage: node ${HELPER}`);
    process.exit(2);
  }
  setup();
}

main();
