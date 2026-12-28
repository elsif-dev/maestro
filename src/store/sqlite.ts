import { DatabaseSync } from "node:sqlite";
import { posix } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { LEGACY_ORDER, migrations } from "./migrations.ts";
import type { Migration } from "./migrations.ts";
import { canonicalQaResult, PortConflictError } from "./store.ts";
import type { BudgetSnapshot } from "../budget/source.ts";
import type { Attempt, BatchIncident, BatchQa, BatchQaInsert, BatchQaOutcome, BatchQaPhase, BypassEventFilter, BypassOutcome, Cohort, CohortHistory, CommandSample, CommandSampleInput, Delivery, DeliveryState, GateEvent, Message, MessageKind, PortRow, QueueEntry, QueueLock, Run, RunQaResult, SessionAuditCapture, SessionMarker, SessionPreparedWorktree, SessionStepState, Store, Task, TaskEvent, TaskTree, TokenRow, Tokens, UxAnnotationRow, UxAnnotationState } from "./store.ts";
import { isFeatureAudit } from "../feature/gate-audit-events.ts";
import type { FeatureAudit } from "../feature/gate-audit-events.ts";
import { createPaneRegistry } from "./panes.ts";
import type { PaneRegistry } from "./panes.ts";
import { BASELINE_MIN_SAMPLES, BASELINE_WINDOW_MS } from "../lease/baseline.ts";
import type { ThroughputRun, ThroughputSample, ThroughputWindow } from "../lease/throughput-types.ts";
import { GateError } from "../feature/gate-error.ts";

type Row = Record<string, unknown>;
type Cell = SQLInputValue;

function incidentFromRow(row: Row | undefined): BatchIncident | undefined {
  if (!row) return undefined;
  return {
    id: row.id as number, batchId: row.batch_id as number, entryId: row.entry_id as number,
    landedPr: row.landed_pr as number, mergeSha: row.merge_sha as string, expectedTree: row.expected_tree as string,
    actualTree: (row.actual_tree as string | null) ?? null, state: row.state as BatchIncident["state"],
    drain: row.drain as "stopped", nextStep: row.next_step as string, detectedAt: row.detected_at as number,
  };
}

const THROUGHPUT_RUN_COLUMNS = `r.id, r.checkout, COALESCE(r.cohort, 'brokered') AS cohort,
  r.created_at AS createdAt, r.concluded_at AS concludedAt, r.status,
  COALESCE(r.lease_wait_ms, 0) AS leaseWaitMs, r.lease_wait_started_at AS leaseWaitStartedAt,
  r.prefix_identities AS prefixIdentities,
  (SELECT load_attributable FROM attempts WHERE run_id = r.id ORDER BY n DESC LIMIT 1) AS loadAttributable,
  (SELECT started_at FROM attempts WHERE run_id = r.id ORDER BY n DESC LIMIT 1) AS workerStartedAt`;

export const throughputSql = {
  concluded: `SELECT ${THROUGHPUT_RUN_COLUMNS} FROM runs r
    WHERE r.concluded_at >= ? AND r.concluded_at <= ?
      AND r.prefix_identities IS NOT NULL AND r.prefix_identities <> '[]'
    ORDER BY r.concluded_at, r.id`,
  active: `SELECT ${THROUGHPUT_RUN_COLUMNS} FROM runs r
    WHERE r.concluded_at IS NULL AND r.prefix_identities IS NOT NULL AND r.prefix_identities <> '[]'
    ORDER BY r.created_at, r.id`,
  samples: `SELECT checkout, kind, command, COALESCE(cohort, 'brokered') AS cohort,
      run_id AS runId, started_at AS startedAt, ended_at AS endedAt, wall_ms AS wallMs
    FROM command_samples WHERE ended_at >= ? AND ended_at <= ? ORDER BY ended_at, id`,
  leaseWait: `SELECT ${THROUGHPUT_RUN_COLUMNS} FROM runs r
    WHERE ((COALESCE(r.lease_wait_ms, 0) > 0 AND r.created_at <= ? AND r.created_at + r.lease_wait_ms > ?)
      OR (r.lease_wait_started_at IS NOT NULL
        AND r.lease_wait_started_at <= ?
        AND CASE WHEN r.concluded_at IS NOT NULL AND r.concluded_at >= r.lease_wait_started_at THEN r.concluded_at ELSE ? END > ?))
    ORDER BY r.created_at, r.id`,
} as const;

const RUN_JSON = new Set(["tags", "report", "worktree"]);
const ATTEMPT_JSON = new Set(["argv", "env", "pane_ref"]);
const TOKEN_COLS: Record<keyof Tokens, string> = {
  input: "tok_input",
  output: "tok_output",
  cache_read: "tok_cache_read",
  cache_write: "tok_cache_write",
};
const RUN_COLS = [
  "id", "role", "requested_tier", "label", "tags", "brief_path", "checkout", "cwd", "timeout_s",
  "deadline_at", "created_at", "status", "parent_run_id", "concluded_at", "report", "worktree", "task_tree", "tier_reason", "controller",
  "lease_wait_ms", "lease_deadline_remaining_ms", "lease_wait_started_at", "lease_wait_until", "lease_priority",
  "cohort", "cohort_identity", "had_host_prefix", "prefix_identities",
  "lease_pause_accounted_until", "lease_pause_attempt_n",
];
const TREE_COLS = ["id", "title", "worktree", "issue_ref", "created_at", "closed_at"];
const TASK_COLS = ["id", "tree_id", "parent_id", "title", "body", "body_path", "state", "assignee", "created_by", "note", "note_by", "position", "created_at", "updated_at"];
const EVENT_COLS = ["tree_id", "task_id", "run_id", "actor", "kind", "from_state", "to_state", "note", "at"];
const ATTEMPT_COLS = [
  "run_id", "n", "tier", "runtime", "model", "argv", "env", "env_keys", "mux", "pane_ref",
  "launched_at", "pid", "pgid", "pid_start", "started_at", "ended_at", "exit_code",
  "stop_requested_at", "stop_reason", "session_id", "error_kind", "fallback_reason",
  "load_threshold", "failure_at", "failure_load1", "failure_threshold", "failure_reading_valid",
  "load_attributable", "load_reason", "load_matching_reading",
  ...Object.values(TOKEN_COLS), "cost_usd", "log_path", "tree", "head",
];
const MESSAGE_COLS = ["id", "kind", "run_scope", "sender", "recipient", "reply_to", "body", "body_path", "deadline_at", "created_at"];
const DELIVERY_COLS = ["message_id", "recipient", "state", "delivered_at", "answered_by", "reminded_at"];
const QUEUE_COLS = ["id", "pr", "branch", "worktree", "report_to", "enqueued_at", "state", "tested_tree", "reason", "merge_sha", "updated_at"];
const QUEUE_LOCK_COLS = ["session", "workspace", "heartbeat_at", "generation", "state", "driver_id", "driver_pid", "driver_start", "run_id", "pane_ref", "launch_at", "run_allowlist", "empty_seen_at", "stalled_reason", "stalled_at", "waiting_on", "waiting_since"];
const QUEUE_LOCK_JSON = new Set(["pane_ref", "run_allowlist"]);
const QUEUE_NON_TERMINAL = "state NOT IN ('merged', 'failed', 'dequeued')";
const BATCH_MEMBER_TERMINAL = ["merged", "failed"];
// Every state with no queue work left. A batch whose members are all settled can never progress.
const BATCH_MEMBER_SETTLED = ["merged", "failed", "bounced", "dequeued"];
const QA_PHASES = new Set<BatchQaPhase>(["classify", "confirm"]);

function enc(v: unknown, json: boolean): Cell {
  if (v === undefined || v === null) return null;
  return (json ? JSON.stringify(v) : v) as Cell;
}

/** Flatten a Run/Attempt (or partial) into column -> cell. Undefined stays null. */
function toCells(obj: Row, json: Set<string>, tokens: boolean): Map<string, Cell> {
  const out = new Map<string, Cell>();
  for (const [k, v] of Object.entries(obj)) {
    if (k === "tokens" && tokens) {
      const t = v as Tokens | undefined;
      for (const [f, col] of Object.entries(TOKEN_COLS)) out.set(col, t ? t[f as keyof Tokens] : null);
    } else if (k === "env" && tokens) {
      out.set("env", enc(v, true));
      out.set("env_keys", v === undefined ? null : JSON.stringify(Object.keys(v as object)));
    } else {
      out.set(k, enc(v, json.has(k)));
    }
  }
  return out;
}

function fromRow(row: Row, json: Set<string>): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    if (k === "env_keys" || k.startsWith("tok_")) continue;
    out[k] = json.has(k) ? JSON.parse(v as string) : v;
  }
  return out;
}

function attemptFromRow(row: Row): Attempt {
  const a = fromRow(row, ATTEMPT_JSON);
  if (row.failure_reading_valid !== null && row.failure_reading_valid !== undefined) a.failure_reading_valid = Boolean(row.failure_reading_valid);
  if (row.load_attributable !== null && row.load_attributable !== undefined) a.load_attributable = Boolean(row.load_attributable);
  if (row.tok_input != null) {
    a.tokens = {
      input: row.tok_input, output: row.tok_output,
      cache_read: row.tok_cache_read, cache_write: row.tok_cache_write,
    };
  }
  return a as unknown as Attempt;
}

function messageFromRow(row: Row): Message { return fromRow(row, new Set()) as unknown as Message; }
function deliveryFromRow(row: Row): Delivery { return fromRow(row, new Set()) as unknown as Delivery; }
function commandSampleFromRow(row: Row): CommandSample {
  return {
    id: row.id as number, checkout: row.checkout as string, kind: row.kind as CommandSample["kind"],
    command: row.command as string, runId: row.run_id as string, attemptN: row.attempt_n as number,
    commandIndex: row.command_index as number, startedAt: row.started_at as number, endedAt: row.ended_at as number,
    wallMs: row.wall_ms as number, cpuMs: row.cpu_ms as number, cpuRatio: row.cpu_ratio as number,
    peakRssBytes: row.peak_rss_bytes as number, exitCode: row.exit_code as number | null,
    exitSignal: row.exit_signal as string | null, method: row.method as CommandSample["method"],
    cohort: row.cohort as Cohort,
  };
}

const runFromRow = (row: Row): Run => {
  const run = fromRow(row, RUN_JSON) as unknown as Run;
  if (row.had_host_prefix !== null && row.had_host_prefix !== undefined) run.had_host_prefix = Boolean(row.had_host_prefix);
  if (row.cohort_identity === null) run.cohort_identity = null;
  if (row.prefix_identities === null) run.prefix_identities = null;
  return run;
};
const normalizeCommand = (command: string): string => command.trim().replace(/\s+/g, " ");
const treeFromRow = (row: Row): TaskTree => fromRow(row, new Set()) as unknown as TaskTree;
const taskFromRow = (row: Row): Task => fromRow(row, new Set()) as unknown as Task;
const eventFromRow = (row: Row): TaskEvent => fromRow(row, new Set()) as unknown as TaskEvent;
const queueEntryFromRow = (row: Row): QueueEntry => fromRow(row, new Set()) as unknown as QueueEntry;
function queueLockFromRow(row: Row): QueueLock {
  const lock = fromRow(row, QUEUE_LOCK_JSON) as QueueLock;
  delete (lock as QueueLock & { id?: number }).id;
  if (lock.state === "legacy" && lock.generation === 0 && !lock.driver_id) {
    delete lock.state;
    delete lock.generation;
  }
  return lock;
}

function sessionFromRow(row: Row): SessionMarker {
  return {
    id: row.id as number,
    mainSha: row.main_sha as string,
    startedAt: row.started_at as number,
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at as number }),
    state: row.state as SessionMarker["state"],
    prepareSeq: row.prepare_seq as number,
  };
}

