#!/usr/bin/env node
// Spike #197: can several processes on different Node >=24.16 builds share one
// WAL-mode node:sqlite file, using BEGIN IMMEDIATE + busy retry and opening a
// connection per operation, without the WAL growing unchecked?
//
// Throwaway harness. It only touches a fresh mkdtemp directory, never ~/.maestro.
//
//   node scripts/spikes/sqlite-wal-sharing.ts <node-bin> [<node-bin> ...]
//
// Each listed node binary runs WORKERS_PER_BIN worker processes concurrently
// against one database. Findings: .maestro/docs/features/cpu-lease-broker/
// F1-end-to-end-lease-path-for-host-side/spike-197-sqlite-wal.md
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const FORMAT_VERSION = 1;
const CAPACITY = 4; // total lease width the "broker" may grant at once
const OPS = 300; // acquire/release cycles per worker
const WORKERS_PER_BIN = 3;

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = (ms: number): void => {
  Atomics.wait(sleepBuf, 0, 0, ms);
};

const isBusy = (err: unknown): boolean => {
  const code = (err as { errcode?: number }).errcode;
  return typeof code === "number" && (code & 0xff) === 5; // SQLITE_BUSY + extended codes
};

type Stats = { busy: number; maxAttempts: number };

// Open, run fn inside BEGIN IMMEDIATE, commit, close. Any SQLITE_BUSY (at open,
// pragma, BEGIN, or COMMIT) closes the connection and retries with jittered backoff.
function withImmediate<T>(path: string, stats: Stats, fn: (db: DatabaseSync) => T): T {
  for (let attempt = 1; ; attempt++) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { timeout: 0 }); // no built-in busy handler: exercise our retry
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = fn(db);
        db.exec("COMMIT");
        stats.maxAttempts = Math.max(stats.maxAttempts, attempt);
        return out;
      } catch (err) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      if (!isBusy(err)) throw err;
      stats.busy++;
      if (attempt > 2000) throw new Error(`gave up after ${attempt} busy attempts`);
      sleepMs(1 + Math.floor(Math.random() * Math.min(50, attempt * 2)));
    } finally {
      db?.close();
    }
  }
}

function worker(path: string, id: string): void {
  const stats: Stats = { busy: 0, maxAttempts: 0 };
  const sqlite = new DatabaseSync(":memory:").prepare("select sqlite_version() v").get() as { v: string };
  let granted = 0;
  let violations = 0;
  // Writer builds whose rows this worker actually read (live leases or release log).
  const seenBuilds = new Set<string>();
  const lat: number[] = [];
  for (let i = 0; i < OPS; i++) {
    const width = 1 + (i % 2);
    const t0 = performance.now();
    // Admission: re-read reservations and insert the grant in one IMMEDIATE txn.
    const leaseId = withImmediate(path, stats, (db) => {
      const v = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (v !== FORMAT_VERSION) throw new Error(`format version ${v}, expected ${FORMAT_VERSION}`);
      const used = (db.prepare("SELECT coalesce(sum(width),0) used FROM leases").get() as { used: number }).used;
      for (const r of db.prepare("SELECT DISTINCT node FROM leases UNION SELECT node FROM (SELECT node FROM log ORDER BY id DESC LIMIT 50)").all() as { node: string }[]) {
        seenBuilds.add(r.node);
      }
      if (used + width > CAPACITY) return undefined;
      const r = db.prepare("INSERT INTO leases(holder, width, node, sqlite) VALUES (?,?,?,?)")
        .run(id, width, process.version, sqlite.v);
      const after = (db.prepare("SELECT sum(width) used FROM leases").get() as { used: number }).used;
      if (after > CAPACITY) violations++;
      db.prepare("UPDATE counters SET n = n + 1 WHERE name = 'grants'").run();
      return Number(r.lastInsertRowid);
    });
    lat.push(performance.now() - t0);
    if (leaseId === undefined) {
      sleepMs(2);
      continue;
    }
    granted++;
    sleepMs(Math.floor(Math.random() * 4)); // "run" the heavy command
    withImmediate(path, stats, (db) => {
      db.prepare("DELETE FROM leases WHERE id = ?").run(leaseId);
      db.prepare("INSERT INTO log(holder, node) VALUES (?, ?)").run(id, process.version);
    });
  }
  lat.sort((a, b) => a - b);
  const pct = (p: number): number => Number((lat[Math.floor((lat.length - 1) * p)] ?? 0).toFixed(2));
  process.stdout.write(JSON.stringify({
    id, node: process.version, sqlite: sqlite.v, attempts: OPS, granted, violations, ...stats,
    readRowsFromOtherBuilds: [...seenBuilds].filter((n) => n !== process.version).sort(),
    admitP50ms: pct(0.5), admitP99ms: pct(0.99), admitMaxms: pct(1),
  }) + "\n");
}

