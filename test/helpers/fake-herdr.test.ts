import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fakeHerdr } from "./fake-herdr.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fake-herdr-"));
  const fake = fakeHerdr(dir);
  const env = { PATH: process.env.PATH ?? "", HOME: dir, HERDR_TEST: "retained" };
  const call = (...argv: string[]) => spawnSync(fake.bin, ["--session", "unit", ...argv], { encoding: "utf8", env });
  const json = (...argv: string[]) => {
    const result = call(...argv);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const done = () => {
    for (const p of fake.state().panes) if (p.pid) try { process.kill(p.pid, "SIGTERM"); } catch { /* exited */ }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, fake, call, json, done };
}

test("workspace, tab and split return herdr IDs, lists, and call log", () => {
  const x = setup(); try {
    const created = x.json("workspace", "create", "--label", "maestro", "--cwd", x.dir, "--no-focus");
    assert.equal(created.result.workspace.workspace_id, "w1");
    assert.equal(created.result.tab.tab_id, "w1:t1");
    assert.equal(created.result.tab.label, "1");
    assert.equal(created.result.root_pane.pane_id, "w1:p1");
    assert.match(created.result.root_pane.terminal_id, /^term_[0-9a-f]+$/);
    const tab = x.json("tab", "create", "--workspace", "w1", "--label", "workers", "--cwd", x.dir, "--no-focus");
    assert.equal(tab.result.tab.tab_id, "w1:t2");
    assert.equal(tab.result.root_pane.pane_id, "w1:p2");
    const split = x.json("pane", "split", "w1:p2", "--direction", "right", "--cwd", x.dir, "--no-focus");
    assert.equal(split.result.pane.pane_id, "w1:p3");
    assert.equal(split.result.pane.tab_id, "w1:t2");
    assert.equal(x.json("tab", "list").result.tabs.length, 2);
    assert.equal(x.json("pane", "list", "--workspace", "w1").result.panes.length, 3);
    assert.deepEqual(x.fake.calls()[0]?.argv, ["--session", "unit", "workspace", "create", "--label", "maestro", "--cwd", x.dir, "--no-focus"]);
    assert.equal(x.fake.calls()[0]?.env.HERDR_TEST, "retained");
    assert.equal(x.fake.state().nextId, 4);
  } finally { x.done(); }
});

test("worktree open returns herdr workspace shape and workspace close reports gone", () => {
  const x = setup(); try {
    const path = join(x.dir, "linked");
    const label = '-x: "y"';
    const opened = x.json("worktree", "open", "--path", path, "--cwd", x.dir, "--label", label, "--no-focus").result;
    assert.equal(opened.type, "worktree_opened");
    assert.equal(opened.already_open, false);
    assert.equal(opened.workspace.workspace_id, "w2");
    assert.equal(opened.workspace.label, label);
    assert.equal(opened.workspace.worktree.checkout_path, path);
    assert.equal(opened.tab.label, "1");
    assert.equal(opened.root_pane.workspace_id, "w2");
    assert.deepEqual(x.fake.state().worktreeOpens, [{ path, cwd: x.dir, label }]);
    assert.equal(x.json("worktree", "open", "--path", path, "--cwd", x.dir, "--label", "again", "--no-focus").result.already_open, true);
    assert.deepEqual(x.json("workspace", "close", "w2").result, { type: "ok" });
    const missing = x.call("workspace", "close", "w2");
    assert.equal(missing.status, 1);
    assert.deepEqual(JSON.parse(missing.stderr), { error: { code: "workspace_not_found", message: "workspace w2 not found" }, id: "cli:workspace:close" });
  } finally { x.done(); }
});

test("worktree workspace IDs stay unique after an earlier workspace closes", () => {
  const x = setup(); try {
    const open = (name: string) => x.json("worktree", "open", "--path", join(x.dir, name), "--cwd", x.dir, "--label", name, "--no-focus").result.workspace.workspace_id as string;
    const first = open("first");
    const second = open("second");
    assert.deepEqual([first, second], ["w2", "w3"]);
    assert.deepEqual(x.json("workspace", "close", first).result, { type: "ok" });
    const third = open("third");
    assert.equal(third, "w4");
    assert.deepEqual(x.fake.state().workspaces.map(w => w.id), ["w1", second, third]);
    assert.equal(x.json("workspace", "get", second).result.workspace.label, "second");
    assert.equal(x.json("workspace", "get", third).result.workspace.label, "third");
  } finally { x.done(); }
});

