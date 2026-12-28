import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { migrate, openStore, SCHEMA_VERSION_SENTINEL } from "../../src/store/sqlite.ts";
import { migrations } from "../../src/store/migrations.ts";
import type { Attempt, Run } from "../../src/store/store.ts";
import { tempDir } from "../helpers/tmp.ts";

function tmpDb(): string {
  return join(tempDir("maestro-store-"), "maestro.db");
}

function run(id: string, over: Partial<Run> = {}): Run {
  return {
    id, role: "impl", requested_tier: "luna", label: "lbl",
    tags: { a: "1", b: "2" }, brief_path: "/b.md", checkout: "/c", cwd: "/w",
    timeout_s: 60, deadline_at: 2000, lease_wait_ms: 0, created_at: 1000, status: "pending", ...over,
  };
}

function attempt(run_id: string, n: number, over: Partial<Attempt> = {}): Attempt {
  return {
    run_id, n, tier: "luna", runtime: "codex", model: "m", argv: ["a", "b c"],
    env: { HOME: "/h", PATH: "/bin" }, mux: "none", launched_at: 1001,
    log_path: "/l.jsonl", ...over,
  };
}

test("run and attempt round-trip JSON columns", () => {
  const s = openStore(tmpDb());
  const r = run("r1", { report: { summary: "ok", n: [1, 2] }, parent_run_id: "r0" });
  s.insertRun(r);
  assert.deepEqual(s.getRun("r1"), { ...r, cohort: "brokered", cohort_identity: null, had_host_prefix: false,
    prefix_identities: null, lease_priority: 0 });
  assert.equal(s.getRun("nope"), undefined);
  const a = attempt("r1", 1, {
    pane_ref: { ws: "x", id: 3 }, tokens: { input: 1, output: 2, cache_read: 3, cache_write: 4 },
    cost_usd: 0.5, pid: 10, exit_code: 0,
  });
  s.insertAttempt(a);
  assert.deepEqual(s.getAttempt("r1", 1), a);
  s.insertAttempt(attempt("r1", 2));
  assert.deepEqual(s.attempts("r1").map((x) => x.n), [1, 2]);
  assert.equal(s.getAttempt("r1", 9), undefined);
});

test("S14 gate events survive reopening the isolated store and accept an F10 ux stage", () => {
  const path = tmpDb();
  const first = openStore(path);
  const event = {
    key: "demo/F2", stage: "ux", path: ".maestro/docs/features/demo/F2-demo/ux.md",
    version: 1, type: "gate_start", unique_key: "ux-ready-abc", at: 100, data: { revision_hash: "abc" },
  };
  first.gateEvents.appendOnce(event);
  first.gateEvents.appendOnce(event);
  assert.equal(first.gateEvents.forGate(event.key, event.stage, event.path).length, 1);
  first.close();
  const reopened = openStore(path);
  assert.deepEqual(reopened.gateEvents.forGate(event.key, event.stage, event.path), [event]);
  reopened.gateEvents.appendOnce(event);
  assert.equal(reopened.gateEvents.forGate(event.key, event.stage, event.path).length, 1);
  const next = { ...event, unique_key: "ux-approved-abc", type: "ux_approval", at: 101 };
  reopened.gateEvents.appendOnce(next);
  assert.deepEqual(reopened.gateEvents.forGate(event.key, event.stage, event.path), [event, next]);
  reopened.close();
});

test("attempt tree and head round-trip through sqlite", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("reviewed"));
  const a = attempt("reviewed", 1, { tree: "a".repeat(40), head: "b".repeat(40) });
  s.insertAttempt(a);
  assert.deepEqual(s.getAttempt("reviewed", 1), a);
});

test("tierUsage counts launched attempts by tier since the requested time", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1"));
  s.insertRun(run("r2"));
  s.insertRun(run("r3"));
  s.insertRun(run("r4"));
  s.insertRun(run("r5"));
  s.insertAttempt(attempt("r1", 1, { tier: "sol", launched_at: 100 }));
  s.insertAttempt(attempt("r2", 1, { tier: "sol", launched_at: 101 }));
  s.insertAttempt(attempt("r3", 1, { tier: "sol", launched_at: 99 }));
  s.insertAttempt(attempt("r4", 1, { tier: "sonnet", launched_at: 102 }));
  const { launched_at: _, ...unlaunched } = attempt("r5", 1, { tier: "sol" });
  s.insertAttempt(unlaunched);

  assert.deepEqual(s.tierUsage(100), new Map([["sol", 2], ["sonnet", 1]]));
});

