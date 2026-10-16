import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noneMux } from "../../src/mux/none.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { until } from "../helpers/project.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "miestro-none-"));
  const store = openStore(join(dir, "miestro.db"));
  store.insertRun({
    id: "r1", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir,
    timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending",
  });
  store.insertAttempt({
    run_id: "r1", n: 1, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "none",
    launched_at: Date.now(), log_path: join(dir, "r1.1.jsonl"),
  });
  return { dir, store, mux: noneMux({ runsDir: dir, store }) };
}

// Prints its pid, then its session id and process group (fields 6 and 5 of /proc/self/stat).
const PROBE = `const f = require("fs").readFileSync("/proc/self/stat", "utf8").split(")").pop().trim().split(" ");
console.log(JSON.stringify({ pid: process.pid, pgid: Number(f[2]), sid: Number(f[3]), cwd: process.cwd(), env: process.env }));
setTimeout(() => {}, Number(process.argv[1] || 0));`;

test("S74: host starts the runner in its own session (setsid), output to the view log", async () => {
  const { dir, mux } = setup();
  const ref = (await mux.host({
    runId: "r1", n: 1, argv: [process.execPath, "-e", PROBE], cwd: dir, env: { ONLY: "this" }, label: "x@t: l",
  })) as { pid: number };
  const view = join(dir, "r1.1.view.log");
  const line = await until(() => readFileSync(view, "utf8").trim());
  const seen = JSON.parse(line);
  assert.equal(seen.pid, ref.pid);
  assert.equal(seen.sid, seen.pid, "a session leader");
  assert.equal(seen.pgid, seen.pid);
  assert.notEqual(seen.sid, Number(readFileSync("/proc/self/stat", "utf8").split(")").pop()!.trim().split(" ")[3]));
  assert.equal(seen.cwd, dir);
  assert.equal(seen.env.ONLY, "this");
  assert.equal(seen.env.HOME, undefined);
});

test("S74: alive reflects the store: true until the exit is recorded", async () => {
  const { dir, store, mux } = setup();
  const ref = (await mux.host({
    runId: "r1", n: 1, argv: [process.execPath, "-e", PROBE, "5000"], cwd: dir, env: {}, label: "",
  })) as { pid: number };
  assert.equal(await mux.alive(ref), true);
  store.casAttempt("r1", 1, { exit_code: undefined }, { exit_code: 0, ended_at: Date.now() });
  assert.equal(await mux.alive(ref), false);
  assert.equal(await mux.close(ref), "closed");
  await until(() => {
    try { process.kill(ref.pid, 0); return false; } catch { return true; }
  });
  assert.equal(await mux.close(ref), "gone");
});

test("alive is false when the runner died without recording an exit", async () => {
  const { dir, mux } = setup();
  const ref = (await mux.host({ runId: "r1", n: 1, argv: [process.execPath, "-e", ""], cwd: dir, env: {}, label: "" })) as { pid: number };
  await until(() => {
    try { process.kill(ref.pid, 0); return false; } catch { return true; }
  });
  assert.equal(await mux.alive(ref), false);
  assert.equal(await mux.close(ref), "gone");
});

test("alive is false for an attempt the store does not know", async () => {
  const { mux } = setup();
  assert.equal(await mux.alive({ runId: "nope", n: 1, pid: process.pid, start: 0 }), false);
});

test("host rejects when the runner cannot be spawned", async () => {
  const { dir, mux } = setup();
  await assert.rejects(mux.host({ runId: "r1", n: 1, argv: [join(dir, "missing")], cwd: dir, env: {}, label: "" }));
});
