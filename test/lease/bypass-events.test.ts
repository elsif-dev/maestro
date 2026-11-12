/**
 * Planned API (src/lease/coverage.ts), per architecture.md "## Interfaces" and the bypass_events
 * migration section:
 *
 *   type BypassOutcome = "denied" | "granted" | "passed" | "refused";
 *   type BypassRuntime = "claude" | "codex" | "opencode" | "grok";
 *   type BypassCounts = Record<BypassOutcome, number>;
 *   type BypassCoverageRow = { runtime: BypassRuntime; coverage: "observed" | "unobserved"; counts: BypassCounts | null };
 *   type BypassFilter = { since?: number; until?: number; checkout?: string; sessionId?: number };
 *   function readBypassCoverage(store: Store, filter?: BypassFilter): BypassCoverageRow[];
 *   function appendBypassEvent(store: Store, event: {
 *     at: number; runtime: BypassRuntime; outcome: BypassOutcome; checkout: string; command: string;
 *     runId?: string | null; toolUseId?: string | null;
 *   }): void;
 *
 * Neither exists yet (Task 4), and neither does the `bypass_events` table/migration. This file's
 * import fails at load, and even once it imports, these tests need the migration before they pass.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appendBypassEvent, readBypassCoverage } from "../../src/lease/coverage.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { tempDir } from "../helpers/tmp.ts";

function openTestStore(): { store: ReturnType<typeof openStore>; dbPath: string } {
  const dbPath = join(tempDir("maestro-bypass-events-"), "maestro.db");
  return { store: openStore(dbPath), dbPath };
}

test("F10 S10 claude is observed with zero counts and other runtimes are unobserved with null counts", () => {
  const { store } = openTestStore();
  try {
    const rows = readBypassCoverage(store);
    assert.deepEqual(rows.map((r) => r.runtime), ["claude", "codex", "opencode", "grok"]);
    assert.deepEqual(rows[0], { runtime: "claude", coverage: "observed", counts: { denied: 0, granted: 0, passed: 0, refused: 0 } });
    for (const row of rows.slice(1)) assert.deepEqual(row, { runtime: row.runtime, coverage: "unobserved", counts: null });
  } finally { store.close(); }
});

test("F10 S10 claude's counts reflect one of each recorded outcome", () => {
  const { store } = openTestStore();
  try {
    for (const outcome of ["denied", "granted", "passed", "refused"] as const) {
      appendBypassEvent(store, { at: 1000, runtime: "claude", outcome, checkout: "/repo", command: "npm run test:quiet" });
    }
    const rows = readBypassCoverage(store);
    assert.deepEqual(rows[0]!.counts, { denied: 1, granted: 1, passed: 1, refused: 1 });
  } finally { store.close(); }
});

test("F10 S10 a row inserted directly for a non-claude runtime does not flip that runtime to observed", () => {
  const { store, dbPath } = openTestStore();
  try {
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "x" });
    // F10 writes runtime='claude' only; this directly-inserted row models a future runtime's own
    // writer and must not make readBypassCoverage report codex as "observed".
    const raw = new DatabaseSync(dbPath);
    try { raw.prepare("INSERT INTO bypass_events (at, runtime, outcome, checkout, command) VALUES (?, 'codex', 'granted', '/repo', 'x')").run(1000); } finally { raw.close(); }
    const rows = readBypassCoverage(store);
    assert.deepEqual(rows.find((r) => r.runtime === "codex"), { runtime: "codex", coverage: "unobserved", counts: null });
  } finally { store.close(); }
});

test("F10 S10 the filter's since is inclusive and until is exclusive", () => {
  const { store } = openTestStore();
  try {
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "a" });
    appendBypassEvent(store, { at: 2000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "b" });
    appendBypassEvent(store, { at: 3000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "c" });
    assert.equal(readBypassCoverage(store, { since: 1000, until: 3000 })[0]!.counts!.denied, 2);
    assert.equal(readBypassCoverage(store, { since: 2000 })[0]!.counts!.denied, 2);
    assert.equal(readBypassCoverage(store, { until: 2000 })[0]!.counts!.denied, 1);
  } finally { store.close(); }
});

test("F10 S10 the filter's checkout and sessionId narrow claude's counts", () => {
  const { store } = openTestStore();
  try {
    const sessionId = store.session.start({ mainSha: "sha1", startedAt: 1 });
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo/a", command: "x" });
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo/b", command: "x" });
    assert.equal(readBypassCoverage(store, { checkout: "/repo/a" })[0]!.counts!.denied, 1);
    assert.equal(readBypassCoverage(store, { checkout: "/repo/b" })[0]!.counts!.denied, 1);
    assert.equal(readBypassCoverage(store, { sessionId })[0]!.counts!.denied, 2);
  } finally { store.close(); }
});

test("F10 S7 two events with the same tool_use_id, outcome, and command collapse to one row", () => {
  const { store } = openTestStore();
  try {
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run test:quiet", toolUseId: "tu1" });
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run test:quiet", toolUseId: "tu1" });
    assert.equal(readBypassCoverage(store)[0]!.counts!.denied, 1);
  } finally { store.close(); }
});

test("F10 S7 a null tool_use_id does not dedupe; both events insert", () => {
  const { store } = openTestStore();
  try {
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run test:quiet" });
    appendBypassEvent(store, { at: 1001, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run test:quiet" });
    assert.equal(readBypassCoverage(store)[0]!.counts!.denied, 2);
  } finally { store.close(); }
});

test("F10 S7 a different outcome or command for the same tool_use_id is not deduplicated away", () => {
  const { store } = openTestStore();
  try {
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run test:quiet", toolUseId: "tu1" });
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "passed", checkout: "/repo", command: "npm run test:quiet", toolUseId: "tu1" });
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run setup", toolUseId: "tu1" });
    const counts = readBypassCoverage(store)[0]!.counts!;
    assert.equal(counts.denied, 2);
    assert.equal(counts.passed, 1);
  } finally { store.close(); }
});

test("F10 session_id attaches the currently open session, not one already finished", () => {
  const { store, dbPath } = openTestStore();
  try {
    const sessionId = store.session.start({ mainSha: "sha1", startedAt: 1 });
    appendBypassEvent(store, { at: 1000, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run test:quiet", toolUseId: "tu-open" });
    store.session.setState(sessionId, "finalized", 2);
    appendBypassEvent(store, { at: 1001, runtime: "claude", outcome: "denied", checkout: "/repo", command: "npm run test:quiet", toolUseId: "tu-closed" });
    assert.equal(readBypassCoverage(store, { sessionId })[0]!.counts!.denied, 1);
    const raw = new DatabaseSync(dbPath);
    try {
      assert.equal((raw.prepare("SELECT session_id FROM bypass_events WHERE tool_use_id = 'tu-closed'").get() as { session_id: number | null }).session_id, null);
    } finally { raw.close(); }
  } finally { store.close(); }
});

test("F10 S11 the migrated checkout database exposes a bypass_events table with both named indexes", () => {
  const { store, dbPath } = openTestStore();
  store.close();
  const raw = new DatabaseSync(dbPath);
  try {
    const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND tbl_name='bypass_events'").all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(names.includes("bypass_events"));
    assert.ok(names.includes("bypass_events_window"));
    assert.ok(names.includes("bypass_events_dedupe"));
  } finally { raw.close(); }
});