test("modelUsage sums tokens and counts per runtime, tier and model", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1"));
  s.insertRun(run("r2"));
  s.insertRun(run("r3"));
  s.insertRun(run("r4"));
  s.insertAttempt(attempt("r1", 1, {
    tier: "sol", runtime: "codex", model: "gpt-6-sol", launched_at: 200,
    tokens: { input: 100, output: 50, cache_read: 999, cache_write: 10 },
  }));
  s.insertAttempt(attempt("r2", 1, { tier: "sol", runtime: "codex", model: "gpt-6-sol", launched_at: 300 }));
  s.insertAttempt(attempt("r3", 1, {
    tier: "free-cloud", runtime: "opencode", model: "opencode/big-pickle", launched_at: 150,
    tokens: { input: 5, output: 0, cache_read: 0, cache_write: 0 },
  }));
  s.insertAttempt(attempt("r4", 1, { tier: "sol", runtime: "codex", model: "gpt-6-sol", launched_at: 50 }));

  const usage = s.modelUsage(100).sort((a, b) => a.tier.localeCompare(b.tier) || a.model.localeCompare(b.model));
  assert.deepEqual(usage, [
    { runtime: "opencode", tier: "free-cloud", model: "opencode/big-pickle", attempts: 1, counted: 1, tokens: 5 },
    { runtime: "codex", tier: "sol", model: "gpt-6-sol", attempts: 2, counted: 1, tokens: 160 },
  ]);
});

test("modelUsage exposes the latest rate-limited attempt time", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1")); s.insertRun(run("r2"));
  s.insertAttempt(attempt("r1", 1, { launched_at: 200, ended_at: 250, error_kind: "rate_limited" }));
  s.insertAttempt(attempt("r2", 1, { launched_at: 300, ended_at: 350, error_kind: "other" }));
  assert.equal(s.modelUsage(100)[0]?.rateLimitedAt, 250);
});

test("tier_reason round-trips on a run", () => {
  const s = openStore(tmpDb());
  const r = run("r1", { tier_reason: "pool heavy: sol least used (0 vs sonnet 1 in 24h)" });
  s.insertRun(r);
  assert.deepEqual(s.getRun("r1"), { ...r, cohort: "brokered", cohort_identity: null, had_host_prefix: false,
    prefix_identities: null, lease_priority: 0 });
});

test("worktree round-trips as JSON and casRun compares its serialized value", () => {
  const s = openStore(tmpDb());
  const initial = { path: "/c/.maestro/worktrees/r1", branch: "maestro/r1", base: "abc", links: ["node_modules"], mux: "none" as const, ref: null };
  const finishing = { ...initial, finishing_at: 123 };
  s.insertRun(run("r1", { worktree: initial }));
  assert.deepEqual(s.getRun("r1")!.worktree, initial);
  assert.equal(s.casRun("r1", { worktree: { ...initial } }, { worktree: finishing }), true);
  assert.equal(s.casRun("r1", { worktree: initial }, { worktree: initial }), false);
  assert.deepEqual(s.getRun("r1")!.worktree, finishing);
});

test("S12 openDatabase preserves openStore behavior", async () => {
  const { openDatabase } = await import("../../src/store/sqlite.ts");
  assert.equal(typeof openDatabase, "function", "sqlite.ts must export openDatabase");
  const defaultPath = tmpDb();
  const defaultDb = openDatabase(defaultPath);
  try {
    assert.ok(defaultDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get());
  } finally { defaultDb.close(); }

  const service = openStore(tmpDb());
  try {
    const r = run("open-database-round-trip");
    service.insertRun(r);
    assert.equal(service.listRuns({}).length, 1);
    assert.equal(service.listRuns({})[0]?.id, r.id);
  } finally { service.close(); }

  const override = openDatabase(tmpDb(), { migrations: [{ id: "ws-test-only", sql: "CREATE TABLE ws_only (id INTEGER PRIMARY KEY)" }] });
  try {
    assert.ok(override.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ws_only'").get());
    assert.equal(override.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get(), undefined);
  } finally { override.close(); }
});

test("previous schema migrates a run with no worktree", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  migrate(db, migrations.slice(0, -1));
  db.exec(`INSERT INTO runs (id,role,requested_tier,label,tags,brief_path,checkout,cwd,timeout_s,deadline_at,created_at,status)
           VALUES ('old','impl','t','l','{}','b','c','w',1,2,3,'pending')`);
  db.close();
  const s = openStore(p);
  assert.equal(s.getRun("old")!.worktree, undefined);
  assert.equal(s.casRun("old", { worktree: undefined }, { worktree: {
    path: "/w", branch: "maestro/old", base: "abc", links: [], mux: "none", ref: null,
  } }), true);
  assert.equal(s.getRun("old")!.worktree?.branch, "maestro/old");
});

