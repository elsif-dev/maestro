import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, openStore, SCHEMA_VERSION_SENTINEL } from "../../src/store/sqlite.ts";
import { LEGACY_ORDER, migrations } from "../../src/store/migrations.ts";
import type { Migration } from "../../src/store/migrations.ts";
import type { Run, Store } from "../../src/store/store.ts";
import type { FeatureAudit } from "../../src/feature/gate-audit-events.ts";
import { tempDir } from "../helpers/tmp.ts";
import { openLease } from "../../src/lease/db.ts";
import { BATCH_ENABLED } from "../../src/queue/window.ts";

test("S23: the F7 migration appends after the bisect id and opens old stores", () => {
  const ids = migrations.map(migration => migration.id);
  const bisect = ids.indexOf("2026-11-19-merge-queue-bisect");
  assert.equal(ids.filter(id => id === "2026-11-19-merge-queue-member-removal").length, 1);
  assert.equal(ids[bisect + 1], "2026-11-19-merge-queue-member-removal");
  assert.equal(BATCH_ENABLED, true);

  const db = new DatabaseSync(tmpDb());
  try {
    const bisectIndex = migrations.findIndex(m => m.id === "2026-11-19-merge-queue-bisect");
    assert.notEqual(bisectIndex, -1);
    migrate(db, migrations.slice(0, bisectIndex + 1));
    db.prepare(`INSERT INTO merge_queue (id, pr, branch, worktree, report_to, enqueued_at, state, updated_at)
      VALUES (1, 901, 'a', '/w/a', 'o', 1, 'integrating', 1)`).run();
    db.prepare(`INSERT INTO merge_queue_batches (id, state, base_tree, claimed_at, updated_at)
      VALUES (1, 'open', 'base', 1, 1)`).run();
    db.prepare("INSERT INTO merge_queue_batch_members (batch_id, entry_id, position) VALUES (1, 1, 0)").run();
    migrate(db, migrations);
    assert.ok(hasColumn(db, "merge_queue_batches", "needs_retest"));
    assert.ok(hasColumn(db, "merge_queue_batches", "removal_entry_id"));
    assert.ok(hasColumn(db, "merge_queue_batch_members", "merged_diff_id"));
    const batch = db.prepare("SELECT * FROM merge_queue_batches WHERE id = 1").get() as Record<string, unknown>;
    assert.equal(batch.needs_retest, 0, "needs_retest defaults to 0 for a batch that predates the column");
    assert.equal(batch.removal_entry_id, null, "removal_entry_id stays null for a pre-existing open batch");
    const member = db.prepare("SELECT * FROM merge_queue_batch_members WHERE batch_id = 1 AND entry_id = 1").get() as Record<string, unknown>;
    assert.equal(member.merged_diff_id, null, "merged_diff_id stays null for a pre-existing member");
  } finally { db.close(); }

  const leasePath = join(tempDir("f7-lease-schema-"), "leases.db");
  openLease(leasePath, {
    env: {}, homedir: () => "/tmp", now: () => 1, procStart: () => null, bootId: () => null,
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 8 },
  });
  const leaseDb = new DatabaseSync(leasePath, { readOnly: true });
  try {
    assert.equal((leaseDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1, "F7 must not bump the lease database major version");
    const tables = leaseDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    assert.deepEqual(tables.map(r => r.name), ["explicit_receipt", "lease", "lease_meta", "lease_sample"], "F7 must not add or remove lease tables");
  } finally { leaseDb.close(); }
});

test("S3: project batch migrations do not change the lease database major version or tables", () => {
  const leasePath = join(tempDir("f4-lease-schema-"), "leases.db");
  openLease(leasePath, {
    env: {}, homedir: () => "/tmp", now: () => 1, procStart: () => null, bootId: () => null,
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 8 },
  });
  const db = new DatabaseSync(leasePath, { readOnly: true });
  try {
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    assert.deepEqual(tables.map(r => r.name), ["explicit_receipt", "lease", "lease_meta", "lease_sample"]);
    const columns = (db.prepare("PRAGMA table_info(lease)").all() as { name: string }[]).map(r => r.name);
    assert.equal(columns.includes("priority"), true);
    assert.equal(columns.some(name => name.startsWith("batch_") || name === "qa_run_id" || name === "review_run_id"), false);
  } finally { db.close(); }
});

test("F5 pushed SHA is included in the incident migration", () => {
  const id = "2026-11-18-merge-queue-batch-incidents-and-heads";
  assert.equal(migrations.filter(m => m.id === id).length, 1);
  assert.equal(migrations.some(m => m.id === "2026-11-18-merge-queue-batch-pushed-sha"), false);
  assert.match(migrations.find(m => m.id === id)?.sql ?? "", /ADD COLUMN pushed_sha TEXT/);
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db);
    assert.equal(hasColumn(db, "merge_queue_batch_members", "pushed_sha"), true);
  } finally { db.close(); }
});

test("review fix: checks_pending_ms migration appends after member removal and the accumulated time survives a reopened store", () => {
  const ids = migrations.map(m => m.id);
  const removal = ids.indexOf("2026-11-19-merge-queue-member-removal");
  const pending = ids.indexOf("2026-11-30-merge-queue-checks-pending-ms");
  assert.notEqual(removal, -1);
  assert.notEqual(pending, -1);
  assert.ok(pending > removal, "the checks-pending-ms migration must append after member removal");
  assert.equal(ids.filter(id => id === "2026-11-30-merge-queue-checks-pending-ms").length, 1);

  const path = tmpDb();
  let store: Store = openStore(path);
  try {
    const entry = store.mergeQueue.insert({ pr: 9001, branch: "b", worktree: "/w", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
    const batch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [entry.id], at: 1 });
    assert.equal(store.mergeQueue.batches.readOpen({ id: batch.id })?.members[0]?.checks_pending_ms, 0, "a fresh member starts at 0");
    assert.equal(store.mergeQueue.batches.addChecksPendingMs(batch.id, entry.id, 42, 2), true);
    assert.equal(store.mergeQueue.batches.readOpen({ id: batch.id })?.members[0]?.checks_pending_ms, 42);
    // A second window adds on top of the first.
    assert.equal(store.mergeQueue.batches.addChecksPendingMs(batch.id, entry.id, 8, 3), true);
    assert.equal(store.mergeQueue.batches.readOpen({ id: batch.id })?.members[0]?.checks_pending_ms, 50);
  } finally { store.close(); }

  store = openStore(path);
  try {
    const batches = store.mergeQueue.batches.listOpen();
    assert.equal(batches.length, 1);
    assert.equal(batches[0]!.members[0]?.checks_pending_ms, 50, "the accumulated time must survive a reopened store");
    assert.equal(store.mergeQueue.batches.resetChecksPendingMs(batches[0]!.id, batches[0]!.members[0]!.entry_id, 4), true);
    assert.equal(store.mergeQueue.batches.readOpen({ id: batches[0]!.id })?.members[0]?.checks_pending_ms, 0);
  } finally { store.close(); }
});