test("pane run spawns sh in pane cwd, records text, and prunes dead process", async () => {
  const x = setup(); try {
    const pane = x.json("workspace", "create", "--label", "maestro", "--cwd", x.dir, "--no-focus").result.root_pane.pane_id;
    const script = join(x.dir, "launch.sh"), output = join(x.dir, "cwd.txt");
    writeFileSync(script, `pwd > '${output}'\nsleep 0.2\n`);
    const command = `exec sh '${script}'`;
    assert.equal(x.call("pane", "run", pane, command).status, 0);
    assert.deepEqual(x.fake.state().panes.find(p => p.id === pane)?.typed, [command]);
    for (let i = 0; i < 50 && !existsSync(output); i++) await delay(20);
    assert.equal(readFileSync(output, "utf8").trim(), x.dir);
    for (let i = 0; i < 50 && x.json("pane", "list").result.panes.some((p: { pane_id: string }) => p.pane_id === pane); i++) await delay(20);
    assert.ok(!x.json("pane", "list").result.panes.some((p: { pane_id: string }) => p.pane_id === pane));
  } finally { x.done(); }
});

test("move keeps terminal; agent release requires matching source and agent", () => {
  const x = setup(); try {
    const pane = x.json("workspace", "create", "--label", "maestro", "--cwd", x.dir, "--no-focus").result.root_pane;
    const moved = x.fake.move(pane.pane_id);
    assert.notEqual(moved, pane.pane_id);
    assert.equal(x.json("pane", "get", moved).result.pane.terminal_id, pane.terminal_id);
    assert.equal(x.call("pane", "get", pane.pane_id).status, 1);
    const report = x.call("pane", "report-agent", moved, "--source", "maestro", "--agent", "claude", "--state", "working");
    assert.equal(report.status, 0); assert.equal(report.stdout, ""); assert.equal(report.stderr, "");
    assert.equal(x.json("agent", "list").result.agents[0].agent_status, "working");
    for (const [source, agent] of [["other", "claude"], ["maestro", "codex"]]) {
      const release = x.call("pane", "release-agent", moved, "--source", source!, "--agent", agent!);
      assert.equal(release.status, 0); assert.equal(release.stdout, "");
      assert.equal(x.json("agent", "list").result.agents.length, 1);
    }
    assert.equal(x.call("pane", "release-agent", moved, "--source", "maestro", "--agent", "claude").status, 0);
    assert.deepEqual(x.json("agent", "list").result.agents, []);
    assert.equal(x.call("pane", "report-agent", moved, "--source", "maestro", "--agent", "claude", "--state", "bogus").status, 1);
  } finally { x.done(); }
});

test("errors use stderr; notification success and freeze behavior", () => {
  const x = setup(); try {
    const missing = x.call("pane", "get", "nope");
    assert.equal(missing.status, 1); assert.equal(missing.stdout, "");
    assert.equal(JSON.parse(missing.stderr).error.code, "pane_not_found");
    const usage = x.call("notification", "show", "-x");
    assert.equal(usage.status, 2); assert.equal(usage.stdout, "");
    assert.deepEqual(x.json("notification", "show", "-x", "--body", "--y", "--sound", "request").result, { shown: false, reason: "disabled", type: "notification_show" });
    assert.deepEqual(x.fake.state().notifications, [{ title: "-x", body: "--y", sound: "request" }]);
    x.fake.freeze();
    const frozen = x.call("pane", "list");
    assert.equal(frozen.status, 1); assert.equal(frozen.stdout, "");
    assert.equal(JSON.parse(frozen.stderr).error.code, "server_not_running");
    assert.equal(x.fake.calls().length, 4);
  } finally { x.done(); }
});