function preparedFromRow(row: Row): SessionPreparedWorktree {
  return {
    path: row.path as string,
    branch: row.branch as string,
    ...(row.issue === null ? {} : { issue: row.issue as string }),
    status: row.status as string,
    ...(row.pane_json === null ? {} : { pane: JSON.parse(row.pane_json as string) as unknown }),
  };
}

function captureFromRow(row: Row): SessionAuditCapture {
  let audit: FeatureAudit | undefined;
  if (row.audit_json !== null) {
    const raw = JSON.parse(row.audit_json as string);
    if (!isFeatureAudit(raw)) {
      throw new Error(`stored audit JSON for session ${row.session_id as number} path ${row.path as string} does not match FeatureAudit`);
    }
    if (row.feature_key !== null && raw.feature_key !== row.feature_key) {
      throw new Error(`stored audit feature_key "${raw.feature_key}" does not match capture feature_key "${row.feature_key as string}"`);
    }
    audit = raw;
  }
  return {
    sessionId: row.session_id as number,
    prepareSeq: row.prepare_seq as number,
    path: row.path as string,
    ...(row.feature_key === null ? {} : { feature_key: row.feature_key as string }),
    ...(audit === undefined ? {} : { audit }),
    state: row.state as SessionAuditCapture["state"],
    ...(row.reason === null ? {} : { reason: row.reason as string }),
  };
}

function annotationFromRow(row: Row): UxAnnotationRow {
  const base = fromRow(row, new Set()) as UxAnnotationRow;
  // Ensure nullable fields are properly typed
  return {
    ...base,
    reply: row.reply === null ? null : base.reply,
    delivered_at: row.delivered_at === null ? null : base.delivered_at,
    addressed_at: row.addressed_at === null ? null : base.addressed_at,
    reminded_at: row.reminded_at === null ? null : base.reminded_at,
    done: Boolean(row.done),
    done_by: row.done_by === null || row.done_by === undefined ? null : (row.done_by as "agent" | "user"),
  };
}

function gateIdentity(key: string, stage: string, path: string): { key: string; stage: string; path: string } {
  const normalized = posix.normalize(path.replaceAll("\\", "/"));
  if (!key || !stage || !path || path.startsWith("/") || normalized === "." || normalized === ".." ||
      normalized.startsWith("../") || normalized !== path) {
    throw new GateError("gate_evidence", "gate identity requires a normalized repository-relative path", { path });
  }
  return { key, stage, path: normalized };
}

function gateEventFromRow(identity: { key: string; stage: string; path: string }, row: Row): GateEvent {
  if (row.version !== 1) throw new Error(`unsupported gate event version: ${String(row.version)}`);
  return {
    ...identity, version: row.version as number, type: row.type as string,
    unique_key: row.unique_key as string, at: row.at as number, data: JSON.parse(row.data as string),
    ...(row.revision_hash == null ? {} : { revision_hash: row.revision_hash as string }),
  };
}

function gateStoreError(error: unknown, path: string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database is busy/i.test(message)) {
    return new GateError("store_busy", "gate event store is busy or unavailable", { path });
  }
  return error;
}

// Any build still running the old index-based user_version scheme sees this and
// treats the database as fully migrated under that scheme, so it never ALTERs a
// shared database another branch's build has already migrated past it.
export const SCHEMA_VERSION_SENTINEL = 1_000_000;

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function readAppliedIds(db: DatabaseSync): Set<string> {
  return new Set((db.prepare("SELECT id FROM schema_migrations").all() as { id: string }[]).map((row) => row.id));
}

/**
 * Applies every migration in `list` not yet recorded in schema_migrations, in
 * file order, bootstrapping that table from a legacy PRAGMA user_version on
 * first run. Returns ids recorded in schema_migrations that `list` doesn't
 * know about (applied by some other branch's build against this shared
 * database) so callers can surface them rather than treat them as an error.
 */