test("review fix: commitRestack resets checks_pending_ms together with head_sha", () => {
  const path = tmpDb();
  const store: Store = openStore(path);
  try {
    const a = store.mergeQueue.insert({ pr: 9201, branch: "a", worktree: "/w/a", report_to: "o", enqueued_at: 1, state: "integrating", updated_at: 1 });
    const b = store.mergeQueue.insert({ pr: 9202, branch: "b", worktree: "/w/b", report_to: "o", enqueued_at: 2, state: "integrating", updated_at: 1 });
    const batch = store.mergeQueue.batches.open({ base_tree: "base", entry_ids: [a.id, b.id], at: 1 });
    assert.equal(store.mergeQueue.batches.addChecksPendingMs(batch.id, a.id, 1234, 2), true);
    assert.equal(store.mergeQueue.batches.recordHead(batch.id, a.id, "head-a", 2), true);
    assert.equal(store.mergeQueue.batches.commitRestack(batch.id, "base", "base-2", [
      { entry_id: a.id, expected_tree: "tree-a2", merged_diff_id: "diff-a" },
      { entry_id: b.id, expected_tree: "tree-b2", merged_diff_id: "diff-b" },
    ], [], 3, false), true);
    const after = store.mergeQueue.batches.readOpen({ id: batch.id });
    assert.equal(after?.members.find(m => m.entry_id === a.id)?.checks_pending_ms, 0,
      "a restack must clear the accumulated poll time together with the head it invalidates");
    assert.equal(after?.members.find(m => m.entry_id === a.id)?.head_sha, undefined);
  } finally { store.close(); }
});

test("F6: bisect migration is append-only and leaves leases.db unchanged", () => {
  const ids = migrations.map(m => m.id);
  const priorIdx = ids.lastIndexOf("2026-11-18-tokens-checkout-kind-scope-session");
  assert.notEqual(priorIdx, -1, "2026-11-18-tokens-checkout-kind-scope-session must still exist unchanged");
  assert.equal(ids[priorIdx + 1], "2026-11-19-merge-queue-bisect", "F6 migration is not appended immediately after it yet");
  assert.equal(ids.filter(id => id === "2026-11-19-merge-queue-bisect").length, 1);
  assert.deepEqual(ids.slice(0, priorIdx + 1), migrations.slice(0, priorIdx + 1).map(m => m.id), "no earlier id was reordered");

  const db = new DatabaseSync(":memory:");
  try {
    migrate(db);
    assert.equal(hasColumn(db, "merge_queue_batches", "original_base_tree"), true);
    assert.equal(hasColumn(db, "merge_queue_batches", "aborted_at"), true);
    assert.equal(hasTable(db, "merge_queue_batch_qa"), true);
    const cols = (db.prepare("PRAGMA table_info(merge_queue_batch_qa)").all() as { name: string }[]).map(c => c.name);
    for (const required of ["batch_id", "member_key", "base_tree", "phase", "attempt", "state", "class"]) {
      assert.ok(cols.includes(required), `merge_queue_batch_qa is missing column ${required}`);
    }
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map(r => r.name);
    assert.ok(indexes.includes("merge_queue_batch_qa_lookup"), "merge_queue_batch_qa_lookup index is missing");
  } finally { db.close(); }

  const leasePath = join(tempDir("f6-lease-schema-"), "leases.db");
  openLease(leasePath, {
    env: {}, homedir: () => "/tmp", now: () => 1, procStart: () => null, bootId: () => null,
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 8 },
  });
  const leaseDb = new DatabaseSync(leasePath, { readOnly: true });
  try {
    assert.equal((leaseDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
    const tables = leaseDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    assert.deepEqual(tables.map(r => r.name), ["explicit_receipt", "lease", "lease_meta", "lease_sample"]);
  } finally { leaseDb.close(); }
});

test("F6: run_qa_results is appended in the bisect migration", () => {
  assert.equal(migrations.filter(m => m.id === "2026-11-19-merge-queue-bisect").length <= 1, true, "a second migration id is forbidden");
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db);
    assert.equal(hasTable(db, "run_qa_results"), true);
    const cols = (db.prepare("PRAGMA table_info(run_qa_results)").all() as { name: string; notnull: number; pk: number }[]);
    const byName = new Map(cols.map(c => [c.name, c]));
    assert.equal(byName.get("run_id")?.pk, 1, "run_id must be the primary key");
    assert.equal(byName.get("qa_result")?.notnull, 1, "qa_result must be NOT NULL");
    assert.equal(byName.get("recorded_at")?.notnull, 1, "recorded_at must be NOT NULL");
    assert.equal(hasColumn(db, "runs", "qa_result"), false, "qa_result must not land on runs");
  } finally { db.close(); }

  const storePath = join(tempDir("f6-run-qa-results-"), "maestro.db");
  const store = openStore(storePath);
  try {
    const api = store as unknown as { recordRunQaResult?: unknown; readRunQaResult?: unknown };
    assert.equal(typeof api.recordRunQaResult, "function", "Store.recordRunQaResult is not implemented");
    assert.equal(typeof api.readRunQaResult, "function", "Store.readRunQaResult is not implemented");
  } finally { store.close(); }
});

function tmpDb(): string {
  return join(tempDir("maestro-migrations-"), "maestro.db");
}

const base: Migration[] = [
  { id: "base-1", sql: "CREATE TABLE t (id TEXT PRIMARY KEY);" },
];
const branchA: Migration[] = [...base, { id: "a-x", sql: "ALTER TABLE t ADD COLUMN x TEXT;" }];
const branchB: Migration[] = [...base, { id: "b-y", sql: "CREATE TABLE y (id TEXT PRIMARY KEY);" }];
const mainBeforeA: Migration[] = [...base, { id: "b-y", sql: "CREATE TABLE y (id TEXT PRIMARY KEY);" }, { id: "a-x", sql: "ALTER TABLE t ADD COLUMN x TEXT;" }];
const mainBeforeB: Migration[] = [...base, { id: "a-x", sql: "ALTER TABLE t ADD COLUMN x TEXT;" }, { id: "b-y", sql: "CREATE TABLE y (id TEXT PRIMARY KEY);" }];

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
}
function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}
function appliedIds(db: DatabaseSync): string[] {
  return (db.prepare("SELECT id FROM schema_migrations ORDER BY id").all() as { id: string }[]).map((r) => r.id);
}

test("branch A merges first, then main (base+b-y+a-x) merges the same db", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, branchA);
  const unknown = migrate(db, mainBeforeA);
  assert.deepEqual(unknown, []);
  assert.ok(hasColumn(db, "t", "x"));
  assert.ok(hasTable(db, "y"));
  assert.deepEqual(appliedIds(db), ["a-x", "b-y", "base-1"]);
  db.close();
});

test("S14 gate event schema is appended and stage accepts future free-text values", () => {
  const gateIndex = migrations.findIndex(m => m.id === "2026-11-16-feature-gate-events");
  assert.notEqual(gateIndex, -1);
  const gateSql = migrations[gateIndex]?.sql ?? "";
  assert.match(gateSql, /gate_events/i);
  assert.doesNotMatch(gateSql, /stage\s+TEXT[^,]*CHECK/i);
  assert.equal(migrations.filter(m => m.id === "2026-11-16-feature-gate-events").length, 1);
  const before = migrations.slice(0, gateIndex).map(m => m.id);
  assert.equal(before.at(-1), "2026-11-13-merge-queue-batches");
  assert.deepEqual(before.slice(0, LEGACY_ORDER.length), LEGACY_ORDER);
  const db = new DatabaseSync(":memory:");
  migrate(db);
  assert.equal(hasTable(db, "gate_events"), true);
  db.close();
});

