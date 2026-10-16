import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fakeCmux } from "./fake-cmux.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fake-cmux-"));
  const fake = fakeCmux(dir);
  const socket = join(dir, "socket");
  writeFileSync(socket, "");
  const call = (...args: string[]) => spawnSync(fake.bin, ["--socket", socket, "--json", ...args], { encoding: "utf8", env: { ...process.env, CMUX_TUI_SOCKET: "leak-me", FAKE_CMUX_STATE: join(dir, "state.json") } });
  return { dir, fake, call, done: () => rmSync(dir, { recursive: true, force: true }) };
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
    const result = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "miestro", "--cwd", x.dir, "--", process.execPath, "-e", "setTimeout(()=>{}, 1000)").stdout);
    assert.ok(result.pane && result.screen && result.surface && result.workspace);
    assert.ok(x.fake.state().panes[result.pane].pid > 0);
    assert.equal(x.fake.state().workspaces.length, 1);
  } finally { x.done(); }
});

test("layout and split create panes; closing the last pane removes its screen", () => {
  const x = setup();
  try {
    const created = JSON.parse(x.call("run", "--new-workspace", "--key", "123e4567-e89b-12d3-a456-426614174000", "--name", "miestro", "--cwd", x.dir, "--", "true").stdout);
    const layout = JSON.stringify({ type: "split", dir: "right", ratio: 0.5, a: { type: "leaf", cwd: x.dir, command: ["true"] }, b: { type: "leaf", cwd: x.dir, command: ["true"] } });
    const applied = JSON.parse(x.call("apply-layout", "--workspace", created.workspace, "--name", "workers", "--layout", layout).stdout);
    assert.equal(applied.panes.length, 2);
    assert.ok(JSON.parse(x.call("split", "--pane", applied.panes[0].pane, "--dir", "right").stdout).surface);
    const surface = applied.panes[0].surface;
    assert.equal(x.call("close-surface", "--surface", surface).status, 0);
    const panes = x.fake.state().panes;
    for (const pane of Object.values(panes)) x.call("close-surface", "--surface", pane.surface);
    assert.deepEqual(x.fake.state().screens, []);
  } finally { x.done(); }
});

test("workspace key tombstones, unknown surfaces, frozen/no-socket transport and surface operations", () => {
  const x = setup();
  try {
    const key = "123e4567-e89b-12d3-a456-426614174000";
    const created = JSON.parse(x.call("run", "--new-workspace", "--key", key, "--name", "w", "--cwd", x.dir, "--", "true").stdout);
    assert.deepEqual(JSON.parse(x.call("list-workspaces").stdout).workspaces.length, 1);
    assert.ok(JSON.parse(x.call("process-info", "--surface", created.surface).stdout).pid);
    assert.equal(x.call("rename-surface", "--surface", created.surface, "--name", "renamed").status, 0);
    assert.equal(x.call("notify", "--title", "t", "--body", "b", "--level", "info", "--surface", created.surface).status, 0);
    assert.equal(x.call("close-workspace", "--workspace", created.workspace).status, 0);
    assert.equal(x.call("run", "--new-workspace", "--key", key, "--name", "w", "--cwd", x.dir, "--", "true").status, 1);
    const missing = x.call("process-info", "--surface", "999");
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /unknown surface 999/);
    x.fake.freeze();
    assert.equal(x.call("ping").status, 3);
    assert.equal(spawnSync(x.fake.bin, ["--socket", join(x.dir, "missing"), "--json", "ping"], { encoding: "utf8" }).status, 3);
  } finally { x.done(); }
});
