import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run } from "../../src/store/store.ts";

function dbPath(): string { return join(mkdtempSync(join(tmpdir(), "miestro-panes-")), "db.sqlite"); }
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
  const second = await store.panes.claim("cmux", "new", 1, async () => [live], async () => { creates++; throw Error(); });
  assert.deepEqual(second, live);
  assert.equal(creates, 1);
  store.panes.release("cmux", live.ref);
  const made = await store.panes.claim("cmux", "new", 1, async () => [], async (screen) => ({ ref: 2, screen, createdAt: 4 }));
  assert.equal(made.ref, 2);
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
  store.close();
});

test("five concurrent processes claim five distinct panes", async () => {
  const path = dbPath();
  const storeUrl = new URL("../../src/store/sqlite.ts", import.meta.url).href;
  const script = `
    import { openStore } from ${JSON.stringify(storeUrl)};
    const s = openStore(process.argv[1]);
    const id = process.argv[2];
    s.insertRun({id, role:"w", requested_tier:"t", label:id, tags:{}, brief_path:"b", checkout:"c", cwd:"w", timeout_s:1, deadline_at:2, created_at:1, status:"running"});
    const pane = await s.panes.claim("cmux", id, 1, async () => [], async (screen) => ({ref:id,screen,createdAt:Date.now()}));
    process.stdout.write(JSON.stringify(pane)); s.close();
  `;
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, path, `r${i}`]);
    let out = "", err = "";
    child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d);
    child.on("close", (code) => resolve({ code, out, err }));
  })));
  for (const result of results) assert.equal(result.code, 0, result.err);
  assert.equal(new Set(results.map((result) => JSON.parse(result.out).ref)).size, 5);
});