test("S7 tokens checkout, kind and scope migration upgrades an existing DB and preserves tokens", () => {
  const tokenMigration = migrations.find(m => /ALTER TABLE tokens ADD COLUMN checkout/i.test(m.sql));
  assert.ok(tokenMigration, "a new token identity migration must exist");
  const tokensIndex = migrations.findIndex(m => /CREATE TABLE tokens/i.test(m.sql));
  const tokenMigrationIndex = migrations.indexOf(tokenMigration);
  assert.ok(tokenMigrationIndex > tokensIndex, "token identity migration follows token table creation");
  assert.match(tokenMigration.sql, /checkout\s+TEXT/i);
  assert.match(tokenMigration.sql, /kind\s+TEXT\s+NOT NULL\s+DEFAULT\s+'worker'/i);
  assert.match(tokenMigration.sql, /scope\s+TEXT/i);

  const path = tmpDb();
  const db = new DatabaseSync(path);
  migrate(db, migrations.slice(0, tokenMigrationIndex));
  db.prepare("INSERT INTO tokens (hash, run_id, scopes, issued_at, revoked_at) VALUES (?, ?, ?, ?, NULL)")
    .run("preserved-hash", "run-1", JSON.stringify(["ask"]), 17);
  migrate(db, migrations);
  const row = db.prepare("SELECT hash, run_id, scopes, issued_at, checkout, kind, scope FROM tokens WHERE hash = ?")
    .get("preserved-hash") as { hash: string; run_id: string; scopes: string; issued_at: number; checkout: string | null; kind: string; scope: string | null };
  assert.deepEqual({ ...row }, { hash: "preserved-hash", run_id: "run-1", scopes: '["ask"]', issued_at: 17, checkout: null, kind: "worker", scope: null });
  db.close();
});

const PRIOR_MIGRATION_IDS = [
  "2026-10-16-initial",
  "2026-10-16-attempts-nullable-launched-at",
  "2026-10-16-panes",
  "2026-10-16-panes-unique-claim",
  "2026-10-16-inbox",
  "2026-10-16-runs-worktree",
  "2026-10-16-port-assignments",
  "2026-10-16-task-trees",
  "2026-10-20-runs-tier-reason",
  "2026-10-21-attempts-tree",
  "2026-10-21-merge-queue",
  "2026-10-21-deliveries-reminded",
  "2026-10-21-ux-annotations",
  "2026-10-26-budget",
  "2026-10-23-headless-merge-queue",
  "2026-10-26-inbox-controller-scope",
  "2026-10-28-ux-annotations-done",
  "2026-11-02-merge-queue-stall",
  "2026-11-02-session-markers",
  "2026-11-07-run-lease-wait",
  "2026-11-10-run-lease-priority",
  "2026-11-10-command-samples",
  "2026-11-11-cohorts",
  "2026-11-11-load-failure",
  "2026-11-12-explicit-lease-pause",
  "2026-11-12-bypass-events",
  "2026-11-13-merge-queue-batches",
  "2026-11-16-feature-gate-events",
];

test("S7 session audit capture migration is appended after gate events without changing prior ids", () => {
  const migrationIds = migrations.map(m => m.id);
  const captureIndex = migrationIds.indexOf("2026-11-18-session-audit-captures");
  const gateEventsIndex = migrationIds.indexOf("2026-11-16-feature-gate-events");
  assert.deepEqual(migrationIds.slice(0, PRIOR_MIGRATION_IDS.length), PRIOR_MIGRATION_IDS);
  assert.ok(captureIndex > gateEventsIndex);
  assert.equal(new Set(migrationIds).size, migrationIds.length);
  assert.equal(migrations.filter(m => m.id === "2026-11-18-session-audit-captures").length, 1);
  assert.equal(LEGACY_ORDER.includes("2026-11-18-session-audit-captures"), false);
  const sql = migrations.find(m => m.id === "2026-11-18-session-audit-captures")?.sql ?? "";
  assert.match(sql, /session_audit_captures/i);
  assert.match(sql, /session_id\s*,\s*prepare_seq\s*,\s*path/i);
});

type CaptureRow = {
  sessionId: number;
  prepareSeq: number;
  path: string;
  feature_key?: string;
  audit?: FeatureAudit;
  state: "audit" | "none" | "resolution-failed";
  reason?: string;
};

function readCaptures(store: Store, sessionId: number, prepareSeq: number): CaptureRow[] | undefined {
  const read = (store.session as { captures?: (sessionId: number, prepareSeq: number) => CaptureRow[] }).captures;
  if (typeof read !== "function") return undefined;
  return read.call(store.session, sessionId, prepareSeq);
}

function writeCapture(store: Store, row: CaptureRow): boolean {
  const write = (store.session as { capture?: (row: CaptureRow) => void }).capture;
  if (typeof write !== "function") return false;
  write.call(store.session, row);
  return true;
}