export function migrate(db: DatabaseSync, list: Migration[] = migrations): string[] {
  const known = new Set(list.map((m) => m.id));

  if (hasTable(db, "schema_migrations")) {
    const applied = readAppliedIds(db);
    if (list.every((m) => applied.has(m.id))) return [...applied].filter((id) => !known.has(id));
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    // Re-read inside the write lock: another process may have migrated meanwhile.
    if (!hasTable(db, "schema_migrations")) {
      db.exec(`
        CREATE TABLE schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at INTEGER NOT NULL
        );
      `);
      const legacyVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (legacyVersion > 0) {
        const now = Date.now();
        const insertLegacy = db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)");
        for (let i = 0; i < legacyVersion; i++) {
          // Indices beyond LEGACY_ORDER were applied by an old-scheme build this
          // one doesn't know about (e.g. another branch, never merged here). Record
          // a placeholder id instead of forgetting them, so they still surface via
          // the unknownMigrations return value and, if a later migration collides
          // with whatever they did, the failure names them instead of looking like
          // an unexplained SQL error.
          insertLegacy.run(i < LEGACY_ORDER.length ? LEGACY_ORDER[i]! : `legacy-index-${i}`, now);
        }
      }
    }

    const applied = readAppliedIds(db);
    const insert = db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)");
    for (const m of list) {
      if (applied.has(m.id)) continue;
      const rebuildingRuns = m.id === "2026-11-07-run-lease-wait";
      if (rebuildingRuns) {
        // Defer DROP checks, then return to immediate mode to clear their counter after rebuilding runs.
        db.exec("PRAGMA defer_foreign_keys = ON");
      }
      try {
        db.exec(m.sql);
      } catch (e) {
        const unknown = [...applied].filter((id) => !known.has(id));
        const hint = unknown.length > 0
          ? ` Unknown applied migrations [${unknown.join(", ")}] were likely applied by another branch's build against this shared database.`
          : "";
        throw new Error(`migration '${m.id}' failed: ${(e as Error).message}${hint}`);
      }
      if (rebuildingRuns) {
        const violations = db.prepare("PRAGMA foreign_key_check").all();
        if (violations.length > 0) throw new Error(`foreign_key_check found ${violations.length} violation(s)`);
        db.exec("PRAGMA defer_foreign_keys = OFF");
      }
      insert.run(m.id, Date.now());
      applied.add(m.id);
    }

    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION_SENTINEL}`);
    db.exec("COMMIT");
    return [...applied].filter((id) => !known.has(id));
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const OPEN_DEADLINE_MS = 5000;
const BUSY_TIMEOUT_MS = 5000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** True for SQLITE_BUSY / SQLITE_LOCKED (\"database is locked\"). */
export function isBusy(e: unknown): boolean {
  const err = e as { code?: string; errcode?: number; message?: string };
  const rc = typeof err?.errcode === "number" ? err.errcode & 0xff : undefined;
  return rc === 5 || rc === 6 || err?.code === "SQLITE_BUSY" ||
    /database is locked|SQLITE_BUSY/i.test(err?.message ?? "");
}

// SQLite does not always invoke the busy handler (e.g. journal_mode changes on a fresh
// database), so retry open-time steps on BUSY with a short backoff under a deadline.
// Each attempt's busy_timeout is clamped to the time left so the total stays within it.
function retryBusy<T>(db: DatabaseSync, fn: () => T, deadline: number): T {
  for (let delay = 2; ; delay = Math.min(delay * 2, 50)) {
    const left = Math.max(1, Math.min(BUSY_TIMEOUT_MS, Math.floor(deadline - Date.now())));
    db.exec(`PRAGMA busy_timeout = ${left}`);
    try {
      return fn();
    } catch (e) {
      if (!isBusy(e) || Date.now() >= deadline) throw e;
      Atomics.wait(SLEEP_CELL, 0, 0, delay + Math.floor(Math.random() * delay));
    }
  }
}

export interface OpenOptions {
  /** Overall budget for open-time retries; defaults to 5000 ms. Mainly for tests. */
  openDeadlineMs?: number;
}

export interface OpenDatabaseOptions {
  openDeadlineMs?: number;
  migrations?: Migration[];
}

function openDatabaseWithMigrationInfo(dbPath: string, opts: OpenDatabaseOptions = {}): { db: DatabaseSync; unknownMigrations: string[] } {
  const db = new DatabaseSync(dbPath);
  const deadline = Date.now() + (opts.openDeadlineMs ?? OPEN_DEADLINE_MS);
  let unknownMigrations: string[] = [];
  try {
    retryBusy(db, () => db.exec("PRAGMA journal_mode = WAL"), deadline);
    retryBusy(db, () => db.exec("PRAGMA synchronous = NORMAL"), deadline);
    retryBusy(db, () => { unknownMigrations = migrate(db, opts.migrations ?? migrations); }, deadline);
  } catch (e) {
    db.close();
    throw e;
  }
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return { db, unknownMigrations };
}

export function openDatabase(dbPath: string, opts: OpenDatabaseOptions = {}): DatabaseSync {
  return openDatabaseWithMigrationInfo(dbPath, opts).db;
}

export function openStore(dbPath: string, opts: OpenOptions = {}): Store {
  const { db, unknownMigrations } = openDatabaseWithMigrationInfo(dbPath, opts);

  let depth = 0;
  const tx = <T>(fn: () => T): T => {
    if (depth > 0) return fn();
    db.exec("BEGIN IMMEDIATE");
    depth++;
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* connection already rolled back */ }
      throw e;
    } finally {
      depth--;
    }
  };

  const ensureGate = (key: string, stage: string, path: string): number => {
    db.prepare(`INSERT INTO gate_identities (feature_key, stage, doc_path) VALUES (?, ?, ?)
      ON CONFLICT (feature_key, stage, doc_path) DO NOTHING`).run(key, stage, path);
    return (db.prepare("SELECT id FROM gate_identities WHERE feature_key = ? AND stage = ? AND doc_path = ?")
      .get(key, stage, path) as { id: number }).id;
  };

  function setSessionStep(id: number, step: string, key: string, state: SessionStepState, at: number, reason?: string): void {
    db.prepare(`INSERT INTO session_steps (session_id, step, key, state, started_at, finished_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, step, key) DO UPDATE SET
        state = excluded.state,
        started_at = CASE WHEN excluded.state = 'started' THEN excluded.started_at ELSE session_steps.started_at END,
        finished_at = excluded.finished_at,
        reason = excluded.reason`)
      .run(id, step, key, state, at, state === "started" ? null : at, reason ?? null);
  }

  function insert(table: string, allowed: string[], cells: Map<string, Cell>): void {
    const cols = [...cells.keys()];
    for (const c of cols) if (!allowed.includes(c)) throw new Error(`unknown column ${table}.${c}`);
    db.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(
      ...cols.map((c) => cells.get(c)!),
    );
  }

  function cas(
    table: string, allowed: string[], key: [string, Cell][], where: Map<string, Cell>, set: Map<string, Cell>,
  ): boolean {
    if (set.size === 0) throw new Error("cas: empty set");
    for (const c of [...where.keys(), ...set.keys()]) {
      if (!allowed.includes(c)) throw new Error(`unknown column ${table}.${c}`);
    }
    const args: Cell[] = [...set.values()];
    const conds: string[] = key.map(([c, v]) => { args.push(v); return `${c} = ?`; });
    for (const [c, v] of where) {
      if (v === null) conds.push(`${c} IS NULL`);
      else { conds.push(`${c} = ?`); args.push(v); }
    }
    const sql = `UPDATE ${table} SET ${[...set.keys()].map((c) => `${c} = ?`).join(",")} WHERE ${conds.join(" AND ")}`;
    return Number(db.prepare(sql).run(...args).changes) > 0;
  }

  function isQaAttempt(attempt: number): attempt is 1 | 2 {
    return attempt === 1 || attempt === 2;
  }

  function isUniqueConstraint(error: unknown): boolean {
    return /UNIQUE constraint failed/.test((error as { message?: string }).message ?? "");
  }

  function failureNamesJson(names: readonly string[] | undefined): string | null {
    if (names === undefined) return null;
    if (!names.every(name => typeof name === "string")) throw new Error("merge queue: failure_names must be strings");
    return JSON.stringify(names);
  }

  function batchQaFromRow(row: Row): BatchQa {
    const qa: BatchQa = {
      id: Number(row.id),
      batchId: Number(row.batch_id),
      memberKey: row.member_key as string,
      baseTree: row.base_tree as string,
      phase: row.phase as BatchQaPhase,
      attempt: Number(row.attempt) as 1 | 2,
      state: row.state as BatchQa["state"],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
    if (row.class != null) qa.class = row.class as BatchQa["class"];
    if (row.tested_tree != null) qa.testedTree = row.tested_tree as string;
    if (row.qa_run_id != null) qa.qaRunId = row.qa_run_id as string;
    if (row.failure_count != null) qa.failureCount = Number(row.failure_count);
    if (row.failure_names != null) qa.failureNames = JSON.parse(row.failure_names as string) as string[];
    if (row.inconclusive_reason != null) qa.inconclusiveReason = row.inconclusive_reason as string;
    return qa;
  }

  function runQaRow(row: { run_id: string; qa_result: string; recorded_at: number | bigint }): RunQaResult {
    return { run_id: row.run_id, qa_result: row.qa_result, recorded_at: Number(row.recorded_at) };
  }

  const store: Store = {
    tx,
    gateEvents: {
      appendOnce(event: GateEvent): GateEvent {
        const identity = gateIdentity(event.key, event.stage, event.path);
        try {
          return tx(() => {
            const gateId = ensureGate(identity.key, identity.stage, identity.path);
            db.prepare(`INSERT INTO gate_events (gate_id, version, type, unique_key, at, revision_hash, data)
              VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (gate_id, unique_key) DO NOTHING`)
              .run(gateId, event.version, event.type, event.unique_key, event.at, event.revision_hash ?? null, JSON.stringify(event.data));
            const row = db.prepare(`SELECT version, type, unique_key, at, revision_hash, data FROM gate_events
              WHERE gate_id = ? AND unique_key = ?`).get(gateId, event.unique_key) as Row;
            return gateEventFromRow(identity, row);
          });
        } catch (error) { throw gateStoreError(error, event.path); }
      },
      forGate(featureKey, stage, docPath): GateEvent[] {
        const identity = gateIdentity(featureKey, stage, docPath);
        try {
          const gate = db.prepare("SELECT id FROM gate_identities WHERE feature_key = ? AND stage = ? AND doc_path = ?")
            .get(identity.key, identity.stage, identity.path) as { id: number } | undefined;
          if (!gate) return [];
          return (db.prepare(`SELECT version, type, unique_key, at, revision_hash, data FROM gate_events
            WHERE gate_id = ? ORDER BY seq`).all(gate.id) as Row[]).map((row) => {
            if (row.version !== 1) throw new Error(`unsupported gate event version: ${String(row.version)}`);
            return gateEventFromRow(identity, row);
          });
        } catch (error) { throw gateStoreError(error, docPath); }
      },
      claim(input) {
        const identity = gateIdentity(input.key, input.stage, input.path);
        const lease = Math.max(1, Math.min(60_000, Math.floor(input.lease_ms)));
        try {
          return tx(() => {
            const gateId = ensureGate(identity.key, identity.stage, identity.path);
            const current = db.prepare("SELECT owner, expires_at FROM gate_claims WHERE gate_id = ?").get(gateId) as
              { owner: string; expires_at: number } | undefined;
            if (current && current.owner !== input.owner && current.expires_at > input.now) return false;
            db.prepare(`INSERT INTO gate_claims (gate_id, owner, expires_at) VALUES (?, ?, ?)
              ON CONFLICT (gate_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at`)
              .run(gateId, input.owner, input.now + lease);
            return true;
          });
        } catch (error) { throw gateStoreError(error, input.path); }
      },
      releaseClaim(input) {
        const identity = gateIdentity(input.key, input.stage, input.path);
        try {
          const row = db.prepare("SELECT id FROM gate_identities WHERE feature_key = ? AND stage = ? AND doc_path = ?")
            .get(identity.key, identity.stage, identity.path) as { id: number } | undefined;
          if (row) db.prepare("DELETE FROM gate_claims WHERE gate_id = ? AND owner = ?").run(row.id, input.owner);
        } catch (error) { throw gateStoreError(error, input.path); }
      },
    },
    throughput: {
      load({ start, end }): ThroughputWindow {
        const runRows = new Map<string, ThroughputRun>();
        const mapRun = (row: Row): ThroughputRun => ({
          id: row.id as string,
          checkout: row.checkout as string,
          cohort: row.cohort as Cohort,
          createdAt: Number(row.createdAt),
          concludedAt: row.concludedAt == null ? null : Number(row.concludedAt),
          status: row.status as string,
          leaseWaitMs: Number(row.leaseWaitMs ?? 0),
          leaseWaitStartedAt: row.leaseWaitStartedAt == null ? null : Number(row.leaseWaitStartedAt),
          prefixIdentities: row.prefixIdentities as string | null,
          loadAttributable: row.loadAttributable == null ? null : Boolean(row.loadAttributable),
          workerStartedAt: row.workerStartedAt == null ? null : Number(row.workerStartedAt),
        });
        for (const row of db.prepare(throughputSql.concluded).all(start, end) as Row[]) {
          const run = mapRun(row);
          runRows.set(run.id, run);
        }
        for (const row of db.prepare(throughputSql.active).all() as Row[]) {
          const run = mapRun(row);
          runRows.set(run.id, run);
        }
        const samples = (db.prepare(throughputSql.samples).all(start, end) as Row[]).map((row): ThroughputSample => ({
          checkout: row.checkout as string,
          kind: row.kind as CommandSample["kind"],
          command: row.command as string,
          cohort: row.cohort as Cohort,
          runId: row.runId as string,
          startedAt: Number(row.startedAt),
          endedAt: Number(row.endedAt),
          wallMs: Number(row.wallMs),
        }));
        const leaseWaitRuns = (db.prepare(throughputSql.leaseWait).all(end, start, end, end, start) as Row[]).map(mapRun);
        return { runs: [...runRows.values()], samples, leaseWaitRuns };
      },
    },
    cohorts: {
      selectAndInsertRun(run, commands, asOf) {
        for (const item of commands) {
          const command = normalizeCommand(item.command);
          const cursor = db.prepare(`SELECT state, turn FROM cohort_cursors WHERE checkout = ? AND kind = ? AND command = ?`)
            .get(run.checkout, item.kind, command) as { state: "filling" | "full"; turn: number } | undefined;
          const count = Number((db.prepare(`SELECT count(*) AS count FROM command_samples
            WHERE checkout = ? AND kind = ? AND command = ? AND cohort = 'baseline' AND ended_at >= ? AND ended_at <= ?`)
            .get(run.checkout, item.kind, command, asOf - BASELINE_WINDOW_MS, asOf) as { count: number }).count);
          let state = cursor?.state ?? "filling";
          let turn = cursor?.turn ?? 0;
          if (state === "filling" && count >= BASELINE_MIN_SAMPLES) {
            state = "full";
            db.prepare(`INSERT INTO cohort_cursors (checkout, kind, command, state, turn) VALUES (?, ?, ?, 'full', ?)
              ON CONFLICT (checkout, kind, command) DO UPDATE SET state = 'full'`)
              .run(run.checkout, item.kind, command, turn);
          }
          if (state === "full" && count < BASELINE_MIN_SAMPLES) {
            state = "filling";
            turn = 0;
          }
          if (state === "filling") {
            run.cohort = turn % 2 === 0 ? "baseline" : "brokered";
            run.cohort_identity = `${item.kind}: ${command}`;
            db.prepare(`INSERT INTO cohort_cursors (checkout, kind, command, state, turn) VALUES (?, ?, ?, 'filling', ?)
              ON CONFLICT (checkout, kind, command) DO UPDATE SET state = 'filling', turn = excluded.turn`)
              .run(run.checkout, item.kind, command, turn + 1);
            return;
          }
        }
        run.cohort ??= "brokered";
        run.cohort_identity = null;
      },
      history(identity, asOf) {
        const command = normalizeCommand(identity.command);
        const windowStart = asOf - BASELINE_WINDOW_MS;
        const samples = (db.prepare(`SELECT ended_at, cohort FROM command_samples
          WHERE checkout = ? AND kind = ? AND command = ? AND ended_at >= ? AND ended_at <= ? ORDER BY ended_at, id`)
          .all(identity.checkout, identity.kind, command, windowStart, asOf) as Row[]).map((row) => ({ endedAt: row.ended_at as number, cohort: row.cohort as Cohort }));
        const rendered = `${identity.kind}: ${command}`;
        const terminalRuns = (db.prepare(`SELECT id, cohort, created_at, concluded_at, status, lease_wait_ms,
            (SELECT load_attributable FROM attempts WHERE run_id = runs.id ORDER BY n DESC LIMIT 1) AS load_attributable,
            (SELECT load_reason FROM attempts WHERE run_id = runs.id ORDER BY n DESC LIMIT 1) AS load_reason
          FROM runs WHERE checkout = ? AND concluded_at >= ? AND concluded_at <= ? AND prefix_identities IS NOT NULL
          AND EXISTS (SELECT 1 FROM json_each(runs.prefix_identities) AS identity
            WHERE identity.value = ? OR (json_extract(identity.value, '$.kind') = ? AND json_extract(identity.value, '$.command') = ?))
          ORDER BY concluded_at, id`)
          .all(identity.checkout, windowStart, asOf, rendered, identity.kind, command) as Row[]).map((row) => ({
            runId: row.id as string, cohort: row.cohort as Cohort, createdAt: row.created_at as number,
            concludedAt: row.concluded_at as number, status: row.status as CohortHistory["terminalRuns"][number]["status"],
            leaseWaitMs: (row.lease_wait_ms as number | null) ?? 0,
            loadAttributable: row.load_attributable == null ? null : Boolean(row.load_attributable),
            loadReason: row.load_reason as string | null,
          }));
        return { asOf, windowStart, samples, terminalRuns, taggedFailures: terminalRuns.filter(row => row.loadAttributable === true) };
      },
    },
    commandSamples: {
      append(sample: CommandSampleInput) {
        const existing = db.prepare("SELECT * FROM command_samples WHERE run_id = ? AND attempt_n = ? AND command_index = ?")
          .get(sample.runId, sample.attemptN, sample.commandIndex);
        if (existing) return commandSampleFromRow(existing);
        const command = sample.command.trim().replace(/\s+/g, " ");
        db.prepare(`INSERT INTO command_samples
          (checkout, kind, command, run_id, attempt_n, command_index, started_at, ended_at, wall_ms, cpu_ms,
           cpu_ratio, peak_rss_bytes, exit_code, exit_signal, method, cohort)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (run_id, attempt_n, command_index) DO NOTHING`)
          .run(sample.checkout, sample.kind, command, sample.runId, sample.attemptN, sample.commandIndex,
            sample.startedAt, sample.endedAt, sample.wallMs, sample.cpuMs, sample.cpuRatio, sample.peakRssBytes,
            sample.exitCode ?? null, sample.exitSignal ?? null, sample.method, sample.cohort ?? "brokered");
        const row = db.prepare("SELECT * FROM command_samples WHERE run_id = ? AND attempt_n = ? AND command_index = ?")
          .get(sample.runId, sample.attemptN, sample.commandIndex);
        if (!row) throw new Error("command sample insert did not produce a row");
        return commandSampleFromRow(row);
      },
      recent(checkout, kind, normalizedCommand, limit = 10) {
        const command = normalizedCommand.trim().replace(/\s+/g, " ");
        return (db.prepare(`SELECT * FROM command_samples WHERE checkout = ? AND kind = ? AND command = ?
          ORDER BY id DESC LIMIT ?`).all(checkout, kind, command, Math.max(0, Math.floor(limit))) as Row[]).map(commandSampleFromRow);
      },
      medianWall(checkout, kind, normalizedCommand) {
        const rows = store.commandSamples.recent(checkout, kind, normalizedCommand);
        if (rows.length === 0) return undefined;
        const sorted = rows.map((row) => row.wallMs).sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        // Whole milliseconds: lease.est_duration_ms is INTEGER STRICT (#306). The even-count average can be
        // x.5, and command_samples is not STRICT, so a stored wall_ms can itself be fractional.
        return Math.round(sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2);
      },
    },
    bypassEvents: {
      append(event) {
        db.prepare(`INSERT OR IGNORE INTO bypass_events
          (at, runtime, outcome, checkout, command, run_id, session_id, tool_use_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(event.at, event.runtime, event.outcome, event.checkout, event.command,
            event.runId ?? null, event.sessionId ?? null, event.toolUseId ?? null);
      },
      counts(filter: BypassEventFilter): Record<BypassOutcome, number> {
        const clauses = ["runtime = 'claude'"];
        const values: Cell[] = [];
        if (filter.since !== undefined) { clauses.push("at >= ?"); values.push(filter.since); }
        if (filter.until !== undefined) { clauses.push("at < ?"); values.push(filter.until); }
        if (filter.checkout !== undefined) { clauses.push("checkout = ?"); values.push(filter.checkout); }
        if (filter.sessionId !== undefined) { clauses.push("session_id = ?"); values.push(filter.sessionId); }
        const rows = db.prepare(`SELECT outcome, COUNT(*) AS count FROM bypass_events WHERE ${clauses.join(" AND ")} GROUP BY outcome`).all(...values) as Array<{ outcome: BypassOutcome; count: number }>;
        const counts: Record<BypassOutcome, number> = { denied: 0, granted: 0, passed: 0, refused: 0 };
        for (const row of rows) counts[row.outcome] = row.count;
        return counts;
      },
    },
    insertRun: (r) => insert("runs", RUN_COLS, toCells(r, RUN_JSON, false)),
    getRun(id) {
      const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
      return row ? runFromRow(row) : undefined;
    },
    recordRunQaResult(runId, qa, at) {
      return tx(() => {
        const canonical = canonicalQaResult(qa);
        const existing = db.prepare("SELECT run_id, qa_result, recorded_at FROM run_qa_results WHERE run_id = ?").get(runId) as { run_id: string; qa_result: string; recorded_at: number | bigint } | undefined;
        if (existing) return runQaRow(existing);
        db.prepare("INSERT INTO run_qa_results (run_id, qa_result, recorded_at) VALUES (?, ?, ?)").run(runId, canonical, at);
        return { run_id: runId, qa_result: canonical, recorded_at: at };
      });
    },
    readRunQaResult(runId) {
      const row = db.prepare("SELECT run_id, qa_result, recorded_at FROM run_qa_results WHERE run_id = ?").get(runId) as { run_id: string; qa_result: string; recorded_at: number | bigint } | undefined;
      return row ? runQaRow(row) : undefined;
    },
    listRuns(f) {
      const conds: string[] = [];
      const args: Cell[] = [];
      if (f.active) conds.push("concluded_at IS NULL");
      if (f.since !== undefined) { conds.push("created_at >= ?"); args.push(f.since); }
      for (const [k, v] of Object.entries(f.tags ?? {})) {
        conds.push("json_extract(tags, ?) = ?");
        args.push(`$.${JSON.stringify(k)}`, v);
      }
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      return db.prepare(`SELECT * FROM runs ${where} ORDER BY created_at, id`).all(...args).map(runFromRow);
    },
    insertAttempt: (a) => insert("attempts", ATTEMPT_COLS, toCells(a, ATTEMPT_JSON, true)),
    getAttempt(run, n) {
      const row = db.prepare("SELECT * FROM attempts WHERE run_id = ? AND n = ?").get(run, n);
      return row ? attemptFromRow(row) : undefined;
    },
    attempts: (run) => db.prepare("SELECT * FROM attempts WHERE run_id = ? ORDER BY n").all(run).map(attemptFromRow),
    tierUsage(since) {
      const rows = db.prepare("SELECT tier, COUNT(*) AS count FROM attempts WHERE launched_at >= ? GROUP BY tier").all(since) as Array<{ tier: string; count: number }>;
      return new Map(rows.map((row) => [row.tier, Number(row.count)]));
    },
    modelUsage(since) {
      const rows = db.prepare(
        `SELECT runtime, tier, model, COUNT(*) AS attempts,
           SUM(CASE WHEN tok_input IS NOT NULL OR tok_output IS NOT NULL OR tok_cache_write IS NOT NULL THEN 1 ELSE 0 END) AS counted,
           SUM(COALESCE(tok_input, 0) + COALESCE(tok_output, 0) + COALESCE(tok_cache_write, 0)) AS tokens,
           MAX(CASE WHEN error_kind = 'rate_limited' THEN ended_at END) AS rate_limited_at
         FROM attempts WHERE launched_at >= ? GROUP BY runtime, tier, model`,
      ).all(since) as Array<{ runtime: string; tier: string; model: string; attempts: number; counted: number; tokens: number; rate_limited_at: number | null }>;
      return rows.map((row) => ({
        runtime: row.runtime, tier: row.tier, model: row.model,
        attempts: Number(row.attempts), counted: Number(row.counted), tokens: Number(row.tokens),
        ...(row.rate_limited_at === null ? {} : { rateLimitedAt: Number(row.rate_limited_at) }),
      }));
    },
    budget: {
      snapshots() {
        return (db.prepare("SELECT runtime, windows, source, at FROM budget_snapshots ORDER BY runtime").all() as
          Array<{ runtime: string; windows: string; source: BudgetSnapshot["source"] | "rate_limited"; at: number }>)
          .map((row) => ({ runtime: row.runtime, windows: JSON.parse(row.windows), source: row.source, at: row.at }) as BudgetSnapshot);
      },
      setSnapshot(s) {
        db.prepare(`INSERT INTO budget_snapshots (runtime, windows, source, at) VALUES (?, ?, ?, ?)
          ON CONFLICT (runtime) DO UPDATE SET windows = excluded.windows, source = excluded.source, at = excluded.at`)
          .run(s.runtime, JSON.stringify(s.windows), s.source, s.at);
      },
      overrides() {
        const rows = db.prepare("SELECT runtime, weight FROM budget_overrides ORDER BY runtime").all() as Array<{ runtime: string; weight: number }>;
        return new Map(rows.map((row) => [row.runtime, row.weight]));
      },
      setOverride(runtime, weight, at) {
        db.prepare(`INSERT INTO budget_overrides (runtime, weight, set_at) VALUES (?, ?, ?)
          ON CONFLICT (runtime) DO UPDATE SET weight = excluded.weight, set_at = excluded.set_at`).run(runtime, weight, at);
      },
      clearOverride(runtime) { db.prepare("DELETE FROM budget_overrides WHERE runtime = ?").run(runtime); },
      recentPicks(runtimes, limit) {
        if (runtimes.length === 0 || limit <= 0) return [];
        const rows = db.prepare(`SELECT runtime FROM attempts
          WHERE runtime IN (${runtimes.map(() => "?").join(",")}) AND ended_at IS NOT NULL
          ORDER BY launched_at DESC, rowid DESC LIMIT ?`).all(...runtimes, limit) as Array<{ runtime: string }>;
        return rows.map((row) => row.runtime);
      },
      concludedAttempts(runtime, limit) {
        return db.prepare("SELECT * FROM attempts WHERE runtime = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC, rowid DESC LIMIT ?")
          .all(runtime, limit).map(attemptFromRow);
      },
    },
    casAttempt: (run, n, where, set) =>
      cas("attempts", ATTEMPT_COLS, [["run_id", run], ["n", n]], toCells(where, ATTEMPT_JSON, true), skipUndefined(set)),
    casRun: (id, where, set) =>
      cas("runs", RUN_COLS, [["id", id]], toCells(where, RUN_JSON, false), skipUndefined(set, RUN_JSON)),
    muxState: {
      get(mux, key) {
        const row = db.prepare("SELECT value FROM mux_state WHERE mux = ? AND key = ?").get(mux, key) as
          | { value: string } | undefined;
        return row?.value;
      },
      set(mux, key, value) {
        db.prepare(
          "INSERT INTO mux_state (mux, key, value) VALUES (?, ?, ?) ON CONFLICT (mux, key) DO UPDATE SET value = excluded.value",
        ).run(mux, key, value);
      },
      delete(mux, key) {
        db.prepare("DELETE FROM mux_state WHERE mux = ? AND key = ?").run(mux, key);
      },
    },
    ports: {
      list(branch) {
        const rows = branch === undefined
          ? db.prepare("SELECT branch, service, port FROM port_assignments ORDER BY port").all()
          : db.prepare("SELECT branch, service, port FROM port_assignments WHERE branch = ? ORDER BY port").all(branch);
        return rows.map((row) => {
          const value = row as { branch: string; service: string; port: number };
          return { branch: value.branch, service: value.service, port: value.port };
        });
      },
      insert(rows, at) {
        if (rows.length === 0) return;
        try {
          tx(() => {
            const values = rows.map(() => "(?, ?, ?, ?)").join(", ");
            const args = rows.flatMap((row) => [row.branch, row.service, row.port, at]);
            db.prepare(`INSERT INTO port_assignments (branch, service, port, assigned_at) VALUES ${values}`).run(...args);
          });
        } catch (e) {
          const message = (e as { message?: string }).message ?? "";
          if (/UNIQUE constraint failed|PRIMARY KEY constraint failed/.test(message)) {
            let port: number | undefined;
            if (message.includes("port_assignments.port")) {
              const existingPorts = new Set(db.prepare(
                `SELECT port FROM port_assignments WHERE port IN (${rows.map(() => "?").join(",")})`,
              ).all(...rows.map((row) => row.port)).map((row) => (row as { port: number }).port));
              port = rows.find((row) => existingPorts.has(row.port))?.port;
            } else {
              const existing = db.prepare(
                `SELECT branch, service, port FROM port_assignments WHERE ${rows.map(() => "(branch = ? AND service = ?)").join(" OR ")}`,
              ).all(...rows.flatMap((row) => [row.branch, row.service])) as Array<{ branch: string; service: string; port: number }>;
              port = rows.find((row) => existing.some((stored) => stored.branch === row.branch && stored.service === row.service))?.port;
            }
            throw new PortConflictError(port ?? rows[0]!.port);
          }
          throw e;
        }
      },
      release(branch) { db.prepare("DELETE FROM port_assignments WHERE branch = ?").run(branch); },
    },
    tasks: {
      insertTree: (t) => insert("task_trees", TREE_COLS, toCells(t, new Set(), false)),
      getTree(id) {
        const row = db.prepare("SELECT * FROM task_trees WHERE id = ?").get(id);
        return row ? treeFromRow(row) : undefined;
      },
      listTrees(f) {
        const sql = `SELECT * FROM task_trees ${f.open ? "WHERE closed_at IS NULL" : ""} ORDER BY created_at, id`;
        return db.prepare(sql).all().map(treeFromRow);
      },
      casTree: (id, where, set) => cas("task_trees", TREE_COLS, [["id", id]],
        toCells(where, new Set(), false), skipUndefined(set)),
      insert: (t) => insert("tasks", TASK_COLS, toCells(t, new Set(), false)),
      get(id) {
        const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
        return row ? taskFromRow(row) : undefined;
      },
      list(treeId) {
        return db.prepare("SELECT * FROM tasks WHERE tree_id = ? ORDER BY parent_id, position, id").all(treeId).map(taskFromRow);
      },
      cas: (id, where, set) => cas("tasks", TASK_COLS, [["id", id]],
        toCells(where, new Set(), false), skipUndefined(set)),
      deps(treeId) {
        return db.prepare("SELECT d.task_id, d.depends_on FROM task_deps d JOIN tasks t ON t.id = d.task_id WHERE t.tree_id = ? ORDER BY d.task_id, d.depends_on")
          .all(treeId).map((row) => ({ task_id: row.task_id as string, depends_on: row.depends_on as string }));
      },
      setDeps(taskId, dependsOn) {
        tx(() => {
          db.prepare("DELETE FROM task_deps WHERE task_id = ?").run(taskId);
          const stmt = db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)");
          for (const id of new Set(dependsOn)) stmt.run(taskId, id);
        });
      },
      appendEvent(e) {
        const cells = toCells(e, new Set(), false);
        insert("task_events", EVENT_COLS, cells);
        return Number((db.prepare("SELECT last_insert_rowid() AS seq").get() as { seq: number | bigint }).seq);
      },
      events(f) {
        if (f.treeIds.length === 0) return [];
        return db.prepare(`SELECT * FROM task_events WHERE tree_id IN (${f.treeIds.map(() => "?").join(",")}) AND seq > ? ORDER BY seq`)
          .all(...f.treeIds, f.afterSeq).map(eventFromRow);
      },
      cursor(consumer) {
        return (db.prepare("SELECT seq FROM task_cursors WHERE consumer = ?").get(consumer) as { seq: number } | undefined)?.seq ?? 0;
      },
      setCursor(consumer, seq) {
        db.prepare("INSERT INTO task_cursors (consumer, seq) VALUES (?, ?) ON CONFLICT (consumer) DO UPDATE SET seq = excluded.seq")
          .run(consumer, seq);
      },
    },
    mergeQueue: {
      insert(e) {
        insert("merge_queue", QUEUE_COLS, toCells(e, new Set(), false));
        const id = Number((db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number | bigint }).id);
        return { ...e, id };
      },
      get(id) {
        const row = db.prepare("SELECT * FROM merge_queue WHERE id = ?").get(id);
        return row ? queueEntryFromRow(row) : undefined;
      },
      open(pr) {
        const row = db.prepare(`SELECT * FROM merge_queue WHERE pr = ? AND ${QUEUE_NON_TERMINAL}`).get(pr);
        return row ? queueEntryFromRow(row) : undefined;
      },
      latest(pr) {
        const row = db.prepare("SELECT * FROM merge_queue WHERE pr = ? ORDER BY id DESC LIMIT 1").get(pr);
        return row ? queueEntryFromRow(row) : undefined;
      },
      list(f) {
        const where = f.all ? "" : `WHERE ${QUEUE_NON_TERMINAL}`;
        return db.prepare(`SELECT * FROM merge_queue ${where} ORDER BY enqueued_at, id`).all().map(queueEntryFromRow);
      },
      cas: (id, where, set) => cas("merge_queue", QUEUE_COLS, [["id", id]],
        toCells(where, new Set(), false), skipUndefined(set, new Set())),
      batches: {
        open(input) {
          return tx(() => {
            const base = input.base_tree?.trim();
            if (!base) throw new Error("merge queue: base_tree is required");
            if (!Array.isArray(input.entry_ids) || input.entry_ids.length === 0) throw new Error("merge queue: entry_ids is required");
            for (const entryId of input.entry_ids) {
              const row = db.prepare(`SELECT 1 FROM merge_queue_batch_members m JOIN merge_queue_batches b ON b.id = m.batch_id WHERE m.entry_id = ? AND m.removed_at IS NULL AND b.state = 'open'`).get(entryId);
              if (row) throw new Error("merge queue: entry has active membership");
            }
            db.prepare("INSERT INTO merge_queue_batches (state, base_tree, stack_worktree, inconclusive_retries, claimed_at, updated_at, original_base_tree) VALUES ('open', ?, ?, 0, ?, ?, ?)").run(base, input.stack_worktree ?? null, input.at, input.at, base);
            const id = Number((db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number | bigint }).id);
            const ins = db.prepare("INSERT INTO merge_queue_batch_members (batch_id, entry_id, position) VALUES (?, ?, ?)");
            for (let i = 0; i < input.entry_ids.length; i++) ins.run(id, input.entry_ids[i]!, i);
            return store.mergeQueue.batches.readOpen({ id })!;
          });
        },
        readOpen(selector) {
          let batchRow: Row | undefined;
          if ("id" in selector) {
            batchRow = db.prepare("SELECT * FROM merge_queue_batches WHERE id = ? AND state = 'open'").get(selector.id) as Row | undefined;
          } else {
            const rows = db.prepare(`SELECT b.* FROM merge_queue_batches b JOIN merge_queue_batch_members m ON m.batch_id = b.id WHERE m.entry_id = ? AND m.removed_at IS NULL AND b.state = 'open'`).all(selector.entry_id) as Row[];
            if (rows.length > 1) throw new Error("merge queue: multiple open batches");
            batchRow = rows[0];
          }
          if (!batchRow) return undefined;
          const members = (db.prepare("SELECT entry_id, position, expected_tree, review_run_id, removed_at, head_sha, source_sha, pushed_sha, merged_diff_id, checks_pending_ms FROM merge_queue_batch_members WHERE batch_id = ? AND removed_at IS NULL ORDER BY position").all(batchRow.id as number) as Row[]).map(r => {
            const m: Record<string, unknown> = { entry_id: r.entry_id as number, position: r.position as number, checks_pending_ms: Number(r.checks_pending_ms ?? 0) };
            if (r.expected_tree != null) m.expected_tree = r.expected_tree;
            if (r.review_run_id != null) m.review_run_id = r.review_run_id;
            if (r.removed_at != null) m.removed_at = r.removed_at;
            if (r.head_sha != null) m.head_sha = r.head_sha;
            if (r.source_sha != null) m.source_sha = r.source_sha;
            if (r.pushed_sha != null) m.pushed_sha = r.pushed_sha;
            if (r.merged_diff_id != null) m.merged_diff_id = r.merged_diff_id;
            return m;
          });
          const b: Record<string, unknown> = {
            id: batchRow.id, state: batchRow.state, base_tree: batchRow.base_tree,
            inconclusive_retries: Number(batchRow.inconclusive_retries ?? 0),
            claimed_at: batchRow.claimed_at, updated_at: batchRow.updated_at, members,
          };
          for (const [k, v] of Object.entries(batchRow)) {
            if (["id", "state", "base_tree", "inconclusive_retries", "claimed_at", "updated_at"].includes(k)) continue;
            if (v != null) b[k] = v;
          }
          return b as unknown as import("./store.ts").MergeQueueBatch;
        },
        listOpen() {
          const ids = db.prepare("SELECT id FROM merge_queue_batches WHERE state = 'open' ORDER BY id").all() as { id: number }[];
          return ids.map(({ id }) => store.mergeQueue.batches.readOpen({ id })!);
        },
        claimedMemberCount(id) {
          const row = db.prepare("SELECT COUNT(*) AS count FROM merge_queue_batch_members WHERE batch_id = ?").get(id) as { count: number };
          return row.count;
        },
        childRecorded(runId) {
          const row = db.prepare(`SELECT 1 AS found FROM merge_queue_batches b
            WHERE b.state = 'open'
              AND (SELECT COUNT(*) FROM merge_queue_batch_members WHERE batch_id = b.id) >= 2
              AND (
                b.qa_run_id = ?
                OR EXISTS (SELECT 1 FROM merge_queue_batch_members m WHERE m.batch_id = b.id AND m.review_run_id = ?)
                OR EXISTS (SELECT 1 FROM merge_queue_batch_qa q WHERE q.batch_id = b.id AND q.qa_run_id = ?)
              )
            LIMIT 1`).get(runId, runId, runId);
          return row !== undefined;
        },
        setStack(id, set) {
          if (!set.stack_worktree.trim() || !set.base_tree.trim()) return false;
          return Number(db.prepare(`UPDATE merge_queue_batches SET stack_worktree = ?, updated_at = ?
            WHERE id = ? AND state = 'open' AND base_tree = ? AND (stack_worktree IS NULL OR stack_worktree = ?)`)
            .run(set.stack_worktree, set.updated_at, id, set.base_tree, set.stack_worktree).changes) > 0;
        },
        setExpectedTrees(id, trees, at) {
          return tx(() => {
            const batch = store.mergeQueue.batches.readOpen({ id });
            if (!batch || trees.length !== batch.members.length) return false;
            for (let i = 0; i < trees.length; i++) {
              if (trees[i]!.entry_id !== batch.members[i]!.entry_id || !trees[i]!.expected_tree.trim()) return false;
            }
            const update = db.prepare("UPDATE merge_queue_batch_members SET expected_tree = ? WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL");
            for (const tree of trees) update.run(tree.expected_tree, id, tree.entry_id);
            db.prepare(`UPDATE merge_queue_batches SET qa_class = NULL, tested_tree = NULL, qa_run_id = NULL,
              inconclusive_retries = 0, resolve_cursor = NULL, updated_at = ? WHERE id = ? AND state = 'open'`).run(at, id);
            return true;
          });
        },
        attachQaRun(id, trees, runId, at) {
          if (!runId.trim()) return false;
          return tx(() => {
            const batch = store.mergeQueue.batches.readOpen({ id });
            if (!batch || batch.qa_run_id || trees.length === 0 || trees.length !== batch.members.length) return false;
            for (let i = 0; i < trees.length; i++) {
              const expected = trees[i]!;
              const member = batch.members[i]!;
              if (expected.entry_id !== member.entry_id || !expected.expected_tree.trim() || expected.expected_tree !== member.expected_tree) return false;
            }
            return Number(db.prepare(`UPDATE merge_queue_batches SET qa_run_id = ?, updated_at = ?, needs_retest = 0
              WHERE id = ? AND state = 'open' AND qa_run_id IS NULL`).run(runId, at, id).changes) > 0;
          });
        },
        attachReviewRun(id, entryId, runId, at) {
          if (!runId.trim()) return false;
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET review_run_id = ?
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL AND review_run_id IS NULL
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(runId, id, entryId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        replaceReviewRun(id, entryId, fromRunId, toRunId, at) {
          if (!toRunId.trim()) return false;
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET review_run_id = ?
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL AND review_run_id = ?
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(toRunId, id, entryId, fromRunId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        removeMember(id, entryId, at) {
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET removed_at = ?
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(at, id, entryId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        closeEmpty(id, at) {
          return Number(db.prepare(`UPDATE merge_queue_batches SET state = 'closed', closed_at = ?,
            duration_ms = ? - claimed_at, updated_at = ? WHERE id = ? AND state = 'open'
            AND NOT EXISTS (SELECT 1 FROM merge_queue_batch_members WHERE batch_id = ? AND removed_at IS NULL)`)
            .run(at, at, at, id, id).changes) > 0;
        },
        recordQa(id, set) {
          if (set.inconclusive_retries === undefined) {
            const cols = ["qa_class = ?", "updated_at = ?"];
            const args: Cell[] = [set.qa_class, set.updated_at];
            if ("tested_tree" in set) { cols.push("tested_tree = ?"); args.push(set.tested_tree ?? null); }
            if ("qa_run_id" in set) { cols.push("qa_run_id = ?"); args.push(set.qa_run_id ?? null); }
            args.push(id);
            return Number(db.prepare(`UPDATE merge_queue_batches SET ${cols.join(", ")} WHERE id = ? AND state = 'open' AND qa_class IS NULL`).run(...args).changes) > 0;
          }
          const cols = ["qa_class = ?", "qa_run_id = ?", "updated_at = ?", "inconclusive_retries = ?"];
          const args: Cell[] = [set.qa_class, set.qa_run_id ?? null, set.updated_at, set.inconclusive_retries];
          if ("tested_tree" in set) { cols.push("tested_tree = ?"); args.push(set.tested_tree ?? null); }
          args.push(id, "inconclusive", set.previousQaRunId ?? null, set.inconclusive_retries - 1);
          return Number(db.prepare(`UPDATE merge_queue_batches SET ${cols.join(", ")} WHERE id = ? AND state = 'open' AND qa_class = ? AND qa_run_id = ? AND inconclusive_retries = ?`).run(...args).changes) > 0;
        },
        replaceBaseAndExpectedTrees(id, previousBase, newBase, survivors, at) {
          return tx(() => {
            if (!newBase.trim()) return false;
            const batch = store.mergeQueue.batches.readOpen({ id });
            if (!batch || batch.base_tree !== previousBase) return false;
            const nonTerminal = batch.members.filter(m => {
              const entry = store.mergeQueue.get(m.entry_id);
              return entry !== undefined && !BATCH_MEMBER_TERMINAL.includes(entry.state);
            });
            if (survivors.length !== nonTerminal.length) return false;
            const survivorIds = new Set<number>();
            for (const s of survivors) {
              if (!s.expected_tree.trim() || survivorIds.has(s.entry_id)) return false;
              survivorIds.add(s.entry_id);
            }
            for (const m of nonTerminal) if (!survivorIds.has(m.entry_id)) return false;
            const update = db.prepare("UPDATE merge_queue_batch_members SET expected_tree = ?, head_sha = NULL WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL");
            for (const s of survivors) update.run(s.expected_tree, id, s.entry_id);
            db.prepare(`UPDATE merge_queue_batches SET base_tree = ?, qa_class = NULL, tested_tree = NULL, qa_run_id = NULL,
              inconclusive_retries = 0, resolve_cursor = NULL, updated_at = ? WHERE id = ? AND state = 'open'`).run(newBase, at, id);
            return true;
          });
        },
        closeTerminal(id, at) {
          return tx(() => {
            const batch = store.mergeQueue.batches.readOpen({ id });
            if (!batch) return false;
            for (const m of batch.members) {
              const entry = store.mergeQueue.get(m.entry_id);
              if (!entry || !BATCH_MEMBER_TERMINAL.includes(entry.state)) return false;
            }
            // Clear an F6 bisect cursor on the same row that closes. Leave every other cursor,
            // including `uncertain_merge:`, untouched.
            return Number(db.prepare(`UPDATE merge_queue_batches SET state = 'closed', closed_at = ?,
              duration_ms = ? - claimed_at, updated_at = ?,
              resolve_cursor = CASE WHEN resolve_cursor LIKE 'bisect:%' THEN NULL ELSE resolve_cursor END
              WHERE id = ? AND state = 'open'`).run(at, at, at, id).changes) > 0;
          });
        },
        deleteQaMemos(batchId) {
          db.prepare("DELETE FROM merge_queue_batch_qa WHERE batch_id = ?").run(batchId);
        },
        invalidateRemovedStack(id, entryId, at) {
          return Number(db.prepare(`UPDATE merge_queue_batches SET qa_class = NULL, tested_tree = NULL, qa_run_id = NULL,
            inconclusive_retries = 0, removal_entry_id = ?, needs_retest = 0, updated_at = ?,
            resolve_cursor = CASE WHEN resolve_cursor LIKE 'bisect:%' THEN NULL ELSE resolve_cursor END
            WHERE id = ? AND state = 'open'`).run(entryId, at, id).changes) > 0;
        },
        recordMergedDiffIfAbsent(id, entryId, diffId, at) {
          if (!diffId.trim()) return false;
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET merged_diff_id = ?
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL AND merged_diff_id IS NULL
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(diffId, id, entryId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        clearReviewRun(id, entryId, expectedRunId, at) {
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET review_run_id = NULL
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL AND review_run_id = ?
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(id, entryId, expectedRunId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        commitRestack(id, previousBase, newBase, survivors, clearReviewEntryIds, at, needsRetest) {
          return tx(() => {
            if (!newBase.trim()) return false;
            const batch = store.mergeQueue.batches.readOpen({ id });
            if (!batch || batch.base_tree !== previousBase) return false;
            if (batch.resolve_cursor?.startsWith("uncertain_merge:")) return false;
            const nonTerminal = batch.members.filter(m => {
              const entry = store.mergeQueue.get(m.entry_id);
              return entry !== undefined && !BATCH_MEMBER_TERMINAL.includes(entry.state);
            });
            if (survivors.length !== nonTerminal.length) return false;
            const survivorIds = new Set<number>();
            for (const s of survivors) {
              if (!s.expected_tree.trim() || !s.merged_diff_id.trim() || survivorIds.has(s.entry_id)) return false;
              survivorIds.add(s.entry_id);
            }
            for (const m of nonTerminal) if (!survivorIds.has(m.entry_id)) return false;
            const update = db.prepare("UPDATE merge_queue_batch_members SET expected_tree = ?, merged_diff_id = ?, head_sha = NULL, checks_pending_ms = 0 WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL");
            for (const s of survivors) update.run(s.expected_tree, s.merged_diff_id, id, s.entry_id);
            const clearReview = db.prepare("UPDATE merge_queue_batch_members SET review_run_id = NULL WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL");
            for (const entryId of clearReviewEntryIds) clearReview.run(id, entryId);
            db.prepare(`UPDATE merge_queue_batches SET base_tree = ?, qa_class = NULL, tested_tree = NULL, qa_run_id = NULL,
              inconclusive_retries = 0, resolve_cursor = NULL, updated_at = ?,
              needs_retest = CASE WHEN ? THEN 1 ELSE needs_retest END,
              removal_entry_id = CASE WHEN ? THEN NULL ELSE removal_entry_id END
              WHERE id = ? AND state = 'open'`).run(newBase, at, needsRetest ? 1 : 0, needsRetest ? 1 : 0, id);
            return true;
          });
        },
        closeAfterRemoval(id, at) {
          return tx(() => {
            const batch = store.mergeQueue.batches.readOpen({ id });
            if (!batch) return false;
            for (const m of batch.members) {
              const entry = store.mergeQueue.get(m.entry_id);
              if (!entry || !BATCH_MEMBER_TERMINAL.includes(entry.state)) return false;
            }
            return Number(db.prepare(`UPDATE merge_queue_batches SET state = 'closed', closed_at = ?,
              duration_ms = ? - claimed_at, updated_at = ?, removal_entry_id = NULL, needs_retest = 0
              WHERE id = ? AND state = 'open'`).run(at, at, at, id).changes) > 0;
          });
        },
        closeSettled(id, at) {
          return tx(() => {
            const batch = store.mergeQueue.batches.readOpen({ id });
            if (!batch) return false;
            for (const m of batch.members) {
              const entry = store.mergeQueue.get(m.entry_id);
              if (!entry || !BATCH_MEMBER_SETTLED.includes(entry.state)) return false;
            }
            return Number(db.prepare(`UPDATE merge_queue_batches SET state = 'closed', closed_at = ?,
              duration_ms = ? - claimed_at, updated_at = ?, removal_entry_id = NULL, needs_retest = 0,
              resolve_cursor = CASE WHEN resolve_cursor LIKE 'bisect:%' THEN NULL ELSE resolve_cursor END
              WHERE id = ? AND state = 'open'`).run(at, at, at, id).changes) > 0;
          });
        },
        recordIncident(input) {
          return tx(() => {
            const exists = db.prepare("SELECT 1 FROM merge_queue_batch_incidents WHERE batch_id = ?").get(input.batchId);
            if (exists) return false;
            db.prepare(`INSERT INTO merge_queue_batch_incidents
              (batch_id, entry_id, landed_pr, merge_sha, expected_tree, actual_tree, state, drain, next_step, detected_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(input.batchId, input.entryId, input.landedPr, input.mergeSha, input.expectedTree,
                input.actualTree, input.state, input.drain, input.nextStep, input.at);
            return true;
          });
        },
        latestUnresolvedIncident() {
          return incidentFromRow(db.prepare("SELECT * FROM merge_queue_batch_incidents ORDER BY id DESC LIMIT 1").get() as Row | undefined);
        },
        incidentFor(batchId) {
          return incidentFromRow(db.prepare("SELECT * FROM merge_queue_batch_incidents WHERE batch_id = ? ORDER BY id DESC LIMIT 1").get(batchId) as Row | undefined);
        },
        settlePendingComparison(batchId, action) {
          return tx(() => {
            if (action.kind === "mismatched") {
              if (!action.actualTree.trim()) return false;
              // One assignment keeps the confirmed_mismatch CHECK (actual_tree IS NOT NULL) true. `at` is not stored.
              return Number(db.prepare(`UPDATE merge_queue_batch_incidents
                SET state = 'confirmed_mismatch', actual_tree = ?
                WHERE batch_id = ? AND state = 'pending_comparison'`).run(action.actualTree, batchId).changes) > 0;
            }
            return Number(db.prepare(`DELETE FROM merge_queue_batch_incidents
              WHERE batch_id = ? AND state = 'pending_comparison'`).run(batchId).changes) > 0;
          });
        },
        setResolveCursor(id, cursor, at) {
          return Number(db.prepare(`UPDATE merge_queue_batches SET resolve_cursor = ?, updated_at = ?
            WHERE id = ? AND state = 'open'`).run(cursor, at, id).changes) > 0;
        },
        casResolveCursor(id, from, to, at) {
          const predicate = from === null ? "resolve_cursor IS NULL" : "resolve_cursor = ?";
          const args = from === null ? [to, at, id] : [to, at, id, from];
          return Number(db.prepare(`UPDATE merge_queue_batches SET resolve_cursor = ?, updated_at = ?
            WHERE id = ? AND state = 'open' AND ${predicate}`).run(...args).changes) > 0;
        },
        recordHead(id, entryId, headSha, at) {
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET head_sha = ?, pushed_sha = ?
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL AND head_sha IS NULL
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(headSha, headSha, id, entryId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        headOf(id, entryId) {
          const row = db.prepare("SELECT head_sha FROM merge_queue_batch_members WHERE batch_id = ? AND entry_id = ?")
            .get(id, entryId) as { head_sha: string | null } | undefined;
          return row?.head_sha ?? undefined;
        },
        pushedShaOf(id, entryId) {
          const row = db.prepare("SELECT pushed_sha FROM merge_queue_batch_members WHERE batch_id = ? AND entry_id = ?")
            .get(id, entryId) as { pushed_sha: string | null } | undefined;
          return row?.pushed_sha ?? undefined;
        },
        recordSourceSha(id, entryId, sourceSha, at) {
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET source_sha = ?
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL AND source_sha IS NULL
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(sourceSha, id, entryId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        sourceShaOf(id, entryId) {
          const row = db.prepare("SELECT source_sha FROM merge_queue_batch_members WHERE batch_id = ? AND entry_id = ?")
            .get(id, entryId) as { source_sha: string | null } | undefined;
          return row?.source_sha ?? undefined;
        },
        forEntry(entryId) {
          const row = db.prepare("SELECT batch_id FROM merge_queue_batch_members WHERE entry_id = ? ORDER BY batch_id DESC LIMIT 1")
            .get(entryId) as { batch_id: number } | undefined;
          return row?.batch_id;
        },
        recordOriginalBaseIfAbsent(id, tree, at) {
          if (!tree.trim()) return false;
          return Number(db.prepare(`UPDATE merge_queue_batches SET original_base_tree = ?, updated_at = ?
            WHERE id = ? AND state = 'open' AND original_base_tree IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM merge_queue_batch_members m
                JOIN merge_queue q ON q.id = m.entry_id
                WHERE m.batch_id = merge_queue_batches.id AND q.state = 'merged'
              )`).run(tree, at, id).changes) > 0;
        },
        abortOpen(at) {
          return Number(db.prepare(`UPDATE merge_queue_batches SET aborted_at = ?, updated_at = ?
            WHERE state = 'open' AND aborted_at IS NULL`).run(at, at).changes);
        },
        clearAborted(at) {
          return Number(db.prepare(`UPDATE merge_queue_batches SET aborted_at = NULL, updated_at = ?
            WHERE state = 'open' AND aborted_at IS NOT NULL`).run(at).changes);
        },
        clearHeads(id, entryIds, at) {
          return tx(() => {
            if (entryIds.length === 0) return false;
            const seen = new Set<number>();
            for (const entryId of entryIds) {
              if (seen.has(entryId)) return false;
              seen.add(entryId);
            }
            const open = db.prepare("SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open'").get(id);
            if (!open) return false;
            const live = new Set((db.prepare("SELECT entry_id FROM merge_queue_batch_members WHERE batch_id = ? AND removed_at IS NULL").all(id) as { entry_id: number }[]).map(member => member.entry_id));
            for (const entryId of entryIds) if (!live.has(entryId)) return false;
            const update = db.prepare("UPDATE merge_queue_batch_members SET head_sha = NULL, pushed_sha = NULL, checks_pending_ms = 0 WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL");
            for (const entryId of entryIds) update.run(id, entryId);
            db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return true;
          });
        },
        addChecksPendingMs(id, entryId, ms, at) {
          if (!Number.isFinite(ms) || ms <= 0) return false;
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET checks_pending_ms = checks_pending_ms + ?
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(ms, id, entryId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        resetChecksPendingMs(id, entryId, at) {
          return tx(() => {
            const changed = Number(db.prepare(`UPDATE merge_queue_batch_members SET checks_pending_ms = 0
              WHERE batch_id = ? AND entry_id = ? AND removed_at IS NULL AND checks_pending_ms != 0
                AND EXISTS (SELECT 1 FROM merge_queue_batches WHERE id = ? AND state = 'open')`)
              .run(id, entryId, id).changes) > 0;
            if (changed) db.prepare("UPDATE merge_queue_batches SET updated_at = ? WHERE id = ?").run(at, id);
            return changed;
          });
        },
        advanceBase(batchId, fromBase, toBase, at) {
          if (!toBase.trim()) return false;
          return Number(db.prepare(`UPDATE merge_queue_batches SET base_tree = ?, updated_at = ?
            WHERE id = ? AND state = 'open' AND base_tree = ?`).run(toBase, at, batchId, fromBase).changes) > 0;
        },
        insertQa(row: BatchQaInsert) {
          if (!QA_PHASES.has(row.phase) || !isQaAttempt(row.attempt)) return false;
          if (row.class !== undefined && row.class !== "green" && row.class !== "real_red" && row.class !== "inconclusive") return false;
          if (row.class === "inconclusive" && (typeof row.inconclusiveReason !== "string" || row.inconclusiveReason.length === 0)) return false;
          const classified = row.class !== undefined;
          let failureNames: string | null;
          try { failureNames = classified ? failureNamesJson(row.failureNames) : null; }
          catch { return false; }
          try {
            db.prepare(`INSERT INTO merge_queue_batch_qa
              (batch_id, member_key, base_tree, phase, attempt, state, class, tested_tree, qa_run_id, failure_count, failure_names, inconclusive_reason, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(row.batchId, row.memberKey, row.baseTree, row.phase, row.attempt,
                classified ? "classified" : "dispatched",
                row.class ?? null,
                classified ? (row.testedTree ?? null) : null,
                row.qaRunId ?? null,
                classified ? (row.failureCount ?? null) : null,
                failureNames,
                row.class === "inconclusive" ? row.inconclusiveReason ?? null : null,
                row.at, row.at);
            return true;
          } catch (error) {
            if (isUniqueConstraint(error)) return false;
            throw error;
          }
        },
        attachQaMemoRun(batchId, memberKey, baseTree, phase, attempt, runId, at) {
          if (!runId.trim()) return false;
          return Number(db.prepare(`UPDATE merge_queue_batch_qa SET qa_run_id = ?, updated_at = ?
            WHERE batch_id = ? AND member_key = ? AND base_tree = ? AND phase = ? AND attempt = ?
              AND state = 'dispatched' AND qa_run_id IS NULL`).run(runId, at, batchId, memberKey, baseTree, phase, attempt).changes) > 0;
        },
        qaFor(batchId, memberKey, baseTree, phase) {
          return (db.prepare(`SELECT * FROM merge_queue_batch_qa
            WHERE batch_id = ? AND member_key = ? AND base_tree = ? AND phase = ?
            ORDER BY attempt`).all(batchId, memberKey, baseTree, phase) as Row[]).map(batchQaFromRow);
        },
        listQa(batchId) {
          return (db.prepare("SELECT * FROM merge_queue_batch_qa WHERE batch_id = ? ORDER BY id").all(batchId) as Row[]).map(batchQaFromRow);
        },
        hasClassifyRow(batchId, memberKey, qaRunId) {
          return db.prepare(`SELECT 1 FROM merge_queue_batch_qa
            WHERE batch_id = ? AND member_key = ? AND phase = 'classify' AND qa_run_id IS ? LIMIT 1`)
            .get(batchId, memberKey, qaRunId ?? null) !== undefined;
        },
        classifyQa(batchId, memberKey, baseTree, phase, attempt, outcome: BatchQaOutcome, at) {
          if (!QA_PHASES.has(phase) || !isQaAttempt(attempt)) return false;
          if (outcome.class !== "green" && outcome.class !== "real_red" && outcome.class !== "inconclusive") return false;
          if (outcome.class === "inconclusive" && (typeof outcome.inconclusiveReason !== "string" || outcome.inconclusiveReason.length === 0)) return false;
          let failureNames: string | null;
          try { failureNames = failureNamesJson(outcome.failureNames); }
          catch { return false; }
          return Number(db.prepare(`UPDATE merge_queue_batch_qa SET
            state = 'classified', class = ?, tested_tree = ?, qa_run_id = COALESCE(?, qa_run_id),
            failure_count = ?, failure_names = ?, inconclusive_reason = ?, updated_at = ?
            WHERE batch_id = ? AND member_key = ? AND base_tree = ? AND phase = ? AND attempt = ? AND state = 'dispatched'`)
            .run(outcome.class, outcome.testedTree ?? null, outcome.qaRunId ?? null,
              outcome.failureCount ?? null, failureNames,
              outcome.class === "inconclusive" ? outcome.inconclusiveReason ?? null : null,
              at, batchId, memberKey, baseTree, phase, attempt).changes) > 0;
        },
        vanishQa(batchId, memberKey, baseTree, phase, attempt, at) {
          if (!QA_PHASES.has(phase) || !isQaAttempt(attempt)) return false;
          return Number(db.prepare(`UPDATE merge_queue_batch_qa SET
            state = 'vanished', class = 'inconclusive', inconclusive_reason = 'timeout', updated_at = ?
            WHERE batch_id = ? AND member_key = ? AND base_tree = ? AND phase = ? AND attempt = ? AND state = 'dispatched'`)
            .run(at, batchId, memberKey, baseTree, phase, attempt).changes) > 0;
        },
        recentDurations(cap) {
          if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1) throw new Error("merge queue: cap must be a positive integer");
          const rows = db.prepare(`SELECT duration_ms FROM merge_queue_batches
            WHERE state = 'closed' AND duration_ms IS NOT NULL AND duration_ms >= 0 AND qa_class IS NOT NULL
            ORDER BY closed_at DESC, id DESC
            LIMIT ?`).all(cap) as { duration_ms: number | bigint }[];
          return rows.map(row => Number(row.duration_ms));
        },
      },
      lock() {
        const row = db.prepare("SELECT * FROM merge_queue_lock WHERE id = 1").get();
        return row ? queueLockFromRow(row) : undefined;
      },
      setLock(l) {
        const cells = toCells(l, QUEUE_LOCK_JSON, false);
        for (const col of cells.keys()) if (!QUEUE_LOCK_COLS.includes(col)) throw new Error(`unknown column merge_queue_lock.${col}`);
        const cols = [...cells.keys()];
        db.prepare(`INSERT INTO merge_queue_lock (id, ${cols.join(",")}) VALUES (1, ${cols.map(() => "?").join(",")})`
          + ` ON CONFLICT (id) DO UPDATE SET ${cols.map(col => `${col} = excluded.${col}`).join(",")}`)
          .run(...cols.map(col => cells.get(col)!));
      },
      clearLock() { db.prepare("DELETE FROM merge_queue_lock WHERE id = 1").run(); },
    },
    sessionLock: {
      acquire(owner, now, leaseMs) {
        return tx(() => Number(db.prepare(`UPDATE session_lock
          SET lock_owner = ?, lock_expires_at = ?
          WHERE id = 1 AND (lock_owner IS NULL OR lock_expires_at <= ?)`)
          .run(owner, now + leaseMs, now).changes) === 1);
      },
      release(owner) {
        db.prepare("UPDATE session_lock SET lock_owner = NULL, lock_expires_at = NULL WHERE id = 1 AND lock_owner = ?").run(owner);
      },
    },
    session: {
      start({ mainSha, startedAt }) {
        const result = db.prepare("INSERT INTO session_markers (main_sha, started_at) VALUES (?, ?)").run(mainSha, startedAt);
        return Number(result.lastInsertRowid);
      },
      get(id) {
        const row = db.prepare("SELECT * FROM session_markers WHERE id = ?").get(id);
        return row ? sessionFromRow(row) : undefined;
      },
      latest() {
        const row = db.prepare("SELECT * FROM session_markers ORDER BY id DESC LIMIT 1").get();
        return row ? sessionFromRow(row) : undefined;
      },
      setState(id, state, finishedAt) {
        db.prepare("UPDATE session_markers SET state = ?, finished_at = COALESCE(?, finished_at) WHERE id = ?")
          .run(state, finishedAt ?? null, id);
      },
      storePrepare(id, worktrees) {
        return tx(() => {
          const changed = db.prepare("UPDATE session_markers SET prepare_seq = prepare_seq + 1 WHERE id = ?").run(id);
          if (Number(changed.changes) === 0) throw new Error(`session ${id} not found`);
          const seq = (db.prepare("SELECT prepare_seq FROM session_markers WHERE id = ?").get(id) as { prepare_seq: number }).prepare_seq;
          db.prepare("DELETE FROM session_prepared_worktrees WHERE session_id = ?").run(id);
          const insert = db.prepare(`INSERT INTO session_prepared_worktrees
            (session_id, prepare_seq, path, branch, issue, status, pane_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
          for (const worktree of worktrees) {
            insert.run(id, seq, worktree.path, worktree.branch, worktree.issue ?? null,
              worktree.status, worktree.pane === undefined ? null : JSON.stringify(worktree.pane));
          }
          return seq;
        });
      },
      getPrepare(id, seq) {
        return db.prepare("SELECT * FROM session_prepared_worktrees WHERE session_id = ? AND prepare_seq = ? ORDER BY path")
          .all(id, seq).map(preparedFromRow);
      },
      setOutcome(id, path, outcome, at) {
        setSessionStep(id, "outcome", path, "done", at, JSON.stringify(outcome));
      },
      outcomes(id) {
        return Object.fromEntries((db.prepare("SELECT key, reason FROM session_steps WHERE session_id = ? AND step = 'outcome' AND state = 'done'")
          .all(id) as Array<{ key: string; reason: string }>).map(row => [row.key, JSON.parse(row.reason)]));
      },
      stepState(id, step, key) {
        return (db.prepare("SELECT state FROM session_steps WHERE session_id = ? AND step = ? AND key = ?")
          .get(id, step, key) as { state: SessionStepState } | undefined)?.state;
      },
      stepStarted(id, step, key, at) { setSessionStep(id, step, key, "started", at); },
      stepDone(id, step, key, at) { setSessionStep(id, step, key, "done", at); },
      stepFailed(id, step, key, at, reason) { setSessionStep(id, step, key, "failed", at, reason); },
      capture(row) {
        if (row.state === "audit") {
          if (row.feature_key === undefined || row.audit === undefined) {
            throw new Error("an audit capture requires both feature_key and audit");
          }
          if (row.audit.feature_key !== row.feature_key) {
            throw new Error(`capture feature_key "${row.feature_key}" does not match audit.feature_key "${row.audit.feature_key}"`);
          }
        } else if (row.feature_key !== undefined || row.audit !== undefined) {
          throw new Error(`a "${row.state}" capture must not carry a feature key or audit`);
        }
        db.prepare(`INSERT INTO session_audit_captures (session_id, prepare_seq, path, feature_key, audit_json, state, reason)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (session_id, prepare_seq, path) DO NOTHING`)
          .run(row.sessionId, row.prepareSeq, row.path, row.feature_key ?? null,
            row.audit === undefined ? null : JSON.stringify(row.audit), row.state, row.reason ?? null);
      },
      captures(sessionId, prepareSeq) {
        return db.prepare("SELECT * FROM session_audit_captures WHERE session_id = ? AND prepare_seq = ? ORDER BY path")
          .all(sessionId, prepareSeq).map((row) => captureFromRow(row as Row));
      },
    },
    uxAnnotations: {
      insert(r) {
        return tx(() => {
          // Check if client_id already exists
          const existing = db.prepare("SELECT * FROM ux_annotations WHERE client_id = ?").get(r.client_id);
          if (existing) {
            return annotationFromRow(existing);
          }
          // Get max seq for this checkout
          const maxSeqRow = db.prepare("SELECT MAX(seq) AS max_seq FROM ux_annotations WHERE checkout = ?").get(r.checkout) as { max_seq: number | null } | undefined;
          const seq = (maxSeqRow?.max_seq ?? 0) + 1;
          const now = r.updated_at;
          const done = r.done ?? false;
          const doneBy = r.done_by ?? null;
          db.prepare(`
            INSERT INTO ux_annotations (id, client_id, checkout, slug, seq, state, payload, reply, created_at, delivered_at, addressed_at, reminded_at, updated_at, done, done_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(r.id, r.client_id, r.checkout, r.slug, seq, r.state, r.payload, r.reply ?? null, r.created_at, r.delivered_at ?? null, r.addressed_at ?? null, r.reminded_at ?? null, now, done ? 1 : 0, doneBy);
          return { ...r, seq, updated_at: now, done, done_by: doneBy };
        });
      },
      byClientId(clientId) {
        const row = db.prepare("SELECT * FROM ux_annotations WHERE client_id = ?").get(clientId);
        return row ? annotationFromRow(row) : undefined;
      },
      get(id) {
        const row = db.prepare("SELECT * FROM ux_annotations WHERE id = ?").get(id);
        return row ? annotationFromRow(row) : undefined;
      },
      list(f) {
        const conditions: string[] = ["checkout = ?"];
        const args: Cell[] = [f.checkout];
        if (f.slug !== undefined) { conditions.push("slug = ?"); args.push(f.slug); }
        if (f.states !== undefined && f.states.length > 0) {
          conditions.push(`state IN (${f.states.map(() => "?").join(",")})`);
          args.push(...f.states);
        }
        if (f.updatedAfter !== undefined) { conditions.push("updated_at > ?"); args.push(f.updatedAfter); }
        const where = `WHERE ${conditions.join(" AND ")}`;
        return db.prepare(`SELECT * FROM ux_annotations ${where} ORDER BY seq`).all(...args).map(annotationFromRow);
      },
      cas(id, fromStates, set) {
        if (fromStates.length === 0) return false;
        const defined = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined));
        if (Object.keys(defined).length === 0) return false;
        const setCols = Object.keys(defined);
        const setArgs = Object.values(defined).map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v)) as Cell[];
        const placeholders = fromStates.map(() => "?").join(",");
        const sql = `UPDATE ux_annotations SET ${setCols.map((c) => `${c} = ?`).join(", ")} WHERE id = ? AND state IN (${placeholders})`;
        const result = db.prepare(sql).run(...setArgs, id, ...fromStates);
        return Number(result.changes) > 0;
      },
      stampReminded(checkout, at) {
        return tx(() => {
          const result = db.prepare(`
            UPDATE ux_annotations
            SET reminded_at = ?, updated_at = ?
            WHERE checkout = ? AND state = 'queued' AND reminded_at IS NULL
          `).run(at, at, checkout);
          return Number(result.changes);
        });
      },
    },
    panes: undefined as unknown as PaneRegistry,
    paneRows(mux) {
      return db.prepare("SELECT ref, screen, run_id, n, claimed_at FROM panes WHERE mux = ?").all(mux).map((row) => {
        const value = row as { ref: string | null; screen: string; run_id: string; n: number; claimed_at: number };
        return { ...value, ref: value.ref === null ? null : JSON.parse(value.ref) };
      });
    },
    putPane(row) {
      db.prepare("INSERT INTO panes (mux, ref, screen, run_id, n, claimed_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (mux, ref) DO UPDATE SET screen=excluded.screen, run_id=excluded.run_id, n=excluded.n, claimed_at=excluded.claimed_at")
        .run(row.mux, JSON.stringify(row.ref), row.screen, row.run_id, row.n, row.claimed_at);
    },
    deletePane(mux, ref) { db.prepare("DELETE FROM panes WHERE mux = ? AND ref = ?").run(mux, JSON.stringify(ref)); },
    reservePane(row) {
      db.prepare("INSERT INTO panes (mux, ref, screen, run_id, n, claimed_at) VALUES (?, NULL, ?, ?, ?, ?)")
        .run(row.mux, row.screen, row.run_id, row.n, row.claimed_at);
    },
    completePane(mux, runId, n, ref, claimedAt) {
      const result = db.prepare("UPDATE panes SET ref = ?, claimed_at = ? WHERE mux = ? AND run_id = ? AND n = ? AND ref IS NULL")
        .run(JSON.stringify(ref), claimedAt, mux, runId, n);
      if (Number(result.changes) !== 1) throw new Error("pane reservation was lost");
    },
    deletePaneReservation(mux, runId, n) {
      db.prepare("DELETE FROM panes WHERE mux = ? AND run_id = ? AND n = ? AND ref IS NULL").run(mux, runId, n);
    },
    insertMessage(m, recipients) {
      tx(() => {
        insert("messages", MESSAGE_COLS, toCells(m, new Set(), false));
        const stmt = db.prepare("INSERT INTO deliveries (message_id, recipient, state) VALUES (?, ?, 'sent')");
        for (const recipient of recipients) stmt.run(m.id, recipient);
      });
    },
    getMessage(id) {
      const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
      return row ? messageFromRow(row) : undefined;
    },
    deliveries(f) {
      const conditions: string[] = []; const args: Cell[] = [];
      if (f.recipient !== undefined) { conditions.push("d.recipient = ?"); args.push(f.recipient); }
      if (f.run_scope !== undefined) { conditions.push("m.run_scope = ?"); args.push(f.run_scope); }
      if (f.kind !== undefined) { conditions.push("m.kind = ?"); args.push(f.kind); }
      if (f.states !== undefined) {
        if (f.states.length === 0) return [];
        conditions.push(`d.state IN (${f.states.map(() => "?").join(",")})`); args.push(...f.states);
      }
      const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
      return db.prepare(`SELECT d.message_id, d.recipient, d.state, d.delivered_at, d.answered_by, d.reminded_at, m.id AS msg_id, m.kind, m.run_scope, m.sender, m.recipient AS msg_recipient, m.reply_to, m.body, m.body_path, m.deadline_at, m.created_at FROM deliveries d JOIN messages m ON m.id = d.message_id ${where} ORDER BY m.created_at, m.id`).all(...args).map((raw) => {
        const row = raw as Row;
        const message: Row = { id: row.msg_id, kind: row.kind, run_scope: row.run_scope, sender: row.sender,
          recipient: row.msg_recipient, reply_to: row.reply_to, body: row.body, body_path: row.body_path,
          deadline_at: row.deadline_at, created_at: row.created_at };
        const delivery: Row = { message_id: row.message_id, recipient: row.recipient, state: row.state,
          delivered_at: row.delivered_at, answered_by: row.answered_by, reminded_at: row.reminded_at ?? undefined };
        return { ...deliveryFromRow(delivery), message: messageFromRow(message) };
      });
    },
    casDelivery(messageId, recipient, fromStates, set) {
      if (fromStates.length === 0) return false;
      const defined = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined));
      const cells = toCells(defined, new Set(), false);
      if (cells.size === 0) throw new Error("cas: empty set");
      for (const c of cells.keys()) if (!DELIVERY_COLS.includes(c)) throw new Error(`unknown column deliveries.${c}`);
      const result = db.prepare(`UPDATE deliveries SET ${[...cells.keys()].map((c => `${c} = ?`)).join(",")} WHERE message_id = ? AND recipient = ? AND state IN (${fromStates.map(() => "?").join(",")})`)
        .run(...[...cells.values(), messageId, recipient, ...fromStates]);
      return Number(result.changes) > 0;
    },
    insertToken(t) {
      db.prepare("INSERT INTO tokens (hash, run_id, scopes, issued_at, revoked_at, checkout, kind, scope, session_id, holder) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(t.hash, t.run_id, JSON.stringify(t.scopes), t.issued_at, t.revoked_at ?? null, t.checkout ?? null,
          t.kind ?? "worker", t.scope ?? null, t.session_id ?? null, t.holder === undefined ? null : JSON.stringify(t.holder));
    },
    findToken(hash) {
      const row = db.prepare("SELECT hash, run_id, scopes, issued_at, revoked_at, checkout, kind, scope, session_id, holder FROM tokens WHERE hash = ?").get(hash) as
        { hash: string; run_id: string; scopes: string; issued_at: number; revoked_at: number | null; checkout: string | null; kind: string | null; scope: string | null; session_id: string | null; holder: string | null } | undefined;
      return row ? { hash: row.hash, run_id: row.run_id, scopes: JSON.parse(row.scopes) as string[], issued_at: row.issued_at,
        ...(row.revoked_at === null ? {} : { revoked_at: row.revoked_at }),
        ...(row.checkout === null ? {} : { checkout: row.checkout }), ...(row.kind === null ? {} : { kind: row.kind }),
        ...(row.scope === null ? {} : { scope: row.scope }), ...(row.session_id === null ? {} : { session_id: row.session_id }),
        ...(row.holder === null ? {} : { holder: JSON.parse(row.holder) as TokenRow["holder"] }) } : undefined;
    },
    updateTokenIdentity(hash, patch) {
      const cols: string[] = [];
      const values: (string | null)[] = [];
      if (patch.session_id !== undefined) { cols.push("session_id = ?"); values.push(patch.session_id); }
      if (patch.holder !== undefined) { cols.push("holder = ?"); values.push(JSON.stringify(patch.holder)); }
      if (cols.length) db.prepare(`UPDATE tokens SET ${cols.join(", ")} WHERE hash = ?`).run(...values, hash);
    },
    revokeTokens(runId, at) { db.prepare("UPDATE tokens SET revoked_at = ? WHERE run_id = ? AND revoked_at IS NULL").run(at, runId); },
    dataVersion() { return (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version; },
    unknownMigrations,
    close: () => db.close(),
  };
  store.panes = createPaneRegistry(store);
  return store;

  // In `set`, an undefined field means "leave unchanged", unlike `where`.
  function skipUndefined(set: object, json: Set<string> = ATTEMPT_JSON): Map<string, Cell> {
    const defined = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined));
    return toCells(defined, json, json === ATTEMPT_JSON);
  }
}
