import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fakeCmux } from "./fake-cmux.ts";

/** A scrubbed child env: a temp XDG_RUNTIME_DIR and a PATH without ~/.local/bin, so the fake never inherits the test runner's real session state. */
function scrubbedEnv(dir: string): Record<string, string> {
  const runtimeDir = join(dir, "xdg-runtime");
  mkdirSync(runtimeDir, { recursive: true });
  const path = (process.env.PATH ?? "")
    .split(":")
    .filter((p) => p && !p.includes(".local/bin"))
    .join(":");
  return { HOME: dir, PATH: path, TERM: "xterm", XDG_RUNTIME_DIR: runtimeDir };
}

function setup(opts: { retainDeadTabs?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-cmux-"));
  const fake = fakeCmux(dir, opts);
  const socket = join(dir, "socket");
  writeFileSync(socket, "");
  const env = scrubbedEnv(dir);
  const call = (...args: string[]) => spawnSync(fake.bin, ["--socket", socket, "--json", ...args], { encoding: "utf8", env: { ...env, CMUX_TUI_SOCKET: "leak-me" } });
  return { dir, fake, call, done: () => {
    try {
      for (const proc of Object.values(fake.state().procs)) if (proc.pid > 0) process.kill(proc.pid, "SIGTERM");
    } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  } };
}

function isGone(pid: number): boolean {
  if (pid <= 0) return true;
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(")").pop()!.trim().split(" ")[0] === "Z"; }
  catch { return true; }
}

test("fake cmux ping and identify return observed JSON and log argv/env", () => {
  const x = setup();
  try {
    assert.deepEqual(JSON.parse(x.call("ping").stdout), {});
    assert.equal(JSON.parse(x.call("identify").stdout).protocol, 9);
    const logs = readFileSync(join(x.dir, "state.json.calls"), "utf8").trim().split("\n").map((s) => JSON.parse(s));
    assert.equal(logs.length, 2);
    assert.deepEqual(logs[0].argv, ["--socket", join(x.dir, "socket"), "--json", "ping"]);
    assert.equal(logs[0].env.CMUX_TUI_SOCKET, "leak-me");
  } finally { x.done(); }
});

test("run validates UUID keys, creates workspace with numeric ids and spawns argv with a pid", () => {
  const x = setup();
  try {
    const invalid = x.call("run", "--new-workspace", "--key", "not-a-uuid", "--name", "miestro", "--cwd", x.dir, "--", process.execPath, "-e", "setTimeout(()=>{}, 1000)");
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /key/i);
    const result = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "miestro", "--cwd", x.dir, "--", process.execPath, "-e", "setTimeout(()=>{}, 10000)").stdout);
    assert.ok(result.pane && result.screen && result.surface && result.workspace);
    for (const v of [result.pane, result.screen, result.surface, result.workspace]) assert.equal(typeof v, "number");
    assert.ok(x.fake.state().procs[result.surface].pid > 0);
    assert.equal(x.fake.state().workspaces.length, 1);
  } finally { x.done(); }
});

test("layout and split create panes with a tabs array; closing the last tab removes its screen", () => {
  const x = setup();
  try {
    const created = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "miestro", "--cwd", x.dir, "--", "sleep", "10").stdout);
    const layout = JSON.stringify({ type: "split", dir: "right", ratio: 0.5, a: { type: "leaf", cwd: x.dir, command: ["sleep", "10"] }, b: { type: "leaf", cwd: x.dir, command: ["sleep", "10"] } });
    const applied = JSON.parse(x.call("apply-layout", "--workspace", created.workspace, "--name", "workers", "--layout", layout).stdout);
    assert.equal(applied.screen, x.fake.state().screens[1]!.id);
    assert.equal(applied.panes.length, 2);
    for (const pane of applied.panes) assert.ok(pane.pane && pane.surface);
    const split = JSON.parse(x.call("split", "--pane", applied.panes[0].pane, "--dir", "right").stdout);
    assert.ok(split.surface);
    assert.deepEqual(Object.keys(split), ["surface"]);
    const firstPane = x.fake.state().panes[applied.panes[0].pane]!;
    assert.equal(firstPane.tabs[firstPane.active_tab]!.surface, applied.panes[0].surface);
    assert.equal(firstPane.tabs[0]!.kind, "pty");
    assert.equal(firstPane.tabs[0]!.dead, false);
    const surface = applied.panes[0].surface;
    assert.deepEqual(JSON.parse(x.call("close-surface", "--surface", surface).stdout), {});
    const panes = x.fake.state().panes;
    for (const pane of Object.values(panes)) for (const tab of pane.tabs) x.call("close-surface", "--surface", tab.surface);
    assert.deepEqual(x.fake.state().screens, []);
  } finally { x.done(); }
});