test("S7 capture rows round-trip in path order and invalid audit JSON is rejected", () => {
  const path = tmpDb();
  const store = openStore(path);
  let reopened: Store | undefined;
  const problems: string[] = [];
  try {
    const sessionId = store.session.start({ mainSha: "abc", startedAt: 1 });
    store.session.setOutcome(sessionId, "/w/old", { outcome: "idle" }, 2);
    const original: FeatureAudit = {
      feature_key: "demo/F1-one",
      gates: [{ stage: "hld", path: "architecture.md", verdict: "approved", rounds: [{ round_number: 1, verdict: "approved", findings: [{ text: "ORIGINAL-SNAPSHOT", blocking: false }] }] }],
    };
    const replacement: FeatureAudit = {
      ...original,
      gates: [{ stage: "hld", path: "architecture.md", verdict: "approved", rounds: [{ round_number: 1, verdict: "approved", findings: [{ text: "REPLACEMENT", blocking: false }] }] }],
    };
    const wrote = [
      writeCapture(store, { sessionId, prepareSeq: 3, path: "/w/b", feature_key: original.feature_key, audit: original, state: "audit" }),
      writeCapture(store, { sessionId, prepareSeq: 3, path: "/w/none", state: "none" }),
      writeCapture(store, { sessionId, prepareSeq: 3, path: "/w/failed", state: "resolution-failed", reason: "both failed" }),
      writeCapture(store, { sessionId, prepareSeq: 3, path: "/w/a", feature_key: original.feature_key, audit: original, state: "audit" }),
      writeCapture(store, { sessionId, prepareSeq: 4, path: "/w/seq4", feature_key: original.feature_key, audit: original, state: "audit" }),
    ].every(Boolean);
    if (!wrote) problems.push("session.capture did not persist the capture rows");
    else {
      writeCapture(store, { sessionId, prepareSeq: 3, path: "/w/b", feature_key: replacement.feature_key, audit: replacement, state: "audit" });
      let mismatch: unknown;
      try {
        writeCapture(store, { sessionId, prepareSeq: 3, path: "/w/mismatch", feature_key: "demo/F1-one", audit: { ...original, feature_key: "demo/F2-other" }, state: "audit" });
      } catch (error) { mismatch = error; }
      if (!mismatch) problems.push("a mismatched feature_key was stored");
      const rows = readCaptures(store, sessionId, 3);
      const paths = rows?.map(row => row.path);
      if (!paths || paths.join() !== ["/w/a", "/w/b", "/w/failed", "/w/none"].join()) problems.push(`path order was ${paths?.join(", ") ?? "unavailable"}`);
      const kept = rows?.find(row => row.path === "/w/b");
      if (!kept?.audit || JSON.stringify(kept.audit).includes("REPLACEMENT") || !JSON.stringify(kept?.audit).includes("ORIGINAL-SNAPSHOT")) {
        problems.push("a second write replaced the completed capture");
      }
      for (const state of ["none", "resolution-failed"] as const) {
        const row = rows?.find(item => item.state === state);
        if (!row || row.feature_key !== undefined || row.audit !== undefined) problems.push(`${state} row includes a feature key or audit`);
      }
      const isolated = readCaptures(store, sessionId, 4)?.map(row => row.path);
      if (!isolated || isolated.join() !== "/w/seq4") problems.push(`prepare sequence 4 read ${isolated?.join(", ") ?? "nothing"}`);
      if (readCaptures(store, sessionId, 3)?.some(row => row.path === "/w/seq4")) problems.push("prepare sequence 3 included a later sequence's row");

      const escalated: FeatureAudit = {
        feature_key: "demo/F1-one",
        gates: [{
          stage: "plan", path: "plan.md", verdict: "escalated",
          rounds: [{ round_number: 1, verdict: "blocked", findings: [{ text: "missing requirement", blocking: true, reason: "missing requirement" }], same_runtime: false }],
          escalation: {
            author_position: "Capture when summary is written",
            critic_position: "Capture must finish before cleanup starts",
            open_blocking_findings: ["Retry behavior is unspecified"],
            strongest_objection: "The plan cannot prove capture precedes removal",
          },
          human_verdict: "approved", human_reason: "signed off", human_path: true,
        }],
      };
      writeCapture(store, { sessionId, prepareSeq: 5, path: "/w/escalated", feature_key: escalated.feature_key, audit: escalated, state: "audit" });
      const escalatedRow = readCaptures(store, sessionId, 5)?.find(row => row.path === "/w/escalated");
      if (!escalatedRow?.audit || JSON.stringify(escalatedRow.audit) !== JSON.stringify(escalated)) {
        problems.push(`escalated audit round-trip changed shape: ${JSON.stringify(escalatedRow?.audit)}`);
      }
    }
    store.close();
    const probe = new DatabaseSync(path);
    const table = probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_audit_captures'").get();
    if (!table) problems.push("session_audit_captures is absent, so invalid audit JSON cannot be rejected");
    else {
      probe.prepare("INSERT INTO session_audit_captures (session_id, prepare_seq, path, feature_key, audit_json, state) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sessionId, 3, "/w/bad", "demo/F1-one", "{", "audit");
    }
    probe.close();
    reopened = openStore(path);
    assert.equal(reopened.session.outcomes(sessionId)["/w/old"]?.outcome, "idle");
    if (table) {
      let rejected = false;
      try { readCaptures(reopened, sessionId, 3); }
      catch { rejected = true; }
      if (!rejected) problems.push("invalid stored audit JSON was not rejected");
    }
    assert.deepEqual(problems, []);
  } finally {
    try { store.close(); } catch { /* closed before reopen */ }
    reopened?.close();
  }
});

test("S7 valid-JSON but wrong-shape or mismatched-feature_key audit payloads are rejected on read", () => {
  const path = tmpDb();
  const store = openStore(path);
  let reopened: Store | undefined;
  try {
    const sessionId = store.session.start({ mainSha: "abc", startedAt: 1 });
    const audit: FeatureAudit = {
      feature_key: "demo/F1-one",
      gates: [{ stage: "hld", path: "architecture.md", verdict: "approved", rounds: [{ round_number: 1, verdict: "approved", findings: [] }] }],
    };
    const wrote = writeCapture(store, { sessionId, prepareSeq: 9, path: "/w/good", feature_key: audit.feature_key, audit, state: "audit" });
    assert.equal(wrote, true, "session.capture did not persist the control row");
    store.close();

    const raw = new DatabaseSync(path);
    const insert = raw.prepare(`INSERT INTO session_audit_captures (session_id, prepare_seq, path, feature_key, audit_json, state)
      VALUES (?, ?, ?, ?, ?, ?)`);
    insert.run(sessionId, 10, "/w/empty-object", "demo/F1-one", "{}", "audit");
    insert.run(sessionId, 11, "/w/wrong-type", "demo/F1-one", "[]", "audit");
    insert.run(sessionId, 12, "/w/mismatched-key", "demo/F1-one", JSON.stringify({ ...audit, feature_key: "demo/F2-other" }), "audit");
    raw.close();

    reopened = openStore(path);
    assert.deepEqual(readCaptures(reopened, sessionId, 9)?.map((row) => row.path), ["/w/good"]);
    assert.throws(() => readCaptures(reopened, sessionId, 10), /FeatureAudit/, "an empty-object audit payload must be rejected");
    assert.throws(() => readCaptures(reopened, sessionId, 11), /FeatureAudit/, "a non-object audit payload must be rejected");
    assert.throws(() => readCaptures(reopened, sessionId, 12), /feature_key/, "a mismatched feature_key must be rejected");
  } finally {
    try { store.close(); } catch { /* closed before reopen */ }
    reopened?.close();
  }
});

test("branch A merges first, then main (base+a-x+b-y) merges the same db", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, branchA);
  const unknown = migrate(db, mainBeforeB);
  assert.deepEqual(unknown, []);
  assert.ok(hasColumn(db, "t", "x"));
  assert.ok(hasTable(db, "y"));
  assert.deepEqual(appliedIds(db), ["a-x", "b-y", "base-1"]);
  db.close();
});

test("branch B merges first, then main (base+a-x+b-y) merges the same db", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, branchB);
  const unknown = migrate(db, mainBeforeB);
  assert.deepEqual(unknown, []);
  assert.ok(hasColumn(db, "t", "x"));
  assert.ok(hasTable(db, "y"));
  assert.deepEqual(appliedIds(db), ["a-x", "b-y", "base-1"]);
  db.close();
});

test("branch B merges first, then main (base+b-y+a-x) merges the same db", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, branchB);
  const unknown = migrate(db, mainBeforeA);
  assert.deepEqual(unknown, []);
  assert.ok(hasColumn(db, "t", "x"));
  assert.ok(hasTable(db, "y"));
  assert.deepEqual(appliedIds(db), ["a-x", "b-y", "base-1"]);
  db.close();
});

test("unknown applied migration id is tolerated, not an error", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, branchA);
  const unknown = migrate(db, base);
  assert.deepEqual(unknown, ["a-x"]);
  db.close();
});

test("a conflicting known migration fails with a clear error naming both ids, and rolls back", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  const branchC: Migration[] = [...base, { id: "c-x", sql: "ALTER TABLE t ADD COLUMN x TEXT;" }];
  migrate(db, branchC);

  const extraThenConflict: Migration[] = [
    ...base,
    { id: "a-extra", sql: "CREATE TABLE extra (id TEXT PRIMARY KEY);" },
    { id: "a-x", sql: "ALTER TABLE t ADD COLUMN x TEXT;" },
  ];
  assert.throws(
    () => migrate(db, extraThenConflict),
    (err: Error) => err.message.includes("a-x") && err.message.includes("c-x"),
  );
  assert.deepEqual(appliedIds(db), ["base-1", "c-x"]);
  assert.ok(!hasTable(db, "extra"));
  db.close();
});

