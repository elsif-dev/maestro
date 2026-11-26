import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { admissionChoice, effectiveThreshold, queueReason, readSnapshot } from "./admission.ts";
import { profileKey } from "./command-key.ts";
import { PROFILE_SAMPLE_CAP, PROFILE_WINDOW_MS } from "./profile.ts";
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
  estDurationMs?: number | null;
  holder: Holder; proof: string; waitUntil: number | null;
};

export type ExplicitCommand = { kind: "explicit"; command: string };
export type ExplicitAdmitRequest = {
  ownerKey: string; checkout: string; command: string; commands: ExplicitCommand[];
  width: number; rssBytes: number; priority: number;
  estDurationMs?: number | null;
  runId: string | null; attemptN: number | null;
  holder: Holder; proof: string; waitUntil: number | null;
};
export type ExplicitOutcome = { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number } | { ok: "rejected"; reason: "lease wider than capacity" | "lease threshold unknown" } | { ok: "refused"; reason: "at capacity" | "lease wider than capacity" | "lease threshold unknown" };
export type ExplicitPollResult = { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number } | { ok: "receipt"; id: number; state: "cancelled" | "released" | "expired" | "reclaimed" } | { ok: "unavailable" };
export type ExplicitActionResult = { ok: "cancelled" | "released"; id: number } | { ok: "receipt"; id: number; state: "cancelled" | "released" | "expired" | "reclaimed" } | { ok: "error"; reason: string } | { ok: "unavailable" };
export const LEASE_UNAVAILABLE = "lease unavailable to this owner";
export const LEASE_ALREADY_GRANTED = "lease already granted; call lease_release";
export const LEASE_IS_QUEUED = "lease is queued; call lease_cancel";
export const LEASE_THRESHOLD_UNKNOWN = "lease threshold unknown";
export const LEASE_WIDER_THAN_CAPACITY = "lease wider than capacity";

const VERSION = 1;
const NETWORK_FS = new Set(["nfs", "nfs4", "cifs", "smb3", "fuse.sshfs", "fuse.rclone", "smbfs", "afpfs", "webdav", "osxfuse", "macfuse", "fusefs", "ftp"]);
const BUSY_TEXT = (path: string) => `maestro: lease database ${path} remained busy beyond the 5s retry budget; inspect for another active Maestro process, then retry dispatch.`;
const schema = `CREATE TABLE lease (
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
) STRICT`;

export const MAX_HEAD_BYPASS = 3;
export const PACK_MAX_DURATION_MS = 5 * 60 * 1000;