test("env_keys is derived from env", () => {
  const p = tmpDb();
  const s = openStore(p);
  s.insertRun(run("r1"));
  s.insertAttempt(attempt("r1", 1));
  s.close();
  const db = new DatabaseSync(p);
  const row = db.prepare("SELECT env_keys FROM attempts").get() as { env_keys: string };
  assert.deepEqual(JSON.parse(row.env_keys), ["HOME", "PATH"]);
  db.close();
});

test("casAttempt: first exit wins", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1"));
  s.insertAttempt(attempt("r1", 1));
  assert.equal(s.casAttempt("r1", 1, { exit_code: undefined }, { exit_code: 0, ended_at: 5 }), true);
  assert.equal(s.casAttempt("r1", 1, { exit_code: undefined }, { exit_code: 1, ended_at: 6 }), false);
  const a = s.getAttempt("r1", 1)!;
  assert.equal(a.exit_code, 0);
  assert.equal(a.ended_at, 5);
});

test("casAttempt matches concrete values and sets tokens", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1"));
  s.insertAttempt(attempt("r1", 1, { pid: 7 }));
  assert.equal(s.casAttempt("r1", 1, { pid: 8 }, { pgid: 1 }), false);
  assert.equal(
    s.casAttempt("r1", 1, { pid: 7, tokens: undefined }, { tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0 } }),
    true,
  );
  assert.deepEqual(s.getAttempt("r1", 1)!.tokens, { input: 1, output: 2, cache_read: 0, cache_write: 0 });
  assert.equal(s.casAttempt("r1", 9, {}, { pid: 1 }), false);
});

test("casRun concludes exactly once", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1"));
  assert.equal(s.casRun("r1", { concluded_at: undefined }, { concluded_at: 9, status: "done", report: { x: 1 } }), true);
  assert.equal(s.casRun("r1", { concluded_at: undefined }, { concluded_at: 10, status: "error" }), false);
  const r = s.getRun("r1")!;
  assert.equal(r.status, "done");
  assert.equal(r.concluded_at, 9);
  assert.deepEqual(r.report, { x: 1 });
});

test("listRuns filters active, since and tags", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1", { created_at: 1 }));
  s.insertRun(run("r2", { created_at: 2, tags: { a: "1" }, concluded_at: 3, status: "done" }));
  s.insertRun(run("r3", { created_at: 3, tags: { a: "9" } }));
  assert.deepEqual(s.listRuns({}).map((r) => r.id), ["r1", "r2", "r3"]);
  assert.deepEqual(s.listRuns({ active: true }).map((r) => r.id), ["r1", "r3"]);
  assert.deepEqual(s.listRuns({ since: 2 }).map((r) => r.id), ["r2", "r3"]);
  assert.deepEqual(s.listRuns({ tags: { a: "1" } }).map((r) => r.id), ["r1", "r2"]);
  assert.deepEqual(s.listRuns({ tags: { a: "1", b: "2" } }).map((r) => r.id), ["r1"]);
});

test("tx rolls back on throw and returns value", () => {
  const s = openStore(tmpDb());
  assert.throws(() => s.tx(() => { s.insertRun(run("r1")); throw new Error("boom"); }), /boom/);
  assert.equal(s.getRun("r1"), undefined);
  assert.equal(s.tx(() => { s.insertRun(run("r2")); return 5; }), 5);
  assert.ok(s.getRun("r2"));
});

test("muxState get/set", () => {
  const s = openStore(tmpDb());
  assert.equal(s.muxState.get("cmux", "ws"), undefined);
  s.muxState.set("cmux", "ws", "u1");
  s.muxState.set("cmux", "ws", "u2");
  assert.equal(s.muxState.get("cmux", "ws"), "u2");
});

