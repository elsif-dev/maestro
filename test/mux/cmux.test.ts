import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cmuxMux } from "../../src/mux/cmux.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import { fakeCmux } from "../helpers/fake-cmux.ts";
import { openStore } from "../../src/store/sqlite.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "miestro-cmux-"));
  const fake = fakeCmux(join(dir, "bin"));
  const runtimeDir = join(dir, "runtime");
  mkdirSync(join(runtimeDir, "cmux-tui-" + process.getuid!()), { recursive: true });
  const socket = join(runtimeDir, "cmux-tui-" + process.getuid!(), "miestro.sock");
  writeFileSync(socket, "");
  const store = openStore(join(dir, "miestro.db"));
  const env = {
    PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    HOME: dir,
    TERM: "xterm",
    XDG_RUNTIME_DIR: runtimeDir,
  };
  const mux = cmuxMux({ env, store, session: "miestro" });
  const addRun = (id: string, n = 1) => {
    store.insertRun({
      id, role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir,
      timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending",
    });
    store.insertAttempt({
      run_id: id, n, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "cmux",
      log_path: join(dir, `${id}.${n}.jsonl`),
    });
  };
  return { dir, fake, store, env, mux, socket, addRun };
}

const SLEEP_ARGV = [process.execPath, "-e", "setTimeout(()=>{}, 10000)"];

test("host creates a workspace and a workers screen, returns a JSON pane ref", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: { A: "1" }, label: "role@tier: l" });
  assert.equal(typeof ref.workspace, "string");
  assert.equal(typeof ref.screen, "string");
  assert.equal(typeof ref.pane, "string");
  assert.equal(typeof ref.surface, "string");
  assert.equal(x.fake.state().workspaces.length, 1);
  const screens = x.fake.state().screens;
  assert.ok(screens.some((s) => s.name === "workers"));
});

test("alive is true while the surface runs, false when the pane closes", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  assert.equal(await x.mux.alive(ref), true);
  x.fake.closePane(ref.pane);
  assert.equal(await x.mux.alive(ref), false);
});

test("close reports closed then gone on a second call", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  assert.equal(await x.mux.close(ref), "closed");
  assert.equal(await x.mux.close(ref), "gone");
});

test("a second host on a different run reuses the workspace and adds a pane to the workers screen", async () => {
  const x = setup();
  x.addRun("r1");
  x.addRun("r2");
  const ref1: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" });
  const ref2: any = await x.mux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l2" });
  assert.equal(ref1.workspace, ref2.workspace);
  assert.notEqual(ref1.pane, ref2.pane);
  assert.equal(x.fake.state().workspaces.length, 1);
  const screens = x.fake.state().screens.filter((s) => s.name === "workers");
  assert.equal(screens.length, 1);
});

test("a 5th pane rolls over to a new workers-2 screen", async () => {
  const x = setup();
  const refs: any[] = [];
  for (let i = 0; i < 5; i++) {
    x.addRun(`r${i}`);
    refs.push(await x.mux.host({ runId: `r${i}`, n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: `l${i}` }));
  }
  const screenNames = refs.map((r) => {
    const screen = x.fake.state().screens.find((s) => s.id === r.screen);
    return screen?.name;
  });
  assert.equal(screenNames.filter((n) => n === "workers").length, 4);
  assert.equal(screenNames.filter((n) => n === "workers-2").length, 1);
});

test("alive throws MuxUnavailable, never false, when the transport is unreachable", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  x.fake.freeze();
  await assert.rejects(x.mux.alive(ref), MuxUnavailable);
});

test("a workspace key tombstoned by a closed workspace is rotated and a new workspace is created", async () => {
  const x = setup();
  x.addRun("r1");
  x.addRun("r2");
  const ref1: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" });
  // Close the workspace directly through the fake CLI, tombstoning its key.
  const { spawnSync } = await import("node:child_process");
  const call = (...args: string[]) => spawnSync(x.fake.bin, ["--socket", x.socket, "--json", ...args], { encoding: "utf8" });
  assert.equal(call("close-workspace", "--workspace", ref1.workspace).status, 0);
  const ref2: any = await x.mux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l2" });
  assert.notEqual(ref2.workspace, ref1.workspace);
  assert.equal(x.fake.state().workspaces.length, 1);
});

test("label renames the surface; errors are swallowed", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  await x.mux.label(ref, "new name");
  assert.equal(x.fake.state().surfaces[ref.surface].name, "new name");
  x.fake.freeze();
  await x.mux.label(ref, "ignored"); // does not throw
});
