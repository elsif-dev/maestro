import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fakeCmux } from "./fake-cmux.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fake-cmux-"));
  const fake = fakeCmux(dir);
  const socket = join(dir, "socket");
  writeFileSync(socket, "");
  const call = (...args: string[]) => spawnSync(fake.bin, ["--socket", socket, "--json", ...args], { encoding: "utf8", env: { ...process.env, CMUX_TUI_SOCKET: "leak-me", FAKE_CMUX_STATE: join(dir, "state.json") } });
  return { dir, fake, call, done: () => {
    try { for (const surface of Object.values(fake.state().surfaces)) process.kill(surface.pid, "SIGTERM"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  } };
}

function isGone(pid: number): boolean {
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

test("run validates UUID keys, creates workspace and spawns argv with a pid", () => {
  const x = setup();
  try {
    const invalid = x.call("run", "--new-workspace", "--key", "not-a-uuid", "--name", "miestro", "--cwd", x.dir, "--", process.execPath, "-e", "setTimeout(()=>{}, 1000)");
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /key/i);
    const result = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "miestro", "--cwd", x.dir, "--", process.execPath, "-e", "setTimeout(()=>{}, 10000)").stdout);
    assert.ok(result.pane && result.screen && result.surface && result.workspace);
    assert.ok(x.fake.state().panes[result.pane].pid > 0);
    assert.equal(x.fake.state().workspaces.length, 1);
  } finally { x.done(); }
});

test("layout and split create panes; closing the last pane removes its screen", () => {
  const x = setup();
  try {
    const created = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "miestro", "--cwd", x.dir, "--", "sleep", "10").stdout);
    const layout = JSON.stringify({ type: "split", dir: "right", ratio: 0.5, a: { type: "leaf", cwd: x.dir, command: ["sleep", "10"] }, b: { type: "leaf", cwd: x.dir, command: ["sleep", "10"] } });
    const applied = JSON.parse(x.call("apply-layout", "--workspace", created.workspace, "--name", "workers", "--layout", layout).stdout);
    assert.equal(applied.screen, x.fake.state().screens[1].id);
    assert.equal(applied.panes.length, 2);
    for (const pane of applied.panes) assert.ok(pane.pane && pane.surface);
    const split = JSON.parse(x.call("split", "--pane", applied.panes[0].pane, "--dir", "right").stdout);
    assert.ok(split.surface);
    assert.deepEqual(Object.keys(split), ["surface"]);
    assert.equal(x.fake.state().panes[applied.panes[0].pane].surface, applied.panes[0].surface);
    const surface = applied.panes[0].surface;
    assert.deepEqual(JSON.parse(x.call("close-surface", "--surface", surface).stdout), {});
    const panes = x.fake.state().panes;
    for (const pane of Object.values(panes)) x.call("close-surface", "--surface", pane.surface);
    assert.deepEqual(x.fake.state().screens, []);
  } finally { x.done(); }
});

test("run --pane adds a worker surface to the split pane; closing the shell surface keeps that pane", async () => {
  const x = setup();
  try {
    const root = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "w", "--cwd", x.dir, "--", "sleep", "10").stdout);
    const split = JSON.parse(x.call("split", "--pane", root.pane, "--dir", "right").stdout);
    const pane = Object.values(x.fake.state().panes).find((p) => p.surface === split.surface)!;
    const shellPid = x.fake.state().surfaces[split.surface].pid;
    const worker = JSON.parse(x.call("run", "--pane", pane.id, "--cwd", x.dir, "--name", "worker", "--", process.execPath, "-e", "setTimeout(()=>{}, 5000)").stdout);
    assert.equal(worker.pane, pane.id);
    assert.notEqual(worker.surface, split.surface);
    assert.equal(x.call("close-surface", "--surface", split.surface).status, 0);
    for (let i = 0; i < 50 && !isGone(shellPid); i++) await delay(20);
    assert.ok(isGone(shellPid), "closing a surface terminates its process");
    assert.equal(x.call("process-info", "--surface", worker.surface).status, 0);
    const state = x.fake.state();
    assert.ok(state.panes[pane.id]);
    assert.equal(state.panes[pane.id].surface, worker.surface);
    const listing = JSON.parse(x.call("list-workspaces").stdout);
    const listedPane = listing.workspaces.flatMap((workspace: any) => workspace.screens).flatMap((screen: any) => screen.panes).find((item: any) => item.id === pane.id);
    assert.equal(listedPane.surface, worker.surface);
  } finally { x.done(); }
});

test("close-surface sends SIGHUP to the surface child", async () => {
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

test("exited commands are reaped, and their last pane removes the screen", async () => {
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