test("muxState delete removes only the selected key", () => {
  const s = openStore(tmpDb());
  s.muxState.set("worktree", "/one", "ref-1");
  s.muxState.set("worktree", "/two", "ref-2");
  s.muxState.set("cmux", "/one", "cmux-ref");
  s.muxState.delete("worktree", "/one");
  assert.equal(s.muxState.get("worktree", "/one"), undefined);
  assert.equal(s.muxState.get("worktree", "/two"), "ref-2");
  assert.equal(s.muxState.get("cmux", "/one"), "cmux-ref");
  s.muxState.delete("worktree", "/one");
});

test("migrations set user_version and reopen is idempotent", () => {
  const p = tmpDb();
  openStore(p).insertRun(run("r1"));
  const s = openStore(p);
  assert.ok(s.getRun("r1"));
  s.close();
  const db = new DatabaseSync(p);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION_SENTINEL);
  assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
  db.close();
});

test("5 concurrent processes insert 250 runs without SQLITE_BUSY", async () => {
  const p = tmpDb();
  const storeUrl = new URL("../../src/store/sqlite.ts", import.meta.url).href;
  const script = `
    import { openStore } from ${JSON.stringify(storeUrl)};
    const [db, tag] = process.argv.slice(1);
    const s = openStore(db);
    for (let i = 0; i < 50; i++) {
      s.tx(() => {
        const id = "run-" + tag + "-" + i;
        s.insertRun({ id, role: "impl", requested_tier: "t", label: "l", tags: {}, brief_path: "b", checkout: "c",
          cwd: "w", timeout_s: 1, deadline_at: 2, created_at: i, status: "pending" });
        s.insertAttempt({ run_id: id, n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none",
          launched_at: 1, log_path: "l" });
      });
    }
  `;
  const results = await Promise.all([0, 1, 2, 3, 4].map((tag) => new Promise<{ code: number | null; err: string }>((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", script, p, String(tag)]);
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code, err }));
  })));
  for (const r of results) assert.equal(r.code, 0, r.err);
  const s = openStore(p);
  assert.equal(s.listRuns({}).length, 250);
  s.close();
});

test("many processes opening a fresh database simultaneously all succeed", async () => {
  const storeUrl = new URL("../../src/store/sqlite.ts", import.meta.url).href;
  const script = `
    import { openStore } from ${JSON.stringify(storeUrl)};
    openStore(process.argv[1]).close();
  `;
  const rounds = Number(process.env.MAESTRO_STRESS_ROUNDS ?? 3);
  const procs = Number(process.env.MAESTRO_STRESS_PROCS ?? 10);
  for (let r = 0; r < rounds; r++) {
    const p = tmpDb();
    const results = await Promise.all(Array.from({ length: procs }, () => new Promise<{ code: number | null; err: string }>((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script, p]);
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (code) => resolve({ code, err }));
    })));
    for (const x of results) assert.equal(x.code, 0, x.err);
  }
});

