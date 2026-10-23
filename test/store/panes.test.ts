import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../../src/store/sqlite.ts";
import { migrations } from "../../src/store/migrations.ts";
import type { Run } from "../../src/store/store.ts";
import { tempDir } from "../helpers/tmp.ts";

function dbPath(): string { return join(tempDir("maestro-panes-"), "db.sqlite"); }
function run(id: string, concluded_at?: number): Run {
  return { id, role: "worker", requested_tier: "t", label: id, tags: {}, brief_path: "b", checkout: "c", cwd: "w",
    timeout_s: 60, deadline_at: 99, created_at: 1, status: concluded_at ? "done" : "running", concluded_at };
}

test("pane claims reuse concluded runs and release deletes the registration", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("old"));
  let creates = 0;
  const live = { ref: { pane: 1 }, screen: "workers", createdAt: 3 };
  const first = await store.panes.claim("cmux", "old", 1, async () => [], async () => { creates++; return live; });
  assert.deepEqual(first, live);
  store.casRun("old", { concluded_at: undefined }, { concluded_at: 10, status: "done" });
  store.insertRun(run("new"));
  const second = await store.panes.claim("cmux", "new", 1, async () => [live], async () => { creates++; throw Error(); },
    async (pane) => pane);
  assert.deepEqual(second, live);
  assert.equal(creates, 1);
  store.panes.release("cmux", live.ref);
  const made = await store.panes.claim("cmux", "new", 1, async () => [], async (screen) => ({ ref: 2, screen, createdAt: 4 }));
  assert.equal(made.ref, 2);
  store.close();
});

test("a concluded live pane counts toward capacity when reuse is unavailable", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("old", 10));
  store.insertRun(run("new"));
  const old = { ref: "old-pane", screen: "workers", createdAt: 1 };
  await store.panes.claim("herdr", "old", 1, async () => [], async () => old);
  const live = [old, ...Array.from({ length: 3 }, (_, i) => ({ ref: `other-${i}`, screen: "workers", createdAt: i + 2 }))];
  let creates = 0;
  const pane = await store.panes.claim("herdr", "new", 1, async () => live,
    async (screen) => { creates++; return { ref: "new-pane", screen, createdAt: 5 }; });
  assert.equal(creates, 1);
  assert.equal(pane.screen, "workers-2");
  assert.deepEqual(store.paneRows("herdr").find((row) => row.run_id === "old")?.ref, old.ref);
  store.close();
});

test("S66: a pane claimed by a run that has not concluded is never reused", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("active")); // still running: no concluded_at
  const live = { ref: { pane: 1 }, screen: "workers", createdAt: 1 };
  await store.panes.claim("cmux", "active", 1, async () => [], async () => live);
  store.insertRun(run("claimer"));
  let created = 0;
  const pane = await store.panes.claim("cmux", "claimer", 1, async () => [live],
    async (screen) => { created++; return { ref: { pane: 2 }, screen, createdAt: 2 }; });
  assert.notDeepEqual(pane.ref, live.ref, "the active run's pane is not handed to another claimer");
  assert.equal(created, 1);
  store.close();
});

test("S22: queue claim reuses only a registered completed driver pane", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("old-driver", 10)); store.insertRun(run("new-driver"));
  const owned = { ref: { pane: "owned" }, screen: "merge-queue", createdAt: 1 };
  const foreign = { ref: { pane: "foreign" }, screen: "merge-queue", createdAt: 2 };
  store.putPane({ mux: "herdr:s:w", ref: owned.ref, screen: "merge-queue", run_id: "old-driver", n: 1, claimed_at: 1 });
  let created = 0;
  const claimed = await (store.panes.claim as any)("herdr:s:w", "new-driver", 1,
    async () => [foreign, owned], async (screen: string) => { created++; return { ref: { pane: "new" }, screen, createdAt: 3 }; },
    async (pane: unknown) => pane, { screen: "merge-queue", driver: true, priorProcessAlive: async () => true });
  assert.deepEqual(claimed.ref, { pane: "new" }, "an ordinary concluded run is not a reusable queue driver");
  assert.equal(created, 1);
  store.close();
});

test("S25: queue claim does not reuse an unregistered foreign pane", async () => {
  const store = openStore(dbPath()); store.insertRun(run("new-driver"));
  const foreign = { ref: { pane: "foreign" }, screen: "merge-queue", createdAt: 2 };
  let created = 0;
  const claimed = await (store.panes.claim as any)("herdr:s:w", "new-driver", 1,
    async () => [foreign], async (screen: string) => { created++; return { ref: { pane: "maestro" }, screen, createdAt: 3 }; },
    async (pane: unknown) => pane, { screen: "merge-queue", driver: true });
  assert.deepEqual(claimed.ref, { pane: "maestro" });
  assert.equal(created, 1);
  store.close();
});