// Additive minor-3 shape. No REFERENCES: lease_sample survives independently of the lease row
// and a concurrent older build must still be able to read/write the base tables.
const MINOR_3_COLUMNS = [
  "est_duration_ms INTEGER",
  "checkpoint_at INTEGER",
  "checkpoint_wall_ms INTEGER",
  "checkpoint_cpu_ms INTEGER",
  "checkpoint_peak_cores REAL",
  "checkpoint_rss_bytes INTEGER",
  "held_back_reason TEXT",
  "bypass_count INTEGER NOT NULL DEFAULT 0",
];
const MINOR_3_SAMPLE_SCHEMA = `CREATE TABLE IF NOT EXISTS lease_sample (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lease_id INTEGER,
  checkout TEXT NOT NULL,
  profile_key TEXT NOT NULL,
  command TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  wall_ms INTEGER NOT NULL,
  cpu_ms INTEGER NOT NULL,
  peak_cores REAL NOT NULL,
  avg_cores REAL NOT NULL,
  peak_rss_bytes INTEGER NOT NULL,
  complete INTEGER NOT NULL,
  terminal TEXT NOT NULL CHECK (terminal IN ('exec','reclaimed'))
) STRICT;
CREATE INDEX IF NOT EXISTS lease_sample_recent ON lease_sample(checkout, profile_key, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS lease_sample_lease_id ON lease_sample(lease_id) WHERE lease_id IS NOT NULL`;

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
    // Another process's last connection close deletes the sidecars at any moment, so a sidecar
    // that vanishes between the check and the chmod is gone, not an error (#277).
    try { if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
function checkVersion(db: DatabaseSync, path: string): number {
  const found = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  const newer = () => new Error(`maestro: lease database ${path} has format version ${found}, newer than supported version 1; upgrade Maestro before retrying.`);
  if (found > 2) throw newer();
  if (found === 2) {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    const names = new Set(tables.map((table) => table.name));
    const expected = ["id", "kind", "owner_key", "run_id", "attempt_n", "checkout", "command_key", "commands", "width", "rss_bytes", "state", "priority", "enqueued_at", "granted_at", "holder_pid", "holder_start", "boot_id", "proof", "wait_until"];
    const columns = names.has("lease") ? (db.prepare("PRAGMA table_info(lease)").all() as Array<{ name: string }>).map((column) => column.name) : [];
    const receiptColumns = names.has("explicit_receipt") ? (db.prepare("PRAGMA table_info(explicit_receipt)").all() as Array<{ name: string }>).map((column) => column.name) : [];
    // A restored format-2 file may already carry some or all of the additive minor-3 columns.
    const additive = new Set(MINOR_3_COLUMNS.map((definition) => definition.split(" ")[0]!));
    const shapeOk = columns.length >= expected.length && expected.every((name, index) => columns[index] === name) &&
      columns.slice(expected.length).every((name) => additive.has(name));
    if (!names.has("lease") || !names.has("explicit_receipt") || names.has("lease_meta") ||
      !shapeOk || receiptColumns.join(",") !== "lease_id,owner_key,terminal_state,ended_at") throw newer();
  }
  if (found === 0) {
    const exists = Number((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='lease'").get() as { n: number }).n) > 0;
    if (exists) throw new Error(`maestro: lease database ${path} has an incomplete version-0 format; preserve or move the file, then restore a supported lease database before retrying.`);
  }
  return found;
}
function tableExists(db: DatabaseSync, name: string): boolean {
  return Number((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name) as { n: number }).n) > 0;
}
function minorVersion(db: DatabaseSync): number {
  if (!tableExists(db, "lease_meta")) return 1;
  const row = db.prepare("SELECT value FROM lease_meta WHERE key='minor'").get() as { value: number } | undefined;
  return row?.value ?? 1;
}
function connection(path: string, deps: LeaseDeps): DatabaseSync {
  prepare(path, deps);
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    const version = checkVersion(db, path);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec("BEGIN IMMEDIATE");
    if (version === 0) {
      db.exec(schema);
      db.exec("CREATE TABLE lease_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT; INSERT INTO lease_meta (key, value) VALUES ('minor', 2); PRAGMA user_version = 1");
    } else if (version === 1 && minorVersion(db) < 2) {
      db.exec("ALTER TABLE lease RENAME TO lease_v1");
      db.exec(schema);
      db.exec("INSERT INTO lease (id, kind, owner_key, run_id, attempt_n, checkout, command_key, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until) SELECT id, 'prefix', NULL, run_id, attempt_n, checkout, NULL, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until FROM lease_v1");
      db.exec("DROP TABLE lease_v1; CREATE TABLE IF NOT EXISTS lease_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT; INSERT INTO lease_meta (key, value) VALUES ('minor', 2) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value); PRAGMA user_version = 1");
    } else if (version === 2) {
      db.exec("CREATE TABLE IF NOT EXISTS lease_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT; INSERT INTO lease_meta (key, value) VALUES ('minor', 2) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value); PRAGMA user_version = 1");
    }
    // One additive pass for every starting point. A database already at minor 3 (possibly
    // written by another Maestro build sharing this file) skips all DDL entirely.
    if (minorVersion(db) < 3) {
      const present = new Set((db.prepare("PRAGMA table_info(lease)").all() as Array<{ name: string }>).map((column) => column.name));
      for (const definition of MINOR_3_COLUMNS) {
        const name = definition.split(" ")[0]!;
        if (!present.has(name)) db.exec(`ALTER TABLE lease ADD COLUMN ${definition}`);
      }
      db.exec(MINOR_3_SAMPLE_SCHEMA);
      db.prepare("INSERT INTO lease_meta (key, value) VALUES ('minor', 3) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    }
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
  if (id === null) throw new Error(`maestro: cannot read the system boot id while opening lease database ${path}; restore access to /proc/sys/kernel/random/boot_id on Linux or sysctl kern.boottime on macOS and retry.`);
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
  est_cores: number;
  est_rss: number;
  position?: number;
  command_key?: string;
  est_duration?: number;
  held_back_reason?: string;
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
    const selected = ["id", "run_id", "attempt_n", "checkout", "commands", "width", "rss_bytes", "state", "priority", "kind", "enqueued_at", "granted_at", "holder_pid", "holder_start", "boot_id"];
    for (const name of ["id", "run_id", "attempt_n", "checkout", "commands", "width", "rss_bytes", "state", "priority", "enqueued_at", "holder_pid", "holder_start", "boot_id"]) {
      if (!columns.has(name)) throw new Error(`maestro: lease database ${path} is missing required lease column ${name}.`);
    }
    const projection = selected.filter((name) => columns.has(name));
    if (columns.has("command_key")) projection.push("command_key");
    if (columns.has("est_duration_ms")) projection.push("est_duration_ms");
    if (columns.has("held_back_reason")) projection.push("held_back_reason");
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
        holder_pid: Number(row.holder_pid),
        est_cores: Number(row.width), est_rss: Number(row.rss_bytes),
      };
      if (row.command_key != null) item.command_key = String(row.command_key);
      // The column itself may be absent in a database written by an older build.
      if (columns.has("est_duration_ms") && row.est_duration_ms != null) item.est_duration = Number(row.est_duration_ms);
      if (columns.has("held_back_reason") && row.held_back_reason != null) item.held_back_reason = String(row.held_back_reason);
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
  for (const row of rows(db)) if (!alive(row, deps, currentBoot)) {
    if (row.kind === "explicit") receipt(db, Number(row.id), String(row.owner_key), "reclaimed", deps.now());
    // A holder reclaimed before any checkpoint was written has nothing to preserve. Both this
    // insert and lease exec's own finish use INSERT OR IGNORE on lease_id, so a dying --attach
    // holder cannot produce two samples for the same lease.
    if (row.checkpoint_at != null) {
      const wallMs = Number(row.checkpoint_wall_ms ?? 0);
      const cpuMs = Number(row.checkpoint_cpu_ms ?? 0);
      const endedAt = Number(row.checkpoint_at);
      insertSampleRow(db, {
        leaseId: Number(row.id),
        checkout: String(row.checkout),
        profileKey: profileKey(String(row.command_key ?? "")),
        command: String(row.command_key ?? ""),
        startedAt: endedAt - wallMs,
        endedAt,
        wallMs,
        cpuMs,
        peakCores: Number(row.checkpoint_peak_cores ?? 0),
        avgCores: wallMs > 0 ? cpuMs / wallMs : 0,
        peakRssBytes: Number(row.checkpoint_rss_bytes ?? 0),
        complete: 0,
        terminal: "reclaimed",
      });
    }
    db.prepare("DELETE FROM lease WHERE id = ?").run(Number(row.id));
  }
}
type ReceiptState = "cancelled" | "released" | "expired" | "reclaimed";
function receipt(db: DatabaseSync, id: number, owner: string, state: ReceiptState, now: number): void {
  db.prepare("INSERT OR REPLACE INTO explicit_receipt (lease_id, owner_key, terminal_state, ended_at) VALUES (?, ?, ?, ?)").run(id, owner, state, now);
}
function pruneAndExpire(db: DatabaseSync, deps: LeaseDeps): void {
  const now = deps.now();
  const expired = db.prepare("SELECT id, owner_key FROM lease WHERE kind='explicit' AND state='queued' AND wait_until IS NOT NULL AND wait_until <= ?").all(now) as Array<{ id: number; owner_key: string }>;
  for (const row of expired) {
    receipt(db, Number(row.id), String(row.owner_key), "expired", now);
    db.prepare("DELETE FROM lease WHERE id = ?").run(Number(row.id));
  }
  db.prepare("DELETE FROM explicit_receipt WHERE ended_at <= ?").run(now - 7 * 24 * 60 * 60 * 1000);
}
function promote(db: DatabaseSync, deps: LeaseDeps, cap: number | undefined): void {
  const ordered = rows(db);
  const granted = ordered.filter((r) => r.state === "granted");
  const live = () => granted.map((r) => ({ width: Number(r.width), rssBytes: Number(r.rss_bytes) }));
  const fits = (row: Record<string, unknown>) => admissionChoice(deps.hostProbe, cap, live(), {
    width: Number(row.width), rssBytes: Number(row.rss_bytes),
  }) === "grant";
  const grant = (row: Record<string, unknown>) => {
    db.prepare("UPDATE lease SET state = 'granted', granted_at = ?, held_back_reason = NULL WHERE id = ? AND state = 'queued'")
      .run(deps.now(), Number(row.id));
    granted.push({ ...row, state: "granted" });
  };
  const queued = ordered.filter((r) => r.state === "queued");
  const head = queued[0];
  if (!head) return;
  if (fits(head)) {
    // Head fits: today's stop-at-first-miss order is unchanged for the rest of the queue.
    grant(head);
    for (const row of queued.slice(1)) {
      if (!fits(row)) break;
      grant(row);
    }
  } else if (Number(head.bypass_count ?? 0) < MAX_HEAD_BYPASS) {
    // The blocked head is skipped, but only for known-short rows. Reserving the head's own
    // width here would make packing impossible, so it is deliberately not added to `granted`.
    const headDuration = head.est_duration_ms == null ? null : Number(head.est_duration_ms);
    let packed = 0;
    for (const row of queued.slice(1)) {
      const duration = row.est_duration_ms == null ? null : Number(row.est_duration_ms);
      if (duration === null || !(duration <= PACK_MAX_DURATION_MS || (headDuration !== null && duration < headDuration))) break;
      if (!fits(row)) break;
      grant(row);
      packed += 1;
    }
    if (packed > 0) db.prepare("UPDATE lease SET bypass_count = bypass_count + 1 WHERE id = ?").run(Number(head.id));
  }
  setQueueReasons(db, deps, cap);
}
function setQueueReasons(db: DatabaseSync, deps: LeaseDeps, cap: number | undefined): void {
  const all = rows(db);
  const granted = all.filter((r) => r.state === "granted").map((r) => ({ width: Number(r.width), rssBytes: Number(r.rss_bytes) }));
  for (const row of all.filter((r) => r.state === "queued")) {
    const request = { width: Number(row.width), rssBytes: Number(row.rss_bytes) };
    const reason = admissionChoice(deps.hostProbe, cap, granted, request) === "grant"
      ? "behind queued head" : queueReason(deps.hostProbe, cap, granted, request);
    db.prepare("UPDATE lease SET held_back_reason = ? WHERE id = ?").run(reason, Number(row.id));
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
    pruneAndExpire(db, deps);
    promote(db, deps, cap);
    const currentRows = rows(db);
    const liveRows = currentRows.filter((r) => r.state === "granted").map((r) => ({ width: Number(r.width), rssBytes: Number(r.rss_bytes) }));
    const choice = admissionChoice(deps.hostProbe, cap, liveRows, request);
    if (choice === "reject") return { ok: "rejected", reason: "lease wider than capacity" };
    const granted = !currentRows.some((r) => r.state === "queued") && choice === "grant";
    const normalized = request.commands.map((c) => ({ ...c, command: c.command.trim().replace(/\s+/g, " ") }));
    const reason = granted ? null : choice === "grant" ? "behind queued head" : queueReason(deps.hostProbe, cap, liveRows, request);
    const result = db.prepare("INSERT INTO lease (run_id, attempt_n, checkout, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until, est_duration_ms, held_back_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      request.runId, request.attemptN, request.checkout, JSON.stringify(normalized), request.width, wholeBytes(request.rssBytes),
      granted ? "granted" : "queued", request.priority, deps.now(), granted ? deps.now() : null,
      request.holder.pid, request.holder.start, request.holder.bootId, request.proof, request.waitUntil,
      request.estDurationMs == null ? null : wholeMs(request.estDurationMs), reason,
    );
    const id = Number(result.lastInsertRowid);
    return granted ? { ok: "granted", id } : { ok: "queued", id, position: position(db, id) };
  });
}
export function poll(dbPath: string, deps: LeaseDeps, key: { runId: string; attemptN: number }, cap: number | undefined): { state: "granted"; id: number } | { state: "queued"; id: number; position: number } | { state: "missing" } {
  const currentBoot = boot(dbPath, deps);
  return run(dbPath, deps, (db) => {
    reclaim(db, deps, currentBoot);
    pruneAndExpire(db, deps);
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

export function admitExplicit(dbPath: string, deps: LeaseDeps, request: ExplicitAdmitRequest, cap: number | undefined, mode: "queue" | "immediate" = "queue"): ExplicitOutcome {
  if (!request.proof) throw new Error("lease proof must be a non-empty string");
  const currentBoot = boot(dbPath, deps);
  return run(dbPath, deps, (db) => {
    reclaim(db, deps, currentBoot);
    pruneAndExpire(db, deps);
    promote(db, deps, cap);
    const normalized = request.command.trim().replace(/\s+/g, " ");
    const identity = db.prepare("SELECT id, state FROM lease WHERE kind='explicit' AND owner_key=? AND checkout=? AND command_key=?").get(request.ownerKey, request.checkout, normalized) as { id: number; state: "queued" | "granted" } | undefined;
    if (identity) {
      if (mode === "immediate" && identity.state !== "granted") return { ok: "refused", reason: "at capacity" };
      return explicitOutcome(db, Number(identity.id));
    }
    const threshold = effectiveThreshold(cap, readSnapshot(deps.hostProbe).cores);
    if (threshold === undefined) return mode === "immediate" ? { ok: "refused", reason: LEASE_THRESHOLD_UNKNOWN } : { ok: "rejected", reason: LEASE_THRESHOLD_UNKNOWN };
    if (request.width > threshold) return mode === "immediate" ? { ok: "refused", reason: LEASE_WIDER_THAN_CAPACITY } : { ok: "rejected", reason: LEASE_WIDER_THAN_CAPACITY };
    const current = rows(db);
    const granted = current.filter((r) => r.state === "granted").map((r) => ({ width: Number(r.width), rssBytes: Number(r.rss_bytes) }));
    const choice = admissionChoice(deps.hostProbe, cap, granted, request);
    const canGrant = choice === "grant" && !current.some((r) => r.state === "queued");
    if (mode === "immediate" && !canGrant) return { ok: "refused", reason: "at capacity" };
    const reason = canGrant ? null : choice === "grant" ? "behind queued head" : queueReason(deps.hostProbe, cap, granted, request);
    const inserted = db.prepare("INSERT INTO lease (kind, owner_key, run_id, attempt_n, checkout, command_key, commands, width, rss_bytes, state, priority, enqueued_at, granted_at, holder_pid, holder_start, boot_id, proof, wait_until, est_duration_ms, held_back_reason) VALUES ('explicit', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      request.ownerKey, request.runId, request.attemptN, request.checkout, normalized, JSON.stringify([{ kind: "explicit", command: normalized }]), request.width, wholeBytes(request.rssBytes),
      canGrant ? "granted" : "queued", request.priority, deps.now(), canGrant ? deps.now() : null, request.holder.pid, request.holder.start, request.holder.bootId, request.proof, request.waitUntil,
      request.estDurationMs == null ? null : wholeMs(request.estDurationMs), reason,
    );
    const id = Number(inserted.lastInsertRowid);
    return canGrant ? { ok: "granted", id } : { ok: "queued", id, position: position(db, id) };
  });
}
function explicitOutcome(db: DatabaseSync, id: number): { ok: "granted"; id: number } | { ok: "queued"; id: number; position: number } {
  const state = db.prepare("SELECT state FROM lease WHERE id=?").get(id) as { state: "queued" | "granted" };
  return state.state === "granted" ? { ok: "granted", id } : { ok: "queued", id, position: position(db, id) };
}
function ownedRow(db: DatabaseSync, id: number, owner: string): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM lease WHERE id=? AND owner_key=? AND kind='explicit'").get(id, owner) as Record<string, unknown> | undefined;
}
function ownedReceipt(db: DatabaseSync, id: number, owner: string): ReceiptState | undefined {
  const row = db.prepare("SELECT terminal_state FROM explicit_receipt WHERE lease_id=? AND owner_key=?").get(id, owner) as { terminal_state: ReceiptState } | undefined;
  return row?.terminal_state;
}
function promoteAfterChange(db: DatabaseSync, deps: LeaseDeps, cap: number | undefined): void { pruneAndExpire(db, deps); promote(db, deps, cap); }
export function pollExplicit(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, cap: number | undefined): ExplicitPollResult {
  const currentBoot = boot(dbPath, deps);
  return run(dbPath, deps, (db) => {
    reclaim(db, deps, currentBoot); promoteAfterChange(db, deps, cap);
    const row = ownedRow(db, id, ownerKey);
    if (row) return explicitOutcome(db, id);
    const terminal = ownedReceipt(db, id, ownerKey);
    return terminal ? { ok: "receipt", id, state: terminal } : { ok: "unavailable" };
  });
}
export type LeaseCheckpoint = {
  checkpointAt?: number; checkpoint_at?: number;
  wallMs?: number; wall_ms?: number;
  cpuMs?: number; cpu_ms?: number;
  peakCores?: number; peak_cores?: number;
  peakRssBytes?: number; peak_rss_bytes?: number;
};
export type LeaseSample = LeaseCheckpoint & {
  leaseId?: number | null; lease_id?: number | null;
  checkout: string;
  profileKey?: string; profile_key?: string;
  command: string;
  startedAt?: number; started_at?: number;
  endedAt?: number; ended_at?: number;
  avgCores?: number; avg_cores?: number;
  complete?: boolean | number;
  terminal: "exec" | "reclaimed";
};
export type RecentSample = {
  id: number; leaseId: number | null; checkout: string; profileKey: string; command: string;
  startedAt: number; endedAt: number; atMs: number;
  wallMs: number; cpuMs: number; peakCores: number; avgCores: number; peakRssBytes: number;
  complete: number; terminal: string;
  cores: number; rssBytes: number; durationMs: number; cpuRatio: number;
};
function alias(source: Record<string, unknown>, camel: string, snake: string): unknown {
  return source[camel] ?? source[snake];
}
function aliasNumber(source: Record<string, unknown>, camel: string, snake: string): number {
  const value = alias(source, camel, snake);
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
// lease and lease_sample are STRICT, so their INTEGER columns reject REAL values (#306).
// Durations and cpu time can be fractional (even-count medians, darwin ps seconds x 1000).
function wholeMs(value: number): number {
  return Math.round(value);
}
function wholeBytes(value: number): number {
  return Math.ceil(value);
}
function insertSampleRow(db: DatabaseSync, sample: LeaseSample): void {
  const source = sample as Record<string, unknown>;
  const leaseId = alias(source, "leaseId", "lease_id");
  const profileKeyText = String(alias(source, "profileKey", "profile_key") ?? "");
  const complete = alias(source, "complete", "complete");
  db.prepare("INSERT OR IGNORE INTO lease_sample (lease_id, checkout, profile_key, command, started_at, ended_at, wall_ms, cpu_ms, peak_cores, avg_cores, peak_rss_bytes, complete, terminal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    typeof leaseId === "number" ? leaseId : null,
    sample.checkout, profileKeyText, sample.command,
    wholeMs(aliasNumber(source, "startedAt", "started_at")), wholeMs(aliasNumber(source, "endedAt", "ended_at")),
    wholeMs(aliasNumber(source, "wallMs", "wall_ms")), wholeMs(aliasNumber(source, "cpuMs", "cpu_ms")),
    aliasNumber(source, "peakCores", "peak_cores"), aliasNumber(source, "avgCores", "avg_cores"),
    wholeBytes(aliasNumber(source, "peakRssBytes", "peak_rss_bytes")),
    complete ? 1 : 0, sample.terminal,
  );
}
export function writeCheckpoint(dbPath: string, deps: LeaseDeps, leaseId: number, checkpoint: LeaseCheckpoint): void {
  const source = checkpoint as Record<string, unknown>;
  run(dbPath, deps, (db) => {
    db.prepare("UPDATE lease SET checkpoint_at = ?, checkpoint_wall_ms = ?, checkpoint_cpu_ms = ?, checkpoint_peak_cores = ?, checkpoint_rss_bytes = ? WHERE id = ?").run(
      wholeMs(aliasNumber(source, "checkpointAt", "checkpoint_at")), wholeMs(aliasNumber(source, "wallMs", "wall_ms")),
      wholeMs(aliasNumber(source, "cpuMs", "cpu_ms")), aliasNumber(source, "peakCores", "peak_cores"),
      wholeBytes(aliasNumber(source, "peakRssBytes", "peak_rss_bytes")), leaseId,
    );
  });
}
export function clearCheckpoint(dbPath: string, deps: LeaseDeps, leaseId: number): void {
  run(dbPath, deps, (db) => {
    db.prepare("UPDATE lease SET checkpoint_at = NULL, checkpoint_wall_ms = NULL, checkpoint_cpu_ms = NULL, checkpoint_peak_cores = NULL, checkpoint_rss_bytes = NULL WHERE id = ?").run(leaseId);
  });
}
export function insertSample(dbPath: string, deps: LeaseDeps, sample: LeaseSample): void {
  run(dbPath, deps, (db) => { insertSampleRow(db, sample); });
}
export function recentSamples(dbPath: string, deps: LeaseDeps, checkout: string, key: string, limit: number = PROFILE_SAMPLE_CAP): RecentSample[] {
  return run(dbPath, deps, (db) => {
    const rowsFound = db.prepare("SELECT * FROM lease_sample WHERE checkout = ? AND profile_key = ? AND ended_at >= ? ORDER BY id DESC LIMIT ?")
      .all(checkout, key, deps.now() - PROFILE_WINDOW_MS, limit) as Array<Record<string, unknown>>;
    return rowsFound.map((row) => {
      const endedAt = Number(row.ended_at);
      const wallMs = Number(row.wall_ms);
      return {
        id: Number(row.id), leaseId: row.lease_id === null ? null : Number(row.lease_id),
        checkout: String(row.checkout), profileKey: String(row.profile_key), command: String(row.command),
        startedAt: Number(row.started_at), endedAt, atMs: endedAt,
        wallMs, cpuMs: Number(row.cpu_ms), peakCores: Number(row.peak_cores), avgCores: Number(row.avg_cores),
        peakRssBytes: Number(row.peak_rss_bytes), complete: Number(row.complete), terminal: String(row.terminal),
        cores: Number(row.peak_cores), rssBytes: Number(row.peak_rss_bytes), durationMs: wallMs,
        cpuRatio: Number(row.avg_cores),
      };
    });
  });
}
function explicitAction(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, action: "cancel" | "release", cap: number | undefined, sample?: LeaseSample): ExplicitActionResult {
  const currentBoot = boot(dbPath, deps);
  return run(dbPath, deps, (db) => {
    reclaim(db, deps, currentBoot); pruneAndExpire(db, deps);
    const row = ownedRow(db, id, ownerKey);
    if (!row) {
      const terminal = ownedReceipt(db, id, ownerKey);
      // The caller's own receipt, or a lease that already ended without it (expired or reclaimed), is reported as is.
      if (terminal && (terminal === (action === "cancel" ? "cancelled" : "released") || terminal === "expired" || terminal === "reclaimed")) return { ok: "receipt", id, state: terminal };
      return { ok: "unavailable" };
    }
    if (action === "cancel" && row.state === "granted") return { ok: "error", reason: LEASE_ALREADY_GRANTED };
    if (action === "release" && row.state === "queued") return { ok: "error", reason: LEASE_IS_QUEUED };
    const state = action === "cancel" ? "cancelled" : "released";
    receipt(db, id, ownerKey, state, deps.now());
    db.prepare("DELETE FROM lease WHERE id=? AND owner_key=?").run(id, ownerKey);
    if (sample) insertSampleRow(db, sample);
    promoteAfterChange(db, deps, cap);
    return { ok: state, id };
  });
}
export function cancelExplicit(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, cap: number | undefined): ExplicitActionResult { return explicitAction(dbPath, deps, id, ownerKey, "cancel", cap); }
export function releaseExplicit(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, cap: number | undefined): ExplicitActionResult { return explicitAction(dbPath, deps, id, ownerKey, "release", cap); }
/** Final sample and lease release in one transaction, for the admitting `lease exec` path. */
export function releaseExplicitWithSample(dbPath: string, deps: LeaseDeps, id: number, ownerKey: string, cap: number | undefined, sample: LeaseSample): ExplicitActionResult {
  return explicitAction(dbPath, deps, id, ownerKey, "release", cap, sample);
}
export function cleanupOwner(dbPath: string, deps: LeaseDeps, ownerKey: string, cap: number | undefined): { removed: number } {
  const currentBoot = boot(dbPath, deps);
  return run(dbPath, deps, (db) => {
    reclaim(db, deps, currentBoot); pruneAndExpire(db, deps);
    const owned = db.prepare("SELECT id FROM lease WHERE owner_key=? AND kind='explicit'").all(ownerKey) as Array<{ id: number }>;
    for (const row of owned) db.prepare("DELETE FROM lease WHERE id=?").run(Number(row.id));
    promote(db, deps, cap);
    return { removed: owned.length };
  });
}
/**
 * Gives `ownerKey` the controller's explicit leases in `checkout` and makes `holder` their holder. Leases held by
 * this same Claude process under an earlier controller key (its session id changed, e.g. after /clear) are rekeyed;
 * leases of `ownerKey` held by an exited process (before `session restart`) move to the resumed one. Runs before
 * any reclaim. Worker leases (`run_id` set) are never touched.
 */
export function adoptExplicit(dbPath: string, deps: LeaseDeps, ownerKey: string, checkout: string, holder: Holder): { adopted: number } {
  if (!existsSync(dbPath)) return { adopted: 0 };
  return run(dbPath, deps, (db) => {
    const rekeyed = db.prepare("UPDATE OR IGNORE lease SET owner_key=? WHERE kind='explicit' AND run_id IS NULL AND checkout=? AND owner_key<>? AND holder_pid=? AND holder_start=? AND boot_id=?")
      .run(ownerKey, checkout, ownerKey, holder.pid, holder.start, holder.bootId).changes;
    // Take over only leases whose holder has exited; never move one off another live process (#307).
    const boot = deps.bootId();
    const others = db.prepare("SELECT id, holder_pid, holder_start, boot_id FROM lease WHERE kind='explicit' AND owner_key=? AND NOT (holder_pid=? AND holder_start=? AND boot_id=?)")
      .all(ownerKey, holder.pid, holder.start, holder.bootId) as Array<{ id: number; holder_pid: number; holder_start: string; boot_id: string }>;
    const move = db.prepare("UPDATE lease SET holder_pid=?, holder_start=?, boot_id=? WHERE id=?");
    let moved = 0;
    for (const row of others) {
      const live = row.boot_id === boot && deps.procStart(Number(row.holder_pid)) === String(row.holder_start);
      if (!live) moved += Number(move.run(holder.pid, holder.start, holder.bootId, row.id).changes);
    }
    return { adopted: Number(rekeyed) + moved };
  });
}