test("legacy bootstrap: fully migrated old-scheme db", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  for (const m of migrations.slice(0, LEGACY_ORDER.length)) db.exec(m.sql);
  db.exec(`PRAGMA user_version = ${LEGACY_ORDER.length}`);
  db.close();

  const store = openStore(p);
  assert.deepEqual(store.unknownMigrations, []);
  store.close();

  const raw = new DatabaseSync(p);
  assert.deepEqual(appliedIds(raw), migrations.map((m) => m.id).sort());
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION_SENTINEL);
  raw.close();
});

test("legacy bootstrap: partially migrated old-scheme db applies the rest", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  for (const m of migrations.slice(0, 6)) db.exec(m.sql);
  db.exec("PRAGMA user_version = 6");
  db.close();

  const store = openStore(p);
  assert.deepEqual(store.unknownMigrations, []);
  store.close();

  const raw = new DatabaseSync(p);
  assert.deepEqual(appliedIds(raw), [...migrations.map((m) => m.id)].sort());
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION_SENTINEL);
  raw.close();
});

test("legacy bootstrap: user_version beyond known legacy ids records a legacy-index placeholder", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  for (const m of migrations.slice(0, LEGACY_ORDER.length)) db.exec(m.sql);
  // Simulates an old-scheme branch build that applied one more migration of its
  // own (index 9) than this build knows about.
  db.exec("ALTER TABLE runs ADD COLUMN ghost_col TEXT;");
  db.exec(`PRAGMA user_version = ${LEGACY_ORDER.length + 1}`);
  db.close();

  const store = openStore(p);
  assert.deepEqual(store.unknownMigrations, ["legacy-index-9"]);
  store.close();

  const raw = new DatabaseSync(p);
  assert.deepEqual(appliedIds(raw), [...migrations.map((m) => m.id), "legacy-index-9"].sort());
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION_SENTINEL);
  raw.close();
});

test("a later migration colliding with an unrecorded legacy index fails naming both ids and leaves schema_migrations unchanged", () => {
  const leaseWaitIndex = migrations.findIndex((m) => m.id === "2026-11-07-run-lease-wait");
  assert.notEqual(leaseWaitIndex, -1);
  const beforeLeaseWait = migrations.slice(0, leaseWaitIndex);
  const p = tmpDb();
  const db = new DatabaseSync(p);
  for (const m of beforeLeaseWait.slice(0, LEGACY_ORDER.length)) db.exec(m.sql);
  db.exec("ALTER TABLE runs ADD COLUMN ghost_col TEXT;");
  db.exec(`PRAGMA user_version = ${LEGACY_ORDER.length + 1}`);
  db.close();

  const raw = new DatabaseSync(p);
  assert.deepEqual(migrate(raw, beforeLeaseWait), ["legacy-index-9"]);
  const before = appliedIds(raw);

  const withDuplicate: Migration[] = [...beforeLeaseWait, { id: "new-dup", sql: "ALTER TABLE runs ADD COLUMN ghost_col TEXT;" }];
  assert.throws(
    () => migrate(raw, withDuplicate),
    (err: Error) => err.message.includes("new-dup") && err.message.includes("legacy-index-9"),
  );
  assert.deepEqual(appliedIds(raw), before);
  raw.close();
});

test("legacy bootstrap: user_version = 0 on a fresh db bootstraps no legacy ids", () => {
  const p = tmpDb();
  const raw = new DatabaseSync(p);
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 0);
  raw.close();

  const store = openStore(p);
  assert.deepEqual(store.unknownMigrations, []);
  store.close();

  const check = new DatabaseSync(p);
  assert.deepEqual(appliedIds(check), [...migrations.map((m) => m.id)].sort());
  assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION_SENTINEL);
  check.close();
});

test("fresh db: all migrations applied, sentinel set, reopen is a no-op", () => {
  const p = tmpDb();
  const store = openStore(p);
  assert.deepEqual(store.unknownMigrations, []);
  store.close();

  const raw = new DatabaseSync(p);
  assert.deepEqual(appliedIds(raw), [...migrations.map((m) => m.id)].sort());
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION_SENTINEL);
  raw.close();

  const reopened = openStore(p);
  assert.deepEqual(reopened.unknownMigrations, []);
  reopened.close();
});

test("F4 S10 existing runs default to routine lease priority", () => {
  const leaseWaitIndex = migrations.findIndex((m) => m.id === "2026-11-07-run-lease-wait");
  assert.notEqual(leaseWaitIndex, -1);

  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, migrations.slice(0, leaseWaitIndex + 1));
  db.prepare(`INSERT INTO runs (id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s,
    deadline_at, created_at, status) VALUES ('legacy-priority','impl','luna','','{}','b','/repo','/repo',60,987654,10,'running')`).run();
  migrate(db, migrations.slice(leaseWaitIndex + 1));
  assert.equal((db.prepare("SELECT lease_priority FROM runs WHERE id='legacy-priority'").get() as { lease_priority: number }).lease_priority, 0);
  db.close();

  const store = openStore(tmpDb());
  const run = (id: string, over: Partial<Run> = {}): Run => ({
    id, role: "impl", requested_tier: "luna", label: "lbl", tags: {}, brief_path: "b",
    checkout: "/repo", cwd: "/repo", timeout_s: 60, created_at: 10, status: "pending", ...over,
  });
  try {
    store.insertRun(run("priority-run", { lease_priority: 1 }));
    store.insertRun(run("routine-run"));
    assert.equal(store.getRun("priority-run")?.lease_priority, 1);
    assert.equal(store.getRun("routine-run")?.lease_priority, 0);
  } finally { store.close(); }
});

test("F1 lease-wait migration rebuild preserves runs and initializes lease columns", () => {
  const leaseWaitIndex = migrations.findIndex((m) => m.id === "2026-11-07-run-lease-wait");
  assert.notEqual(leaseWaitIndex, -1);
  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, migrations.slice(0, leaseWaitIndex));
  db.prepare(`INSERT INTO runs (id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s,
    deadline_at, created_at, status) VALUES ('lease-old','impl','luna','','{}','b','/repo','/repo',60,987654,10,'running')`).run();
  const migration = migrations[leaseWaitIndex]!;
  // The migration under test is appended after the prior schema.
  assert.equal(migration.id, "2026-11-07-run-lease-wait");
  migrate(db, migrations.slice(0, leaseWaitIndex + 1));
  const row = db.prepare("SELECT deadline_at, lease_wait_ms, lease_deadline_remaining_ms, lease_wait_started_at, lease_wait_until FROM runs WHERE id='lease-old'").get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { deadline_at: 987654, lease_wait_ms: 0, lease_deadline_remaining_ms: null, lease_wait_started_at: null, lease_wait_until: null });
  db.close();
});