test("claims allocate four panes per screen and discard registered panes no longer live", async () => {
  const store = openStore(dbPath());
  const live: { ref: unknown; screen: string; createdAt: number }[] = [];
  for (let i = 0; i < 5; i++) {
    store.insertRun(run(`r${i}`));
    const pane = await store.panes.claim("cmux", `r${i}`, 1, async () => live,
      async (screen) => ({ ref: `new-${i}`, screen, createdAt: i }));
    assert.equal(pane.screen, i < 4 ? "workers" : "workers-2");
    live.push(pane);
  }
  store.insertRun(run("stale"));
  await store.panes.claim("cmux", "stale", 1, async () => [], async (screen) => ({ ref: "stale-ref", screen, createdAt: 9 }));
  const claimedAt = store.paneRows("cmux").find((row) => row.ref === "stale-ref")!.claimed_at;
  while (Date.now() <= claimedAt) await new Promise((resolve) => setTimeout(resolve, 1));
  await store.panes.claim("cmux", "r4", 2, async () => [], async (screen) => ({ ref: "replacement", screen, createdAt: 10 }));
  assert.equal(store.paneRows("cmux").some((row) => row.ref === "stale-ref"), false);
  store.close();
});

test("six concurrent processes reserve no more than four panes per screen", async () => {
  const path = dbPath();
  const muxDir = tempDir("maestro-panes-mux-");
  const storeUrl = new URL("../../src/store/sqlite.ts", import.meta.url).href;
  const script = `
    import { openStore } from ${JSON.stringify(storeUrl)};
    import { readdir, readFile, rename, writeFile } from "node:fs/promises";
    const s = openStore(process.argv[1]);
    const id = process.argv[2];
    const muxDir = process.argv[3];
    s.insertRun({id, role:"w", requested_tier:"t", label:id, tags:{}, brief_path:"b", checkout:"c", cwd:"w", timeout_s:1, deadline_at:2, created_at:1, status:"running"});
    const pane = await s.panes.claim("cmux", id, 1, async () =>
      Promise.all((await readdir(muxDir)).filter((name) => name.endsWith(".json"))
        .map(async (name) => JSON.parse(await readFile(muxDir + "/" + name, "utf8")))), async (screen) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const created = {ref:id,screen,createdAt:Date.now()};
      await writeFile(muxDir + "/" + id + ".tmp", JSON.stringify(created));
      await rename(muxDir + "/" + id + ".tmp", muxDir + "/" + id + ".json");
      return created;
    });
    process.stdout.write(JSON.stringify(pane)); s.close();
  `;
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, path, `r${i}`, muxDir]);
    let out = "", err = "";
    child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d);
    child.on("close", (code) => resolve({ code, out, err }));
  })));
  for (const result of results) assert.equal(result.code, 0, result.err);
  const panes = results.map((result) => JSON.parse(result.out));
  assert.equal((await (await import("node:fs/promises")).readdir(muxDir)).filter((name) => name.endsWith(".json")).length, 6);
  assert.equal(new Set(panes.map((pane) => pane.ref)).size, 6);
  assert.deepEqual(panes.map((pane) => pane.screen).sort(), ["workers", "workers", "workers", "workers", "workers-2", "workers-2"]);
});

test("live unregistered earlier-session panes count toward screen capacity", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("r"));
  const pane = await store.panes.claim("cmux", "r", 1,
    async () => Array.from({ length: 4 }, (_, i) => ({ ref: `old-session-${i}`, screen: "workers", createdAt: i })),
    async (screen) => ({ ref: "created", screen, createdAt: 2 }));
  assert.equal(pane.screen, "workers-2");
  store.close();
});

test("snapshot reconciliation preserves a row registered after the snapshot began", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("r"));
  store.insertRun(run("newer"));
  await store.panes.claim("cmux", "r", 1, async () => {
    store.putPane({ mux: "cmux", ref: "newer-ref", screen: "workers", run_id: "newer", n: 1, claimed_at: Date.now() + 1000 });
    return [];
  }, async (screen) => ({ ref: "created", screen, createdAt: 2 }));
  assert.equal(store.paneRows("cmux").some((row) => row.ref === "newer-ref"), true);
  store.close();
});

test("a pane completed after the snapshot is included in screen occupancy", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("claimer-a"));
  store.insertRun(run("claimer-b"));
  const baseLive = Array.from({ length: 3 }, (_, i) => ({ ref: `base-${i}`, screen: "workers", createdAt: i }));
  let snapshotTaken!: () => void;
  let continueSnapshot!: () => void;
  const taken = new Promise<void>((resolve) => { snapshotTaken = resolve; });
  const gate = new Promise<void>((resolve) => { continueSnapshot = resolve; });
  const claimA = store.panes.claim("cmux", "claimer-a", 1, async () => {
    snapshotTaken();
    await gate;
    return baseLive;
  }, async (screen) => ({ ref: "pane-a", screen, createdAt: 10 }));
  await taken;
  const paneB = await store.panes.claim("cmux", "claimer-b", 1, async () => baseLive,
    async (screen) => ({ ref: "pane-b", screen, createdAt: 11 }));
  assert.equal(paneB.screen, "workers");
  continueSnapshot();
  const paneA = await claimA;
  assert.equal(paneA.screen, "workers-2");
  store.close();
});

