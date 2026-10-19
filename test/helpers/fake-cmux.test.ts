import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fakeCmux } from "./fake-cmux.ts";

function setup(opts: { retainDeadTabs?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-cmux-"));
  const fake = fakeCmux(dir, opts), socket = join(dir, "runtime", "cmux-tui-" + process.getuid!(), "miestro.sock");
  mkdirSync(join(dir, "runtime"));
  const env = { HOME: dir, PATH: process.env.PATH ?? "", TERM: "xterm", XDG_RUNTIME_DIR: join(dir, "runtime") };
  const call = (...args: string[]) => spawnSync(fake.bin, ["--socket", socket, "--json", ...args], { encoding: "utf8", env });
  const start = () => spawnSync(fake.bin, ["server", "ensure", "--session", "miestro"], { encoding: "utf8", env });
  const done = () => { for (const proc of Object.values(fake.state().procs)) if (proc.pid > 0) try { process.kill(proc.pid, "SIGTERM"); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); };
  return { dir, fake, socket, call, start, done };
}
const KEY = "123e4567-e89b-12d3-a456-426614174000";
const json = (v: ReturnType<ReturnType<typeof setup>["call"]>) => JSON.parse(v.stdout);

test("server ensure starts the socket with noun-first JSON commands", () => {
  const x = setup(); try {
    assert.equal(x.call("workspace", "list").status, 3);
    assert.equal(JSON.parse(x.call("workspace", "list").stderr).code, "server.unavailable");
    assert.equal(x.call("server", "ensure", "--socket", x.socket).status, 3);
    assert.equal(JSON.parse(x.call("server", "ensure", "--socket", x.socket).stderr).code, "server.unavailable");
    assert.equal(x.start().status, 0);
    assert.deepEqual(json(x.call("workspace", "list")), []);
    assert.equal(JSON.parse(x.call("ping").stderr).code, "usage.invalid");
  } finally { x.done(); }
});

test("workspace creation replays its opaque id even after close", () => {
  const x = setup(); try {
    x.start();
    assert.equal(JSON.parse(x.call("workspace", "create", "--name", "miestro", "--correlation-key", "bad").stderr).code, "usage.invalid");
    const create = () => json(x.call("workspace", "create", "--name", "miestro", "--correlation-key", KEY));
    const first = create();
    assert.match(first.value.workspace_id, /^ws_[0-9a-f]+$/);
    assert.match(first.value.screen_id, /^screen_[0-9a-f]+$/);
    assert.match(first.value.pane_id, /^pane_[0-9a-f]+$/);
    assert.match(first.value.tab_id, /^tab_[0-9a-f]+$/);
    assert.match(first.value.terminal_id, /^term_[0-9a-f]+$/);
    assert.equal(first.replayed, false);
    assert.deepEqual(create().value, first.value);
    assert.equal(x.call("workspace", first.value.workspace_id, "close").status, 0);
    assert.deepEqual(json(x.call("workspace", "list")), []);
    const replay = create();
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.value, first.value);
  } finally { x.done(); }
});


test("workspace --empty omits the initial shell terminal", () => {
  const x = setup(); try {
    x.start();
    const created = json(x.call("workspace", "create", "--name", "miestro", "--correlation-key", KEY, "--empty"));
    assert.deepEqual(created.value, { kind: "workspace", workspace_id: created.value.workspace_id });
    assert.deepEqual(json(x.call("workspace", created.value.workspace_id, "screen", "list")), []);
    assert.equal(x.fake.state().workspaces.length, 1);
    assert.deepEqual(json(x.call("tab", "list")), []);
  } finally { x.done(); }
});


test("screen create replays its correlation key; run and split require cwd", () => {
  const x = setup(); try {
    x.start();
    const ws = json(x.call("workspace", "create", "--empty", "--name", "miestro", "--correlation-key", KEY)).value.workspace_id;
    const key = "223e4567-e89b-12d3-a456-426614174000";
    const create = () => json(x.call("workspace", ws, "screen", "create", "--name", "workers", "--correlation-key", key));
    const first = create();
    assert.equal(first.replayed, false);
    assert.deepEqual(create(), { ...first, replayed: true });
    assert.equal(json(x.call("workspace", ws, "screen", "list")).length, 1);
    const noCwdRun = x.call("pane", first.value.pane_id, "run", "--name", "worker", "--", "sleep", "1");
    assert.equal(noCwdRun.status, 2);
    assert.equal(JSON.parse(noCwdRun.stderr).code, "usage.invalid");
    const noCwdSplit = x.call("pane", first.value.pane_id, "split", "--right");
    assert.equal(noCwdSplit.status, 2);
    assert.equal(JSON.parse(noCwdSplit.stderr).code, "usage.invalid");
  } finally { x.done(); }
});