test("F1 lease-wait rebuild keeps attempts with foreign keys enabled", () => {
  const leaseWaitIndex = migrations.findIndex((m) => m.id === "2026-11-07-run-lease-wait");
  assert.notEqual(leaseWaitIndex, -1);
  const db = new DatabaseSync(tmpDb());
  try {
    assert.equal((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
    migrate(db, migrations.slice(0, leaseWaitIndex));
    db.prepare(`INSERT INTO runs (id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s,
      deadline_at, created_at, status) VALUES ('lease-run','impl','luna','','{}','b','/repo','/repo',60,1000,10,'running')`).run();
    db.prepare(`INSERT INTO attempts (run_id,n,tier,runtime,model,argv,env,env_keys,mux,launched_at,log_path) VALUES
      ('lease-run',1,'luna','codex','m','[]','{}','[]','none',20,'log'),
      ('lease-run',2,'luna','codex','m','[]','{}','[]','none',30,'log')`).run();

    migrate(db, migrations.slice(0, leaseWaitIndex + 1));

    assert.deepEqual((db.prepare("SELECT n FROM attempts WHERE run_id='lease-run' ORDER BY n").all() as { n: number }[]).map((row) => row.n), [1, 2]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
  } finally { db.close(); }
});

// Snapshot of every migration id that must exist, unchanged, before F10's own migration. Comparing
// against this literal list (rather than re-deriving it from `migrations`) catches an edit that
// reorders, renames, or removes one of them, not just an append in the wrong place.
const PRE_F10_IDS = [
  "2026-10-16-initial",
  "2026-10-16-attempts-nullable-launched-at",
  "2026-10-16-panes",
  "2026-10-16-panes-unique-claim",
  "2026-10-16-inbox",
  "2026-10-16-runs-worktree",
  "2026-10-16-port-assignments",
  "2026-10-16-task-trees",
  "2026-10-20-runs-tier-reason",
  "2026-10-21-attempts-tree",
  "2026-10-21-merge-queue",
  "2026-10-21-deliveries-reminded",
  "2026-10-21-ux-annotations",
  "2026-10-26-budget",
  "2026-10-23-headless-merge-queue",
  "2026-10-26-inbox-controller-scope",
  "2026-10-28-ux-annotations-done",
  "2026-11-02-merge-queue-stall",
  "2026-11-02-session-markers",
  "2026-11-07-run-lease-wait",
  "2026-11-10-run-lease-priority",
  "2026-11-10-command-samples",
  "2026-11-11-cohorts",
  "2026-11-11-load-failure",
  "2026-11-12-explicit-lease-pause",
];
const PRE_F10_LEGACY_ORDER = [
  "2026-10-16-initial",
  "2026-10-16-attempts-nullable-launched-at",
  "2026-10-16-panes",
  "2026-10-16-panes-unique-claim",
  "2026-10-16-inbox",
  "2026-10-16-runs-worktree",
  "2026-10-16-port-assignments",
  "2026-10-16-task-trees",
  "2026-10-20-runs-tier-reason",
];

test("F10 S11 bypass events migration is appended after command samples, and the older id list and LEGACY_ORDER are unchanged", () => {
  const bypassIndex = migrations.findIndex((m) => m.id === "2026-11-12-bypass-events");
  const last = migrations[bypassIndex];
  assert.ok(last?.sql.includes("bypass_events_dedupe"));
  assert.deepEqual(migrations.slice(0, bypassIndex).map((m) => m.id), PRE_F10_IDS);
  assert.deepEqual([...LEGACY_ORDER], PRE_F10_LEGACY_ORDER);
});

test("F10 S11 opening an existing pre-F10 checkout database creates bypass_events plus both indexes", () => {
  const loadFailureIndex = migrations.findIndex((m) => m.id === "2026-11-12-explicit-lease-pause");
  assert.notEqual(loadFailureIndex, -1);
  const preF10 = migrations.slice(0, loadFailureIndex + 1);
  assert.deepEqual(preF10.map((m) => m.id), PRE_F10_IDS);

  const p = tmpDb();
  const seed = new DatabaseSync(p);
  migrate(seed, preF10);
  assert.ok(!hasTable(seed, "bypass_events"), "the pre-F10 database has no bypass_events table yet");
  seed.close();

  const store = openStore(p);
  store.close();

  const raw = new DatabaseSync(p);
  try {
    assert.ok(hasTable(raw, "bypass_events"));
    const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND tbl_name = 'bypass_events'").all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(names.includes("bypass_events"));
    assert.ok(names.includes("bypass_events_window"));
    assert.ok(names.includes("bypass_events_dedupe"));
    assert.deepEqual(appliedIds(raw).sort(), migrations.map((m) => m.id).sort());
  } finally { raw.close(); }
});

test("migrations append explicit-lease-pause after cohorts and load-failure, bypass-events after that", () => {
  const at = migrations.findIndex((m) => m.id === "2026-11-12-bypass-events");
  assert.notEqual(at, -1);
  assert.equal(migrations[at - 1]?.id, "2026-11-12-explicit-lease-pause");
  assert.equal(migrations[at - 2]?.id, "2026-11-11-load-failure");
  assert.equal(migrations[at - 3]?.id, "2026-11-11-cohorts");
  assert.equal(migrations[at - 4]?.id, "2026-11-10-command-samples");
  assert.equal(migrations[at - 5]?.id, "2026-11-10-run-lease-priority");
});

test("F7 S11 explicit lease pause migration is appended after existing migrations, before F10's bypass-events", () => {
  const index = migrations.findIndex((migration) => migration.id === "2026-11-12-explicit-lease-pause");
  assert.notEqual(index, -1);
  assert.equal(migrations[index + 1]?.id, "2026-11-12-bypass-events");
  assert.ok(migrations.findIndex((migration) => migration.id === "2026-11-10-command-samples") < index);
});

test("session marker migration applies and round-trips markers, prepare snapshots, lock CAS, and step ledger", () => {
  const p = tmpDb();
  const store = openStore(p);
  const sessions = store as any;
  try {
    const markerId = sessions.session.start({ mainSha: "abc123", startedAt: 123 });
    assert.equal(sessions.session.get(markerId).state, "kicked_off");
    const seq = sessions.session.storePrepare(markerId, [{ path: "/repo/wt/a", branch: "feat/a", issue: "#1", status: "live", pane: { pane: "p1" } }]);
    assert.equal(seq, 1);
    assert.equal(sessions.session.getPrepare(markerId, seq)[0].pane.pane, "p1");
    assert.equal(sessions.sessionLock.acquire("first", 100, 1000), true);
    assert.equal(sessions.sessionLock.acquire("second", 101, 1000), false);
    sessions.sessionLock.release("first");
    assert.equal(sessions.sessionLock.acquire("second", 101, 1000), true);
    sessions.session.stepStarted(markerId, "commit", "/repo/wt/a", 124);
    assert.equal(sessions.session.stepState(markerId, "commit", "/repo/wt/a"), "started");
    sessions.session.stepDone(markerId, "commit", "/repo/wt/a", 125);
    assert.equal(sessions.session.stepState(markerId, "commit", "/repo/wt/a"), "done");
    sessions.session.stepFailed(markerId, "comment", "#1", 126, "offline");
    assert.equal(sessions.session.stepState(markerId, "comment", "#1"), "failed");
    assert.equal(sessions.session.latest().id, markerId);
  } finally { store.close(); }
});

test("merge queue stall migration remains before session markers and later migrations", () => {
  const stall = migrations.findIndex((m) => m.id === "2026-11-02-merge-queue-stall");
  assert.notEqual(stall, -1);
  assert.equal(migrations[stall + 1]?.id, "2026-11-02-session-markers");
  const db = new DatabaseSync(tmpDb());
  migrate(db, migrations);
  assert.ok(hasColumn(db, "merge_queue_lock", "stalled_reason"));
  assert.ok(hasColumn(db, "merge_queue_lock", "stalled_at"));
  db.close();
});

test("inbox controller scope migration rehomes legacy deliveries to the run checkout", () => {
  const db = new DatabaseSync(tmpDb());
  try {
    const beforeRehome = migrations.findIndex((m) => m.id === "2026-10-26-inbox-controller-scope");
    migrate(db, migrations.slice(0, beforeRehome));
    db.prepare(`INSERT INTO runs (id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s,
      deadline_at, created_at, status) VALUES ('r1','impl','luna','','{}','b','/repo/worktree','/repo/worktree',60,9999,1,'running')`).run();
    db.prepare(`INSERT INTO messages (id,kind,run_scope,sender,recipient,body,created_at)
      VALUES ('m1','note','r1','r1','controller','legacy',1)`).run();
    db.prepare("INSERT INTO deliveries (message_id,recipient,state) VALUES ('m1','controller','sent')").run();
    migrate(db, migrations);
    assert.equal((db.prepare("SELECT recipient FROM messages WHERE id='m1'").get() as { recipient: string }).recipient, "controller:/repo/worktree");
    assert.equal((db.prepare("SELECT recipient FROM deliveries WHERE message_id='m1'").get() as { recipient: string }).recipient, "controller:/repo/worktree");
  } finally { db.close(); }
});

test("budget migration preserves the prior final migration id", () => {
  const prior = migrations.findIndex((m) => /budget/.test(m.id));
  assert.equal(migrations[prior === -1 ? migrations.length - 1 : prior - 1]?.id, "2026-10-21-ux-annotations");
});

test("S5: budget migration is appended and creates both latest-wins tables", () => {
  const budget = migrations.find((m) => /budget/.test(m.id))!;
  assert.match(budget.id, /budget/);
  assert.equal(migrations.filter((m) => /budget/.test(m.id)).length, 1);
  const db = new DatabaseSync(tmpDb());
  try {
    migrate(db, migrations);
    assert.ok(hasTable(db, "budget_snapshots"));
    assert.ok(hasTable(db, "budget_overrides"));
    assert.deepEqual(appliedIds(db), migrations.map((m) => m.id).sort());
  } finally { db.close(); }
});

test("F8 S5 cohort migration appends defaults for legacy runs and samples", () => {
  const index = migrations.findIndex(m => m.id === "2026-11-11-cohorts");
  const prior = migrations.findIndex(m => m.id === "2026-11-10-command-samples");
  assert.ok(prior >= 0, "the prior command-sample migration must remain present");
  assert.ok(index > prior, "the cohort migration must append after command samples");
  const db = new DatabaseSync(tmpDb());
  try {
    migrate(db, migrations.slice(0, index));
    db.prepare(`INSERT INTO runs (id,role,requested_tier,label,tags,brief_path,checkout,cwd,timeout_s,created_at,status)
      VALUES ('old','r','t','','{}','b','/c','/c',60,1,'done')`).run();
    db.prepare(`INSERT INTO command_samples (checkout,kind,command,run_id,attempt_n,command_index,started_at,ended_at,wall_ms,cpu_ms,cpu_ratio,peak_rss_bytes,exit_code,exit_signal,method)
      VALUES ('/c','test','npm test','old',1,0,1,2,1,1,1,10,0,NULL,'linux-proc')`).run();
    migrate(db, migrations);
    const old = db.prepare("SELECT cohort, cohort_identity, had_host_prefix, prefix_identities FROM runs WHERE id='old'").get() as Record<string, unknown>;
    assert.deepEqual({ ...old }, { cohort: "brokered", cohort_identity: null, had_host_prefix: 0, prefix_identities: null });
    assert.equal((db.prepare("SELECT cohort FROM command_samples WHERE run_id='old'").get() as { cohort: string }).cohort, "brokered");
    for (const c of ["cohort", "cohort_identity", "had_host_prefix", "prefix_identities"]) assert.ok(hasColumn(db, "runs", c));
    assert.ok(hasColumn(db, "command_samples", "cohort"));
  } finally { db.close(); }
});

// merge-queue-batching PRD F10 (#237): batch rows land in one appended migration.
const BATCH_MIGRATION_ID = "2026-11-13-merge-queue-batches";
const PRE_BATCH_IDS = [...PRE_F10_IDS, "2026-11-12-bypass-events"];

test("merge-queue-batching F10 appends exactly one migration after bypass-events and leaves every earlier id unchanged", () => {
  assert.equal(migrations[PRE_BATCH_IDS.length]?.id, BATCH_MIGRATION_ID);
  assert.deepEqual(migrations.slice(0, PRE_BATCH_IDS.length).map((m) => m.id), PRE_BATCH_IDS);
  assert.equal(new Set(migrations.map((m) => m.id)).size, migrations.length, "migration ids are unique");
  assert.deepEqual([...LEGACY_ORDER], PRE_F10_LEGACY_ORDER);
});

test("merge-queue-batching F10 an empty store holds a full batch: id, FIFO members, qa class, trees, base, cursor, child runs, retries, duration", () => {
  const p = tmpDb();
  openStore(p).close();
  const db = new DatabaseSync(p);
  try {
    const entry = db.prepare(`INSERT INTO merge_queue (pr, branch, worktree, report_to, enqueued_at, state, updated_at)
      VALUES (?, ?, ?, 'r', ?, 'integrating', ?)`);
    const ids = [11, 12, 13].map((pr, i) => Number(entry.run(pr, `b${pr}`, `/wt/${pr}`, 100 + i, 100 + i).lastInsertRowid));

    const batchId = Number(db.prepare(`INSERT INTO merge_queue_batches
      (state, base_tree, stack_worktree, qa_class, tested_tree, qa_run_id, inconclusive_retries, resolve_cursor, claimed_at, updated_at)
      VALUES ('open', 'tree-base', '/wt/stack', 'real_red', 'tree-3', 'run-qa', 1, '{"subset":[12,13],"base":"tree-1"}', 1000, 1000)`)
      .run().lastInsertRowid);
    const member = db.prepare(`INSERT INTO merge_queue_batch_members (batch_id, entry_id, position, expected_tree, review_run_id)
      VALUES (?, ?, ?, ?, ?)`);
    // Inserted out of order: FIFO order is the stored position, not insertion order.
    member.run(batchId, ids[2]!, 3, "tree-3", "run-r13");
    member.run(batchId, ids[0]!, 1, "tree-1", "run-r11");
    member.run(batchId, ids[1]!, 2, "tree-2", "run-r12");

    const rows = db.prepare(`SELECT m.position, q.pr, m.expected_tree, m.review_run_id, m.removed_at
      FROM merge_queue_batch_members m JOIN merge_queue q ON q.id = m.entry_id
      WHERE m.batch_id = ? ORDER BY m.position`).all(batchId).map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { position: 1, pr: 11, expected_tree: "tree-1", review_run_id: "run-r11", removed_at: null },
      { position: 2, pr: 12, expected_tree: "tree-2", review_run_id: "run-r12", removed_at: null },
      { position: 3, pr: 13, expected_tree: "tree-3", review_run_id: "run-r13", removed_at: null },
    ]);

    // A removed member keeps its row (it still belonged to the batch) and loses its expected tree on restack.
    db.prepare("UPDATE merge_queue_batch_members SET removed_at = 1500, expected_tree = NULL WHERE batch_id = ? AND entry_id = ?").run(batchId, ids[1]!);
    db.prepare("UPDATE merge_queue_batch_members SET expected_tree = 'tree-2b' WHERE batch_id = ? AND entry_id = ?").run(batchId, ids[2]!);
    db.prepare("UPDATE merge_queue_batches SET state = 'closed', closed_at = 2080, duration_ms = 1080, updated_at = 2080 WHERE id = ?").run(batchId);

    const batch = { ...db.prepare("SELECT * FROM merge_queue_batches WHERE id = ?").get(batchId) };
    assert.deepEqual(batch, {
      id: batchId, state: "closed", base_tree: "tree-base", stack_worktree: "/wt/stack", qa_class: "real_red",
      tested_tree: "tree-3", qa_run_id: "run-qa", inconclusive_retries: 1,
      resolve_cursor: '{"subset":[12,13],"base":"tree-1"}', claimed_at: 1000, closed_at: 2080, duration_ms: 1080, updated_at: 2080,
      original_base_tree: null, aborted_at: null, removal_entry_id: null, needs_retest: 0,
    });
    const closed = db.prepare("SELECT id, duration_ms FROM merge_queue_batches WHERE closed_at IS NOT NULL ORDER BY closed_at DESC").all().map((r) => ({ ...r }));
    assert.deepEqual(closed, [{ id: batchId, duration_ms: 1080 }]);
    // An entry finds its batch.
    assert.equal((db.prepare("SELECT batch_id FROM merge_queue_batch_members WHERE entry_id = ?").get(ids[0]!) as { batch_id: number }).batch_id, batchId);
  } finally { db.close(); }
});

test("merge-queue-batching F10 rejects an unknown qa class or batch state, a member twice in one batch, and a shared FIFO position", () => {
  const p = tmpDb();
  openStore(p).close();
  const db = new DatabaseSync(p);
  try {
    const qid = Number(db.prepare(`INSERT INTO merge_queue (pr, branch, worktree, report_to, enqueued_at, state, updated_at)
      VALUES (1, 'b', '/wt', 'r', 1, 'integrating', 1)`).run().lastInsertRowid);
    assert.throws(() => db.prepare(`INSERT INTO merge_queue_batches (state, base_tree, qa_class, claimed_at, updated_at)
      VALUES ('open', 't', 'flaky', 1, 1)`).run(), /CHECK/);
    assert.throws(() => db.prepare(`INSERT INTO merge_queue_batches (state, base_tree, claimed_at, updated_at)
      VALUES ('bisecting', 't', 1, 1)`).run(), /CHECK/);
    const bid = Number(db.prepare(`INSERT INTO merge_queue_batches (state, base_tree, claimed_at, updated_at)
      VALUES ('open', 't', 1, 1)`).run().lastInsertRowid);
    const row = { ...db.prepare("SELECT qa_class, inconclusive_retries, resolve_cursor, closed_at, duration_ms FROM merge_queue_batches WHERE id = ?").get(bid) };
    assert.deepEqual(row, { qa_class: null, inconclusive_retries: 0, resolve_cursor: null, closed_at: null, duration_ms: null });
    db.prepare("INSERT INTO merge_queue_batch_members (batch_id, entry_id, position) VALUES (?, ?, 1)").run(bid, qid);
    assert.throws(() => db.prepare("INSERT INTO merge_queue_batch_members (batch_id, entry_id, position) VALUES (?, ?, 2)").run(bid, qid), /UNIQUE|PRIMARY KEY/);
    assert.throws(() => db.prepare("INSERT INTO merge_queue_batch_members (batch_id, entry_id, position) VALUES (?, 999, 3)").run(bid), /FOREIGN KEY/);
    const qid2 = Number(db.prepare(`INSERT INTO merge_queue (pr, branch, worktree, report_to, enqueued_at, state, updated_at)
      VALUES (2, 'b2', '/wt2', 'r', 2, 'integrating', 2)`).run().lastInsertRowid);
    assert.throws(() => db.prepare("INSERT INTO merge_queue_batch_members (batch_id, entry_id, position) VALUES (?, ?, 1)").run(bid, qid2), /UNIQUE/,
      "two members cannot share a FIFO position");
    // A removed member frees its slot, so a restack can move a remaining member into it.
    const qid3 = Number(db.prepare(`INSERT INTO merge_queue (pr, branch, worktree, report_to, enqueued_at, state, updated_at)
      VALUES (3, 'b3', '/wt3', 'r', 3, 'integrating', 3)`).run().lastInsertRowid);
    db.prepare("INSERT INTO merge_queue_batch_members (batch_id, entry_id, position) VALUES (?, ?, 2)").run(bid, qid3);
    db.prepare("UPDATE merge_queue_batch_members SET removed_at = 5 WHERE batch_id = ? AND entry_id = ?").run(bid, qid);
    db.prepare("UPDATE merge_queue_batch_members SET position = 1 WHERE batch_id = ? AND entry_id = ?").run(bid, qid3);
    assert.deepEqual(db.prepare("SELECT entry_id, position FROM merge_queue_batch_members WHERE batch_id = ? AND removed_at IS NULL")
      .all(bid).map((r) => ({ ...r })), [{ entry_id: qid3, position: 1 }]);
  } finally { db.close(); }
});

test("merge-queue-batching F10 a store created before the batch migration opens, migrates forward, and keeps queue entries readable", () => {
  const before = migrations.slice(0, migrations.findIndex((m) => m.id === BATCH_MIGRATION_ID));
  assert.deepEqual(before.map((m) => m.id), PRE_BATCH_IDS);

  const p = tmpDb();
  const seed = new DatabaseSync(p);
  migrate(seed, before);
  assert.ok(!hasTable(seed, "merge_queue_batches"));
  seed.prepare(`INSERT INTO merge_queue (pr, branch, worktree, report_to, enqueued_at, state, tested_tree, reason, merge_sha, updated_at)
    VALUES (7, 'feat/a', '/wt/a', 'ctl-a', 10, 'queued', NULL, NULL, NULL, 10),
           (8, 'feat/b', '/wt/b', 'ctl-b', 11, 'merged', 'tree-b', NULL, 'sha-b', 12),
           (9, 'feat/c', '/wt/c', 'ctl-c', 12, 'bounced', NULL, 'red', NULL, 13)`).run();
  seed.close();

  const store = openStore(p);
  try {
    assert.deepEqual(store.unknownMigrations, []);
    assert.deepEqual(store.mergeQueue.list({ all: true }).map((e) => [e.pr, e.state, e.merge_sha ?? null, e.reason ?? null]), [
      [7, "queued", null, null], [8, "merged", "sha-b", null], [9, "bounced", null, "red"],
    ]);
    assert.equal(store.mergeQueue.open(7)?.branch, "feat/a");
    assert.equal(store.mergeQueue.latest(8)?.tested_tree, "tree-b");
  } finally { store.close(); }

  const raw = new DatabaseSync(p);
  try {
    assert.ok(hasTable(raw, "merge_queue_batches"));
    assert.ok(hasTable(raw, "merge_queue_batch_members"));
    assert.deepEqual(appliedIds(raw).sort(), migrations.map((m) => m.id).sort());
  } finally { raw.close(); }
});
