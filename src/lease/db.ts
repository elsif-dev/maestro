import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { admissionChoice } from "./admission.ts";
import type { HostProbe } from "../routing/probe.ts";

export type LeaseDeps = {
  env: Record<string, string>;
  homedir: () => string;
  now: () => number;
  procStart: (pid: number) => string | null;
  bootId: () => string | null;
  readMounts: () => string | null;
  hostProbe: HostProbe;
};
export type Holder = { pid: number; start: string; bootId: string };
export type AdmitRequest = {
  runId: string; attemptN: number; checkout: string;
  commands: { kind: "setup" | "prepare" | "test"; command: string }[];
  width: number; rssBytes: number; priority: number;
  holder: Holder; proof: string; waitUntil: number | null;
};

const VERSION = 1;
const NETWORK_FS = new Set(["nfs", "nfs4", "cifs", "smb3", "fuse.sshfs", "fuse.rclone"]);
const BUSY_TEXT = (path: string) => `maestro: lease database ${path} remained busy beyond the 5s retry budget; inspect for another active Maestro process, then retry dispatch.`;
const schema = `CREATE TABLE lease (
 id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, attempt_n INTEGER NOT NULL, checkout TEXT NOT NULL,
 commands TEXT NOT NULL, width INTEGER NOT NULL, rss_bytes INTEGER NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('queued', 'granted')), priority INTEGER NOT NULL DEFAULT 0,
 kind TEXT NOT NULL DEFAULT 'prefix', enqueued_at INTEGER NOT NULL, granted_at INTEGER,
 holder_pid INTEGER NOT NULL, holder_start TEXT NOT NULL, boot_id TEXT NOT NULL, proof TEXT NOT NULL,
 wait_until INTEGER, UNIQUE (run_id, attempt_n, kind)
) STRICT`;

export function newProof(): string {
  return randomBytes(32).toString("hex");
}