function holdExclusiveLock(p: string, ms: number): Promise<ChildProcess> {
  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN EXCLUSIVE");
    console.log("locked");
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, Number(process.argv[2]));
  `;
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", script, p, String(ms)]);
    c.on("error", reject);
    c.stdout.once("data", () => resolve(c));
  });
}

const exited = (c: ChildProcess) => new Promise<void>((r) => (c.exitCode !== null ? r() : c.on("close", () => r())));

test("openStore retries while another connection holds an exclusive lock, then succeeds", async () => {
  const p = tmpDb();
  const c = await holdExclusiveLock(p, 400);
  const t0 = Date.now();
  const s = openStore(p);
  assert.ok(Date.now() - t0 >= 250, "open should have waited for the lock");
  s.insertRun(run("r1"));
  s.close();
  await exited(c);
});

test("openStore rethrows a locked error within the deadline when the lock outlasts it", async () => {
  const p = tmpDb();
  const c = await holdExclusiveLock(p, 1500);
  const t0 = Date.now();
  assert.throws(() => openStore(p, { openDeadlineMs: 300 }), /locked|busy/i);
  const dt = Date.now() - t0;
  assert.ok(dt >= 250 && dt < 800, `elapsed ${dt}ms`);
  await exited(c);
});

test("v2: an attempt may be recorded without launched_at, and claiming it is a one-shot CAS", () => {
  const s = openStore(tmpDb());
  s.insertRun(run("r1"));
  const { launched_at: _, ...unhosted } = attempt("r1", 1);
  s.insertAttempt(unhosted);
  assert.equal(s.getAttempt("r1", 1)!.launched_at, undefined);
  assert.equal(s.casAttempt("r1", 1, { launched_at: undefined }, { launched_at: 5 }), true);
  assert.equal(s.casAttempt("r1", 1, { launched_at: undefined }, { launched_at: 6 }), false);
  assert.equal(s.getAttempt("r1", 1)!.launched_at, 5);
});

test("v2 migration keeps v1 attempt rows", () => {
  const p = tmpDb();
  const db = new DatabaseSync(p);
  db.exec(migrations[0]!.sql);
  db.exec("PRAGMA user_version = 1");
  db.exec(`INSERT INTO runs VALUES ('r1','impl','t','l','{}','b','c','w',1,2,3,'pending',NULL,NULL,NULL)`);
  db.exec(`INSERT INTO attempts (run_id,n,tier,runtime,model,argv,env,env_keys,mux,launched_at,log_path)
           VALUES ('r1',1,'t','codex','m','[]','{}','[]','none',7,'l')`);
  db.close();
  const s = openStore(p);
  assert.equal(s.getAttempt("r1", 1)!.launched_at, 7);
});

test("S5: budget snapshots and overrides upsert, round-trip after reopen, and clear", () => {
  const path = tmpDb();
  const s = openStore(path);
  const first = { runtime: "codex", source: "cli" as const, at: 100, windows: [{ name: "5h", usedPct: 0.2, resetsAt: 200 }] };
  const later = { ...first, at: 101, windows: [{ name: "7d", usedPct: 0.7, resetsAt: 300 }] };
  assert.ok(s.budget, "budget store is available");
  s.budget.setSnapshot(first);
  s.budget.setSnapshot(later);
  s.budget.setOverride("codex", 2, 100);
  s.budget.setOverride("codex", 3, 101);
  s.close();
  const reopened = openStore(path);
  try {
    assert.deepEqual(reopened.budget.snapshots(), [later]);
    assert.deepEqual(reopened.budget.overrides(), new Map([["codex", 3]]));
    reopened.budget.clearOverride("codex");
    assert.deepEqual(reopened.budget.overrides(), new Map());
  } finally { reopened.close(); }
});

test("S7: recentPicks returns concluded subscription attempts in launch order", () => {
  const s = openStore(tmpDb());
  for (const [id, runtime, launched, ended] of [["one", "codex", 10, 20], ["two", "claude", 30, 40], ["three", "codex", 50, 60], ["four", "opencode", 70, 80]] as const) {
    s.insertRun(run(id));
    s.insertAttempt(attempt(id, 1, { runtime, launched_at: launched, ...(ended ? { ended_at: ended } : {}) }));
  }
  try {
    assert.ok(s.budget, "budget store is available");
    assert.deepEqual(s.budget.recentPicks(["codex", "claude"], 3), ["codex", "claude", "codex"]);
    assert.deepEqual(s.budget.recentPicks([], 20), []);
  } finally { s.close(); }
});

test("S2: concludedAttempts returns a runtime's concluded attempts newest first, capped at limit", () => {
  const s = openStore(tmpDb());
  for (const [id, runtime, launched, ended] of [
    ["one", "codex", 10, 20], ["two", "claude", 30, 40], ["three", "codex", 50, 60],
    ["four", "codex", 70, undefined], ["five", "codex", 90, 100],
  ] as const) {
    s.insertRun(run(id));
    s.insertAttempt(attempt(id, 1, { runtime, launched_at: launched, ...(ended !== undefined ? { ended_at: ended } : {}) }));
  }
  try {
    assert.deepEqual(s.budget.concludedAttempts("codex", 2).map((a) => a.run_id), ["five", "three"]);
    assert.deepEqual(s.budget.concludedAttempts("codex", 10).map((a) => a.run_id), ["five", "three", "one"]);
    assert.deepEqual(s.budget.concludedAttempts("claude", 10).map((a) => a.run_id), ["two"]);
    assert.deepEqual(s.budget.concludedAttempts("opencode", 10), []);
  } finally { s.close(); }
});