test("reservation identities cannot collide with real pane refs", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("reserved-run"));
  store.insertRun(run("claimer"));
  store.tx(() => store.reservePane({ mux: "cmux", screen: "workers", run_id: "reserved-run", n: 1, claimed_at: 1 }));
  const live = [
    { ref: "reservation:reserved-run/1", screen: "workers", createdAt: 1 },
    { ref: "pane-2", screen: "workers", createdAt: 2 },
    { ref: "pane-3", screen: "workers", createdAt: 3 },
  ];
  const pane = await store.panes.claim("cmux", "claimer", 1, async () => live,
    async (screen) => ({ ref: "created", screen, createdAt: 4 }));
  assert.equal(pane.screen, "workers-2");
  store.close();
});

test("create failure removes its reserved placeholder", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("r"));
  await assert.rejects(store.panes.claim("cmux", "r", 1, async () => [], async () => { throw Error("create failed"); }), /create failed/);
  assert.deepEqual(store.paneRows("cmux"), []);
  store.close();
});

test("Important 1: reusing a live pane hosts the new attempt into it and updates the registry row to the new ref", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("old", 10));
  const oldLive = { ref: { pane: 1, surface: "s1" }, screen: "workers", createdAt: 1 };
  await store.panes.claim("cmux", "old", 1, async () => [], async () => oldLive);

  store.insertRun(run("new")); // not concluded: this is the claimer
  let reuseCalls = 0;
  const reusedLive = { ref: { pane: 1, surface: "s2" }, screen: "workers", createdAt: 2 };
  const result = await store.panes.claim(
    "cmux", "new", 1,
    async () => [oldLive],
    async () => { throw new Error("create must not be called when a pane is reusable"); },
    async (pane) => { reuseCalls++; assert.deepEqual(pane, oldLive); return reusedLive; },
  );
  assert.equal(reuseCalls, 1, "the reuse callback actually runs the new command into the pane");
  assert.deepEqual(result, reusedLive, "the new, hosted surface is returned, not the stale one");
  const rows = store.paneRows("cmux");
  assert.equal(rows.length, 1, "the stale ref row is replaced, not duplicated");
  assert.deepEqual(rows[0]!.ref, reusedLive.ref);
  assert.equal(rows[0]!.run_id, "new");
  store.close();
});

test("Important 1: a reuse failure releases the claim instead of leaving it stuck on the dead run", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("old", 10));
  const oldLive = { ref: { pane: 1 }, screen: "workers", createdAt: 1 };
  await store.panes.claim("cmux", "old", 1, async () => [], async () => oldLive);
  store.insertRun(run("new"));
  await assert.rejects(
    store.panes.claim("cmux", "new", 1, async () => [oldLive], async () => { throw new Error("unreachable"); },
      async () => { throw new Error("reuse failed"); }),
    /reuse failed/,
  );
  assert.deepEqual(store.paneRows("cmux"), [], "the failed reuse leaves no stale claim behind");
  store.close();
});

test("S70: a pane created but then failing to label still releases the reservation", async () => {
  const store = openStore(dbPath());
  store.insertRun(run("r"));
  // The pane itself was split and started; only the final labelling step failed.
  const create = async (screen: string) => {
    void screen;
    throw Error("rename-surface: pane busy");
  };
  await assert.rejects(store.panes.claim("cmux", "r", 1, async () => [], create), /rename-surface: pane busy/);
  assert.deepEqual(store.paneRows("cmux"), []);
  // The pane is free for the next claim, not stuck reserved forever.
  const made = await store.panes.claim("cmux", "r", 1, async () => [], async (screen) => ({ ref: "ok", screen, createdAt: 1 }));
  assert.equal(made.ref, "ok");
  store.close();
});

test("v4 migration keeps the newest pane row when v3 has duplicate run attempts", () => {
  const path = dbPath();
  const db = new DatabaseSync(path);
  db.exec(migrations[0]!.sql);
  db.exec("PRAGMA user_version = 1");
  db.exec(migrations[1]!.sql);
  db.exec("PRAGMA user_version = 2");
  db.exec(migrations[2]!.sql);
  db.exec("PRAGMA user_version = 3");
  db.prepare("INSERT INTO runs (id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s, deadline_at, created_at, status) VALUES (?, 'w', 't', 'l', '{}', 'b', 'c', 'w', 1, 2, 1, 'running')").run("r");
  const insert = db.prepare("INSERT INTO panes (mux, ref, screen, run_id, n, claimed_at) VALUES ('cmux', ?, 'workers', 'r', 1, ?)");
  insert.run('"older"', 1);
  insert.run('"newer"', 2);
  db.close();
  const store = openStore(path);
  assert.deepEqual(store.paneRows("cmux").map((row) => row.ref), ["newer"]);
  store.close();
});