function errorCode(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "errcode" in error ? Number((error as { errcode: unknown }).errcode) : undefined;
}
function isBusy(error: unknown): boolean { const code = errorCode(error); return code !== undefined && (code & 0xff) === 5; }
function assertMount(path: string, deps: LeaseDeps): void {
  const mounts = deps.readMounts();
  if (mounts === null) throw new Error(`maestro: lease database ${path} is on a non-local or unverified filesystem (unknown); move MAESTRO_HOME to a local filesystem and retry.`);
  const decoded = (value: string) => value.replace(/\\([0-7]{3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)));
  const target = resolve(path);
  let best: { point: string; type: string } | undefined;
  for (const line of mounts.split("\n")) {
    const fields = line.split(" ");
    if (fields.length < 3) continue;
    const point = resolve(decoded(fields[1]!));
    if ((target === point || target.startsWith(point.endsWith("/") ? point : point + "/")) && (!best || point.length > best.point.length)) best = { point, type: fields[2]! };
  }
  const type = best?.type ?? "unknown";
  if (!best || NETWORK_FS.has(type)) throw new Error(`maestro: lease database ${path} is on a non-local or unverified filesystem (${type}); move MAESTRO_HOME to a local filesystem and retry.`);
}
function prepare(path: string, deps: LeaseDeps): void {
  if (!isAbsolute(path)) throw new Error("lease database path must be absolute");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (((statSync(dirname(path)).mode & 0o777) & ~0o700) !== 0) chmodSync(dirname(path), 0o700);
  assertMount(path, deps);
  closeSync(openSync(path, "a", 0o600));
  for (const file of [path, path + "-wal", path + "-shm"]) {
    if (existsSync(file) && (statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
  }
}
function checkVersion(db: DatabaseSync, path: string): number {
  const found = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (found > VERSION) throw new Error(`maestro: lease database ${path} has format version ${found}, newer than supported version 1; upgrade Maestro before retrying.`);
  if (found === 0) {
    const exists = Number((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='lease'").get() as { n: number }).n) > 0;
    if (exists) throw new Error(`maestro: lease database ${path} has an incomplete version-0 format; preserve or move the file, then restore a supported lease database before retrying.`);
  }
  return found;
}
function connection(path: string, deps: LeaseDeps): DatabaseSync {
  prepare(path, deps);
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    const version = checkVersion(db, path);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec("BEGIN IMMEDIATE");
    if (version === 0) { db.exec(schema); db.exec("PRAGMA user_version = 1"); }
    return db;
  } catch (error) { db.close(); throw error; }
}
function run<T>(path: string, deps: LeaseDeps, action: (db: DatabaseSync) => T): T {
  const started = deps.now();
  for (;;) {
    let db: DatabaseSync | undefined;
    try {
      db = connection(path, deps);
      const result = action(db);
      db.exec("COMMIT");
      db.close();
      return result;
    } catch (error) {
      try { db?.exec("ROLLBACK"); } catch { /* transaction may not have started */ }
      try { db?.close(); } catch { /* already closed */ }
      if (!isBusy(error)) throw error;
      if (deps.now() - started >= 5_000) throw new Error(BUSY_TEXT(path));
      // A short synchronous pause keeps each operation self-contained and releases its connection.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1 + Math.floor(Math.random() * 50));
    }
  }
}
function boot(path: string, deps: LeaseDeps): string {
  const id = deps.bootId();
  if (id === null) throw new Error(`maestro: cannot read the system boot id while opening lease database ${path}; restore access to /proc/sys/kernel/random/boot_id and retry.`);
  return id;
}
function rows(db: DatabaseSync, projection = "*") { return db.prepare(`SELECT ${projection} FROM lease ORDER BY priority DESC, enqueued_at ASC, id ASC`).all() as Array<Record<string, unknown>>; }
function alive(row: Record<string, unknown>, deps: LeaseDeps, bootId: string): boolean {
  const pid = Number(row.holder_pid);
  const start = deps.procStart(pid);
  return start !== null && start === String(row.holder_start) && row.boot_id === bootId;
}
export type LeaseSummaryRow = {
  run_id: string | null;
  attempt_n: number | null;
  checkout: string;
  commands: unknown[];
  width: number;
  rss_bytes: number;
  state: "granted" | "queued" | "released";
  priority: number;
  kind: string;
  enqueued_at: number;
  granted_at: number | null;
  holder_pid: number;
  wait_until: number | null;
  position?: number;
  command_key?: string;
};
export type LeaseSummary = { holders: LeaseSummaryRow[]; queue: LeaseSummaryRow[] };

/** Read a machine-wide lease snapshot without initializing or mutating the lease store. */
export function readLeaseSummary(path: string, deps: LeaseDeps): LeaseSummary {
  if (!existsSync(path)) return { holders: [], queue: [] };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    checkVersion(db, path);
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lease'").get();
    if (!table) throw new Error(`maestro: lease database ${path} has no lease table; restore a supported lease database before retrying.`);
    const columns = new Set((db.prepare("PRAGMA table_info(lease)").all() as Array<{ name: string }>).map((column) => column.name));
    const selected = ["id", "run_id", "attempt_n", "checkout", "commands", "width", "rss_bytes", "state", "priority", "kind", "enqueued_at", "granted_at", "holder_pid", "holder_start", "boot_id", "wait_until"];
    for (const name of ["id", "run_id", "attempt_n", "checkout", "commands", "width", "rss_bytes", "state", "priority", "enqueued_at", "holder_pid", "holder_start", "boot_id"]) {
      if (!columns.has(name)) throw new Error(`maestro: lease database ${path} is missing required lease column ${name}.`);
    }
    const projection = selected.filter((name) => columns.has(name));
    if (columns.has("command_key")) projection.push("command_key");
    db.exec("BEGIN");
    const raw = rows(db, projection.join(", "));
    const currentBoot = boot(path, deps);
    const holders: LeaseSummaryRow[] = [];
    const queue: LeaseSummaryRow[] = [];
    let position = 0;
    for (const row of raw) {
      const live = alive(row, deps, currentBoot);
      const state = live ? row.state as "granted" | "queued" : "released";
      const item: LeaseSummaryRow = {
        run_id: row.run_id === null ? null : String(row.run_id),
        attempt_n: row.attempt_n === null ? null : Number(row.attempt_n),
        checkout: String(row.checkout),
        commands: JSON.parse(String(row.commands)) as unknown[],
        width: Number(row.width), rss_bytes: Number(row.rss_bytes), state,
        priority: Number(row.priority), kind: String(row.kind ?? "prefix"),
        enqueued_at: Number(row.enqueued_at), granted_at: row.granted_at == null ? null : Number(row.granted_at),
        holder_pid: Number(row.holder_pid), wait_until: row.wait_until == null ? null : Number(row.wait_until),
      };
      if (row.command_key != null) item.command_key = String(row.command_key);
      if (row.state === "granted") holders.push(item);
      else if (row.state === "queued") {
        if (live) item.position = ++position;
        queue.push(item);
      } else throw new Error(`maestro: lease database ${path} has invalid lease state.`);
    }
    db.exec("COMMIT");
    return { holders, queue };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active read transaction */ }
    throw error;
  } finally { db.close(); }
}
function reclaim(db: DatabaseSync, deps: LeaseDeps, currentBoot: string): void {
  for (const row of rows(db)) if (!alive(row, deps, currentBoot)) db.prepare("DELETE FROM lease WHERE id = ?").run(Number(row.id));
}
function promote(db: DatabaseSync, deps: LeaseDeps, cap: number | undefined): void {
  const ordered = rows(db);
  const granted = ordered.filter((r) => r.state === "granted");
  const live = () => granted.map((r) => ({ width: Number(r.width), rssBytes: Number(r.rss_bytes) }));
  for (const row of ordered.filter((r) => r.state === "queued")) {
    const req = { width: Number(row.width), rssBytes: Number(row.rss_bytes) };
    if (admissionChoice(deps.hostProbe, cap, live(), req) !== "grant") break;
    db.prepare("UPDATE lease SET state = 'granted', granted_at = ? WHERE id = ? AND state = 'queued'").run(deps.now(), Number(row.id));
    granted.push({ ...row, state: "granted" });
  }
}
function position(db: DatabaseSync, id: number): number {
  const target = rows(db).find((r) => Number(r.id) === id);
  if (!target) return 0;
  return rows(db).filter((r) => r.state === "queued" && (Number(r.priority) > Number(target.priority) || (r.priority === target.priority && (Number(r.enqueued_at) < Number(target.enqueued_at) || (r.enqueued_at === target.enqueued_at && Number(r.id) <= id))))).length;
}
function outcome(db: DatabaseSync, id: number): { state: "granted"; id: number } | { state: "queued"; id: number; position: number } {
  const row = db.prepare("SELECT state FROM lease WHERE id = ?").get(id) as { state: "queued" | "granted" };
  return row.state === "granted" ? { state: "granted", id } : { state: "queued", id, position: position(db, id) };
}

export function openLease(dbPath: string, deps: LeaseDeps): void {
  run(dbPath, deps, () => undefined);
}
export function admit(dbPath: string, deps: LeaseDeps, request: AdmitRequest, cap: number | undefined): { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number } | { ok: "rejected"; reason: "lease wider than capacity" } {
  if (request.proof.length === 0) throw new Error("lease proof must be a non-empty string");
  const currentBoot = boot(dbPath, deps);
  return run(dbPath, deps, (db) => {
    reclaim(db, deps, currentBoot);
    promote(db, deps, cap);
    const currentRows = rows(db);
    const liveRows = currentRows.filter((r) => r.state === "granted").map((r) => ({ width: Number(r.width), rssBytes: Number(r.rss_bytes) }));
    const choice = admissionChoice(deps.hostProbe, cap, liveRows, request);
    if (choice === "reject") return { ok: "rejected", reason: "lease wider than capacity" };
    const granted = !currentRows.some((r) => r.state === "queued") && choice === "grant";
    const normalized = request.commands.map((c) => ({ ...c, command: c.command.trim().replace(/\s+/g, " ") }));
    const result = db.prepare("INSERT INTO lease (run_id, attempt_n, checkout, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      request.runId, request.attemptN, request.checkout, JSON.stringify(normalized), request.width, request.rssBytes,
      granted ? "granted" : "queued", request.priority, deps.now(), granted ? deps.now() : null,
      request.holder.pid, request.holder.start, request.holder.bootId, request.proof, request.waitUntil,
    );
    const id = Number(result.lastInsertRowid);
    return granted ? { ok: "granted", id } : { ok: "queued", id, position: position(db, id) };
  });
}
export function poll(dbPath: string, deps: LeaseDeps, key: { runId: string; attemptN: number }, cap: number | undefined): { state: "granted"; id: number } | { state: "queued"; id: number; position: number } | { state: "missing" } {
  const currentBoot = boot(dbPath, deps);
  return run(dbPath, deps, (db) => {
    reclaim(db, deps, currentBoot);
    promote(db, deps, cap);
    const row = db.prepare("SELECT id FROM lease WHERE run_id = ? AND attempt_n = ? AND kind = 'prefix'").get(key.runId, key.attemptN) as { id: number } | undefined;
    return row ? outcome(db, Number(row.id)) : { state: "missing" };
  });
}
export function readPrefixRow(dbPath: string, deps: LeaseDeps, runId: string, attemptN: number): { id: number; state: "queued" | "granted"; holderPid: number; holderStart: string; bootId: string; proof: string; waitUntil: number | null } | undefined {
  return run(dbPath, deps, (db) => {
    const row = db.prepare("SELECT id, state, holder_pid, holder_start, boot_id, proof, wait_until FROM lease WHERE run_id = ? AND attempt_n = ? AND kind = 'prefix'").get(runId, attemptN) as Record<string, unknown> | undefined;
    return row ? { id: Number(row.id), state: row.state as "queued" | "granted", holderPid: Number(row.holder_pid), holderStart: String(row.holder_start), bootId: String(row.boot_id), proof: String(row.proof), waitUntil: row.wait_until === null ? null : Number(row.wait_until) } : undefined;
  });
}
export function adopt(dbPath: string, deps: LeaseDeps, id: number, proof: string, pid: number): { updated: boolean } {
  const start = deps.procStart(pid);
  const currentBoot = deps.bootId();
  if (start === null || currentBoot === null) return { updated: false };
  return run(dbPath, deps, (db) => ({ updated: Number(db.prepare("UPDATE lease SET holder_pid = ?, holder_start = ?, boot_id = ? WHERE id = ? AND state = 'granted' AND proof = ?").run(pid, start, currentBoot, id, proof).changes) === 1 }));
}
export function release(dbPath: string, deps: LeaseDeps, proof: string): { deleted: boolean } {
  return run(dbPath, deps, (db) => ({ deleted: Number(db.prepare("DELETE FROM lease WHERE proof = ?").run(proof).changes) > 0 }));
}
export function conditionalRelease(dbPath: string, deps: LeaseDeps, id: number, holder: Holder): "released" | "not-holder" | "gone" {
  return run(dbPath, deps, (db) => {
    const result = db.prepare("DELETE FROM lease WHERE id = ? AND holder_pid = ? AND holder_start = ? AND boot_id = ?").run(id, holder.pid, holder.start, holder.bootId);
    if (Number(result.changes)) return "released";
    return db.prepare("SELECT id FROM lease WHERE id = ?").get(id) ? "not-holder" : "gone";
  });
}
export function compareAndSetHolder(dbPath: string, deps: LeaseDeps, id: number, from: Holder, to: Holder): "transferred" | "miss" {
  return run(dbPath, deps, (db) => Number(db.prepare("UPDATE lease SET holder_pid = ?, holder_start = ?, boot_id = ? WHERE id = ? AND holder_pid = ? AND holder_start = ? AND boot_id = ?").run(to.pid, to.start, to.bootId, id, from.pid, from.start, from.bootId).changes) === 1 ? "transferred" : "miss");
}
export function deleteByRun(dbPath: string, deps: LeaseDeps, runId: string, attemptN: number): { deleted: boolean } {
  return run(dbPath, deps, (db) => ({ deleted: Number(db.prepare("DELETE FROM lease WHERE run_id = ? AND attempt_n = ? AND kind = 'prefix'").run(runId, attemptN).changes) > 0 }));
}
export function classify(dbPath: string, deps: LeaseDeps, runId: string, attemptN: number): { waiter: "live"; position: number } | { waiter: "dead" } | { error: string } {
  try {
    const currentBoot = boot(dbPath, deps);
    return run(dbPath, deps, (db) => {
      const all = rows(db);
      const row = all.find((r) => r.run_id === runId && Number(r.attempt_n) === attemptN && r.kind === "prefix");
      if (!row || !alive(row, deps, currentBoot)) return { waiter: "dead" };
      return { waiter: "live", position: row.state === "queued" ? position(db, Number(row.id)) : 0 };
    });
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}