function init(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS leases(id INTEGER PRIMARY KEY, holder TEXT, width INTEGER, node TEXT, sqlite TEXT);
    CREATE TABLE IF NOT EXISTS counters(name TEXT PRIMARY KEY, n INTEGER);
    CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY, holder TEXT, node TEXT);
    INSERT OR IGNORE INTO counters VALUES ('grants', 0);
    PRAGMA user_version = ${FORMAT_VERSION};
  `);
  db.close();
}

// The -wal file comes and goes: the last connection to close checkpoints and deletes it.
const walSize = (path: string): number => {
  try {
    return statSync(`${path}-wal`).size;
  } catch {
    return 0;
  }
};

async function runPhase(label: string, path: string, bins: string[], pin: boolean): Promise<void> {
  const self = fileURLToPath(import.meta.url);
  let pinDb: DatabaseSync | undefined;
  if (pin) {
    // Contrast: one long-lived connection holding an open read snapshot stops
    // checkpoints from resetting the WAL.
    pinDb = new DatabaseSync(path);
    pinDb.exec("BEGIN");
    pinDb.prepare("SELECT count(*) FROM leases").get();
  }
  let maxWal = 0;
  const sampler = setInterval(() => { maxWal = Math.max(maxWal, walSize(path)); }, 5);
  const start = Date.now();
  const results: unknown[] = [];
  await Promise.all(bins.flatMap((bin, b) => Array.from({ length: WORKERS_PER_BIN }, (_, w) =>
    new Promise<void>((resolve, reject) => {
      // Separate cwd per worker stands in for unrelated checkouts/projects.
      const cwd = mkdtempSync(join(tmpdir(), "maestro-spike-proj-"));
      const child = spawn(bin, ["--no-warnings", self, "worker", path, `${label}-b${b}w${w}`], { cwd, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d: Buffer) => { out += d; });
      child.on("exit", (code) => {
        rmSync(cwd, { recursive: true, force: true });
        if (code !== 0) return reject(new Error(`worker ${bin} exited ${code}`));
        if (!out.trim()) return reject(new Error(`worker ${bin} exited 0 with no report (sandboxed spawn?)`));
        results.push(JSON.parse(out));
        resolve();
      });
    }))));
  clearInterval(sampler);
  const walWithPinOpen = walSize(path);
  pinDb?.exec("COMMIT");
  pinDb?.close();
  const check = new DatabaseSync(path);
  const integrity = (check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
  const grants = (check.prepare("SELECT n FROM counters WHERE name='grants'").get() as { n: number }).n;
  const released = (check.prepare("SELECT count(*) c FROM log").get() as { c: number }).c;
  const leftover = (check.prepare("SELECT count(*) c FROM leases").get() as { c: number }).c;
  const mode = (check.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  check.close();
  const sumGranted = (results as { granted: number }[]).reduce((s, r) => s + r.granted, 0);
  console.log(JSON.stringify({
    phase: label, pinnedReader: pin, ms: Date.now() - start, journalMode: mode, integrity,
    grantsCounter: grants, sumGranted, releasesLogged: released, leftoverLeases: leftover,
    maxWalBytes: maxWal, walBytesBeforePinClosed: walWithPinOpen, walBytesAfterAllClosed: walSize(path),
    walFileExistsAfterAllClosed: existsSync(`${path}-wal`),
  }));
  for (const r of results) console.log("  " + JSON.stringify(r));
}

// Crash holder: take the write lock, write an uncommitted row, then wait to be SIGKILLed.
function hold(path: string): void {
  const db = new DatabaseSync(path, { timeout: 0 });
  db.exec("BEGIN IMMEDIATE");
  db.prepare("INSERT INTO leases(holder, width, node, sqlite) VALUES ('crashed', 1, ?, '')").run(process.version);
  process.stdout.write("locked\n");
  setInterval(() => {}, 1000);
}

async function crashPhase(path: string, bin: string): Promise<void> {
  const self = fileURLToPath(import.meta.url);
  const child = spawn(bin, ["--no-warnings", self, "hold", path], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
  const stats: Stats = { busy: 0, maxAttempts: 0 };
  let blockedWhileHeld = false;
  try {
    withImmediateOnce(path);
  } catch (err) {
    blockedWhileHeld = isBusy(err);
  }
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  const t0 = performance.now();
  const crashedRows = withImmediate(path, stats, (db) =>
    (db.prepare("SELECT count(*) c FROM leases WHERE holder='crashed'").get() as { c: number }).c);
  const db = new DatabaseSync(path);
  const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
  db.close();
  console.log(JSON.stringify({
    phase: "sigkill-holder", holderNode: execVersion(bin), blockedWhileHeld, crashedRowsVisible: crashedRows,
    retriesAfterKill: stats.busy, acquireAfterKillMs: Number((performance.now() - t0).toFixed(2)), integrity,
  }));
}

function withImmediateOnce(path: string): void {
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}

const execVersion = (bin: string): string => execFileSync(bin, ["--version"]).toString().trim();

// -wal and -shm take their mode from the main db file, so chmod it before first WAL open.
function modes(dir: string, path: string): Record<string, string> {
  const out: Record<string, string> = { dir: (statSync(dir).mode & 0o777).toString(8) };
  for (const f of ["", "-wal", "-shm"]) {
    try {
      out[`db${f}`] = (statSync(path + f).mode & 0o777).toString(8);
    } catch {
      out[`db${f}`] = "absent";
    }
  }
  return out;
}

async function main(): Promise<void> {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "worker") return worker(rest[0]!, rest[1]!);
  if (mode === "hold") return hold(rest[0]!);
  const bins = [mode, ...rest].filter((b): b is string => !!b);
  if (bins.length === 0) throw new Error("usage: sqlite-wal-sharing.ts <node-bin> [<node-bin> ...]");
  const root = mkdtempSync(join(tmpdir(), "maestro-spike-197-"));
  try {
    const dir = join(root, ".maestro");
    mkdirSync(dir, { mode: 0o700 });
    const path = join(dir, "leases.db");
    const umaskOnly = join(dir, "umask.db");
    const u = new DatabaseSync(umaskOnly);
    u.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1);");
    console.log(JSON.stringify({ phase: "modes-default-umask", ...modes(dir, umaskOnly) }));
    u.close();
    closeSync(openSync(path, "a", 0o600)); // create 0600 before SQLite opens it
    init(path);
    const keep = new DatabaseSync(path); // keep -wal/-shm present while we stat them
    keep.prepare("SELECT 1").get();
    console.log(JSON.stringify({ phase: "modes-precreated-0600", ...modes(dir, path) }));
    keep.close();
    for (const phase of [["per-op-open", false], ["pinned-reader", true]] as const) {
      await runPhase(phase[0], path, bins, phase[1]);
    }
    for (const bin of bins) await crashPhase(path, bin);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