test("run --pane adds a new tab to the split pane; closing the shell tab keeps that pane", async () => {
  const x = setup();
  try {
    const root = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "w", "--cwd", x.dir, "--", "sleep", "10").stdout);
    const split = JSON.parse(x.call("split", "--pane", root.pane, "--dir", "right").stdout);
    const pane = Object.values(x.fake.state().panes).find((p) => p.tabs.some((t) => t.surface === split.surface))!;
    const shellPid = x.fake.state().procs[split.surface]!.pid;
    const worker = JSON.parse(x.call("run", "--pane", String(pane.id), "--cwd", x.dir, "--name", "worker", "--", process.execPath, "-e", "setTimeout(()=>{}, 5000)").stdout);
    assert.equal(worker.pane, pane.id);
    assert.notEqual(worker.surface, split.surface);
    assert.equal(x.call("close-surface", "--surface", split.surface).status, 0);
    for (let i = 0; i < 50 && !isGone(shellPid); i++) await delay(20);
    assert.ok(isGone(shellPid), "closing a surface terminates its process");
    assert.equal(x.call("process-info", "--surface", worker.surface).status, 0);
    const state = x.fake.state();
    assert.ok(state.panes[pane.id]);
    assert.equal(state.panes[pane.id]!.tabs.at(-1)!.surface, worker.surface);
    const listing = JSON.parse(x.call("list-workspaces").stdout);
    const listedPane = listing.workspaces.flatMap((workspace: any) => workspace.screens).flatMap((screen: any) => screen.panes).find((item: any) => item.id === pane.id);
    assert.equal(listedPane.tabs[listedPane.active_tab].surface, worker.surface);
    assert.equal(listedPane.tabs[listedPane.active_tab].surface, state.panes[pane.id]!.tabs.at(-1)!.surface);
  } finally { x.done(); }
});

test("close-surface sends SIGHUP to the tab's child", async () => {
  const x = setup();
  try {
    const marker = join(x.dir, "hup-received");
    const ready = join(x.dir, "sighup-ready");
    const result = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "w", "--cwd", x.dir, "--", process.execPath, "-e", `process.on('SIGHUP',()=>{require('fs').writeFileSync(${JSON.stringify(marker)},'hup');process.exit(0)});require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`).stdout);
    for (let i = 0; i < 50 && !existsSync(ready); i++) await delay(20);
    assert.ok(existsSync(ready), "child installs SIGHUP handler before we close the surface");
    assert.equal(x.call("close-surface", "--surface", result.surface).status, 0);
    for (let i = 0; i < 50 && !isGone(result.pid); i++) await delay(20);
    assert.ok(isGone(result.pid));
    assert.equal(readFileSync(marker, "utf8"), "hup");
  } finally { x.done(); }
});

test("exited commands are reaped, and their last tab removes the pane and screen", async () => {
  const x = setup();
  try {
    const root = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "w", "--cwd", x.dir, "--", process.execPath, "-e", "setTimeout(()=>{}, 100)").stdout);
    for (let i = 0; i < 50 && x.fake.state().panes[root.pane]; i++) await delay(20);
    assert.equal(x.fake.state().panes[root.pane], undefined);
    assert.deepEqual(x.fake.state().screens, []);
    const info = x.call("process-info", "--surface", root.surface);
    assert.equal(info.status, 1);
    assert.match(info.stderr, new RegExp(`unknown surface ${root.surface}`));
  } finally { x.done(); }
});

test("retainDeadTabs: an exited command's tab stays with dead:true, and process-info still answers with its stale pid", async () => {
  const x = setup({ retainDeadTabs: true });
  try {
    const root = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "w", "--cwd", x.dir, "--", process.execPath, "-e", "setTimeout(()=>{}, 100)").stdout);
    for (let i = 0; i < 50 && !x.fake.state().panes[root.pane]!.tabs[0]!.dead; i++) await delay(20);
    const state = x.fake.state();
    const pane = state.panes[root.pane]!;
    assert.equal(pane.tabs.length, 1, "the dead tab is retained, not removed");
    assert.equal(pane.tabs[0]!.dead, true);
    assert.ok(state.screens.some((s) => s.id === pane._screen), "the screen is retained along with the dead-tab pane");
    const info = x.call("process-info", "--surface", root.surface);
    assert.equal(info.status, 0, "process-info still answers 0 for a retained dead tab");
    assert.equal(JSON.parse(info.stdout).pid, root.pid, "the stale pid is reported unchanged");
  } finally { x.done(); }
});

test("workspace key tombstones, unknown surfaces, frozen/no-socket transport and surface operations", () => {
  const x = setup();
  try {
    const key = "123e4567-e89b-12d3-a456-426614174000";
    const created = JSON.parse(x.call("run", "--new-workspace", "--key", key, "--name", "w", "--cwd", x.dir, "--", "sleep", "10").stdout);
    const listing = JSON.parse(x.call("list-workspaces").stdout);
    assert.equal(listing.workspaces.length, 1);
    assert.equal(listing.workspaces[0].id, created.workspace);
    const processInfo = JSON.parse(x.call("process-info", "--surface", created.surface).stdout);
    assert.deepEqual(Object.keys(processInfo).sort(), ["command", "cwd", "pid"]);
    assert.ok(processInfo.pid);
    assert.deepEqual(JSON.parse(x.call("rename-surface", "--surface", created.surface, "--name", "renamed").stdout), {});
    assert.ok(JSON.parse(x.call("notify", "--title", "t", "--body", "b", "--level", "info", "--surface", created.surface).stdout).notification);
    assert.deepEqual(JSON.parse(x.call("close-workspace", "--workspace", created.workspace).stdout), {});
    const secondClose = x.call("close-workspace", "--workspace", created.workspace);
    assert.equal(secondClose.status, 1);
    assert.match(secondClose.stderr, /unknown workspace/);
    assert.equal(x.call("run", "--new-workspace", "--key", key, "--name", "w", "--cwd", x.dir, "--", "true").status, 1);
    const missing = x.call("process-info", "--surface", "999");
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /unknown surface 999/);
    x.fake.freeze();
    assert.equal(x.call("ping").status, 3);
    assert.equal(spawnSync(x.fake.bin, ["--socket", join(x.dir, "missing"), "--json", "ping"], { encoding: "utf8" }).status, 3);
  } finally { x.done(); }
});