test("screens, splits and run tabs expose layout and terminal lifecycle", async () => {
  const x = setup(); try {
    x.start();
    const ws = json(x.call("workspace", "create", "--name", "miestro", "--correlation-key", KEY)).value.workspace_id;
    const screen = json(x.call("workspace", ws, "screen", "create", "--name", "workers", "--correlation-key", KEY)).value;
    const split = json(x.call("pane", screen.pane_id, "split", "--right", "--cwd", x.dir)).value;
    const worker = json(x.call("pane", split.pane_id, "run", "--cwd", x.dir, "--name", "worker", "--", process.execPath, "-e", "setTimeout(()=>{},10000)")).value;
    assert.notEqual(worker.tab_id, split.tab_id);
    assert.equal(x.call("terminal", split.terminal_id, "close").status, 0);
    const list = json(x.call("workspace", ws, "screen", "list"));
    assert.equal(list.find((s: any) => s.name === "workers").layout.root.children.length, 2);
    assert.equal(json(x.call("tab", "list")).find((t: any) => t.id === worker.tab_id).content_id, worker.terminal_id);
    assert.equal(json(x.call("terminal", worker.terminal_id, "show")).running, true);
    assert.equal(x.call("tab", worker.tab_id, "rename", "--name", "new").status, 0);
    assert.equal(json(x.call("tab", "list")).find((t: any) => t.id === worker.tab_id).name, "new");
    assert.equal(x.call("terminal", worker.terminal_id, "close").status, 0);
    const missing = x.call("terminal", worker.terminal_id, "show");
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stderr).code, "selector.not_found");
  } finally { x.done(); }
});


test("terminal close sends SIGHUP to its worker", async () => {
  const x = setup(); try {
    x.start();
    const ws = json(x.call("workspace", "create", "--name", "miestro", "--correlation-key", KEY)).value.workspace_id;
    const screen = json(x.call("workspace", ws, "screen", "create", "--name", "workers", "--correlation-key", KEY)).value;
    const ready = join(x.dir, "ready"), marker = join(x.dir, "hup");
    const command = `process.on('SIGHUP',()=>{require('fs').writeFileSync(${JSON.stringify(marker)},'yes');process.exit(0)});require('fs').writeFileSync(${JSON.stringify(ready)},'yes');setInterval(()=>{},1000)`;
    const worker = json(x.call("pane", screen.pane_id, "run", "--cwd", x.dir, "--name", "worker", "--", process.execPath, "-e", command)).value;
    for (let i = 0; i < 50 && !existsSync(ready); i++) await delay(20);
    assert.ok(existsSync(ready));
    assert.equal(x.call("terminal", worker.terminal_id, "close").status, 0);
    for (let i = 0; i < 50 && !existsSync(marker); i++) await delay(20);
    assert.equal(readFileSync(marker, "utf8"), "yes");
  } finally { x.done(); }
});

test("exited commands remove terminal and tab by default, or report exited when retained", async () => {
  for (const retainDeadTabs of [false, true]) {
    const x = setup({ retainDeadTabs }); try {
      x.start();
      const ws = json(x.call("workspace", "create", "--name", "miestro", "--correlation-key", KEY)).value.workspace_id;
      const screen = json(x.call("workspace", ws, "screen", "create", "--name", "workers", "--correlation-key", KEY)).value;
      const worker = json(x.call("pane", screen.pane_id, "run", "--cwd", x.dir, "--name", "short", "--", process.execPath, "-e", "setTimeout(()=>{},100)")).value;
      for (let i = 0; i < 60 && x.fake.state().procs[worker.terminal_id] && !x.fake.state().procs[worker.terminal_id]!.dead; i++) { x.call("tab", "list"); await delay(20); }
      const result = x.call("terminal", worker.terminal_id, "show");
      if (retainDeadTabs) assert.equal(json(result).lifecycle, "exited");
      else { assert.equal(result.status, 1); assert.ok(!json(x.call("tab", "list")).some((t: any) => t.id === worker.tab_id)); }
    } finally { x.done(); }
  }
});
