import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { herdrMux, shQuote, type HerdrRef } from "../../src/mux/herdr.ts";
import { claudeConfigDir } from "../../src/config/home.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
import { muxFor } from "../../src/mux/select.ts";
import { cmuxMux } from "../../src/mux/cmux.ts";
import { noneMux } from "../../src/mux/none.ts";
import { tempDir } from "../helpers/tmp.ts";

function setup(extraEnv: Record<string, string> = {}, runsDir?: string, muxOptions: { sleep?: (ms: number) => Promise<void>; readProcStat?: (path: string) => string; now?: () => number; restartWaitMs?: number } = {}) {
  const dir = tempDir("maestro-herdr-");
  const fake = fakeHerdr(join(dir, "bin"));
  const store = openStore(join(dir, "maestro.db"));
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: dir, ...extraEnv };
  const mux = herdrMux({ env, store, runsDir: runsDir ?? dir, bin: fake.bin, ...muxOptions });
  const call = (...args: string[]) => spawnSync(fake.bin, args, { encoding: "utf8", env });
  const addRun = (id: string, n = 1) => {
    store.insertRun({ id, role: "x", requested_tier: "t", label: id, tags: {}, brief_path: "b", checkout: dir, cwd: dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending" });
    store.insertAttempt({ run_id: id, n, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "herdr", log_path: join(dir, `${id}.${n}.jsonl`) });
  };
  return { dir, fake, store, env, mux, call, addRun };
}
async function legacyFind(mux: { findController?: (o: { cwd: string; label: string }) => Promise<any> }, cwd: string) {
  const result = await mux.findController!({ cwd, label: "merge-queue" });
  return result && typeof result === "object" && "state" in result ? result.state === "live" ? result.ref : undefined : result;
}
const SLEEP = [process.execPath, "-e", "setTimeout(()=>{},30000)"];
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/herdr/${name}-list.json`, import.meta.url), "utf8"));

test("real herdr list fixtures preserve their response envelopes", () => {
  const x = setup();
  assert.equal(x.call("workspace", "create", "--label", "main", "--cwd", x.dir, "--no-focus").status, 0);
  const keys = (value: object) => Object.keys(value).sort();
  for (const name of ["session", "workspace", "pane", "tab"]) {
    const response = x.call(name, "list", ...(name === "session" ? ["--json"] : []));
    assert.equal(response.status, 0, response.stderr);
    const actual = JSON.parse(response.stdout);
    const captured = fixture(name);
    assert.deepEqual(keys(actual), keys(captured), name);
    if (name === "session") {
      assert.deepEqual(captured.sessions.map((row: { name: string }) => row.name), ["default", "fixture"]);
      for (const row of [...actual.sessions, ...captured.sessions]) assert.deepEqual(keys(row), keys(captured.sessions[0]), name);
    } else {
      assert.deepEqual(keys(actual.result), keys(captured.result), name);
      const rowName = `${name}s`;
      for (const row of [...actual.result[rowName], ...captured.result[rowName]]) {
        assert.deepEqual(keys(row), keys(captured.result[rowName][0]), name);
        if (name === "workspace") assert.deepEqual(keys(row.worktree), keys(captured.result.workspaces[0].worktree), "worktree");
        if (name === "pane") assert.deepEqual(keys(row.scroll), keys(captured.result.panes[0].scroll), "scroll");
      }
    }
  }
});

test("muxFor selects herdr", () => {
  const x = setup();
  assert.equal(muxFor("herdr", { env: x.env, store: x.store, runsDir: x.dir }).name, "herdr");
});

test("Herdr exposes controller process identity and same-slot replacement operations", async (t) => {
  const x = setup();
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  assert.equal(typeof x.mux.controllerState, "function");
  assert.equal(typeof x.mux.paneProcessInfo, "function");
  assert.equal(typeof x.mux.replaceController, "function");
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  const processInfo = await x.mux.paneProcessInfo!(old);
  assert.ok(Number.isInteger(processInfo.pid));
  const replacement = await x.mux.replaceController!(old, { cwd: x.dir, sessionId: "session-1", env: {} });
  assert.equal(replacement.pane.workspace, old.workspace);
  assert.equal(replacement.pane.tab, old.tab);
  assert.notEqual(replacement.pane.pane, old.pane);
});

test("controller reads parse real Herdr state, Claude session ID, and process start", async (t) => {
  const x = setup({}, undefined, { readProcStat: () => "42 (claude (test)) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 98765" });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  assert.equal(x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle").status, 0);
  assert.equal(await x.mux.controllerState!(old), "idle");
  assert.deepEqual(await x.mux.paneProcessInfo!(old), { pid: x.fake.state().panes[0]?.pid, procStart: "98765", agentSessionId: "fake-session-id" });
  assert.equal(x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "working").status, 0);
  assert.equal(await x.mux.controllerState!(old), "working");
  assert.equal(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/custom/claude", HOME: "/home/test" }), "/custom/claude");
  assert.equal(claudeConfigDir({ HOME: "/home/test" }), "/home/test/.claude");
  assert.equal(claudeConfigDir({}), undefined);
});

test("process info resolves the Claude child of a kickoff or reboot-restored pane shell (#221)", async (t) => {
  const stats: string[] = [];
  const x = setup({}, undefined, { readProcStat: (path) => { stats.push(path); return `${path.split("/")[2]} (x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 start-${path.split("/")[2]}`; } });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  const shell = x.fake.state().panes[0]!.pid!;
  x.fake.setForeground(old.pane, 4242, [
    { pid: 4242, name: "claude", argv: ["/home/u/.local/bin/claude", "--resume", "fake-session-id"] },
    { pid: 4300, name: "node-MainThread", argv: ["node", "/usr/bin/maestro", "mcp"] },
  ]);
  assert.equal(x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle").status, 0);
  assert.deepEqual(await x.mux.paneProcessInfo!(old), { pid: 4242, procStart: "start-4242", agentSessionId: "fake-session-id" });
  assert.notEqual(shell, 4242);
  assert.ok(stats.includes("/proc/4242/stat"));
});

test("process info keeps the pane process when Claude is the pane's direct process", async (t) => {
  const x = setup({}, undefined, { readProcStat: () => "1 (x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 direct" });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  const shell = x.fake.state().panes[0]!.pid!;
  x.fake.setForeground(old.pane, shell, [{ pid: shell, name: "claude", argv: ["claude", "fix it"] }]);
  assert.equal((await x.mux.paneProcessInfo!(old))?.pid, shell);
});

test("process info ignores a Claude process that does not lead the pane's foreground group", async (t) => {
  const x = setup({}, undefined, { readProcStat: () => "1 (x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 s" });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  const shell = x.fake.state().panes[0]!.pid!;
  x.fake.setForeground(old.pane, 5000, [
    { pid: 5000, name: "sh", argv: ["sh", "wrapper.sh"] },
    { pid: 5001, name: "claude", argv: ["claude", "-p", "other"] },
  ]);
  assert.equal((await x.mux.paneProcessInfo!(old))?.pid, shell);
});

test("replacement of a shell-hosted Claude child waits for the child, not the shell, to exit (#221)", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 2_000, readProcStat: (path) => `1 (x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 ${path}` });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.fake.setForeground(old.pane, 4242, [{ pid: 4242, name: "claude", argv: ["claude", "--resume", "resume-child"] }]);
  assert.equal(x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle").status, 0);
  const replacement = await x.mux.replaceController!(old, { cwd: x.dir, sessionId: "fake-session-id", env: {} });
  assert.equal(replacement.pane.tab, old.tab);
  assert.equal(x.fake.state().panes.some(p => p.id === old.pane), false);
});

test("unknown Herdr agent status stays unknown", async () => {
  const x = setup();
  const ref = await host(x, "unknown-state") as HerdrRef;
  assert.equal(await x.mux.controllerState!(ref), "unknown");
});

test("done Herdr agent status is idle and permits controller replacement", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  assert.equal(x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "done").status, 0);
  assert.equal(await x.mux.controllerState!(old), "idle");
  const replacement = await x.mux.replaceController!(old, { cwd: x.dir, sessionId: "resume-done", env: {} });
  assert.equal(replacement.pane.workspace, old.workspace);
  assert.equal(replacement.pane.tab, old.tab);
  assert.notEqual(replacement.pane.pane, old.pane);
});

test("unknown Herdr agent status refuses controller replacement", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  assert.equal(x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "unknown").status, 0);
  await assert.rejects(x.mux.replaceController!(old, { cwd: x.dir, sessionId: "resume-unknown", env: {} }), /not idle/);
  assert.deepEqual(x.fake.state().panes.map(p => p.id), [old.pane]);
});

test("replacement split failure leaves the old controller untouched", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  x.fake.failSplitOnce();
  await assert.rejects(x.mux.replaceController!(old, { cwd: x.dir, sessionId: "resume-1", env: {} }));
  assert.equal(x.fake.state().panes.some(p => p.id === old.pane), true);
  assert.equal(x.fake.state().panes.find(p => p.id === old.pane)?.typed.some(text => text === "/exit"), false);
});

test("replacement closes its empty pane when the old Claude does not exit", async (t) => {
  let elapsed = 0;
  const x = setup({}, undefined, { now: () => elapsed, sleep: async (ms) => { elapsed += ms; }, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  x.fake.keepControllerOnExit(true);
  await assert.rejects(x.mux.replaceController!(old, { cwd: x.dir, sessionId: "resume-1", env: {} }), /old controller did not exit/);
  assert.deepEqual(x.fake.state().panes.map(p => p.id), [old.pane]);
  assert.deepEqual(x.fake.state().panes.find(p => p.id === old.pane)?.typed.slice(-2), ["/exit", "Enter"]);
});

test("replacement aborts before exiting the old pane when the final check rejects", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  await assert.rejects(x.mux.replaceController!(old, { cwd: x.dir, sessionId: "resume-1", env: {}, beforeExit: async () => "busy" }), /busy/);
  assert.deepEqual(x.fake.state().panes.map(p => p.id), [old.pane]);
  const calls = x.fake.calls().map(c => c.argv);
  assert.ok(calls.some(argv => argv[0] === "pane" && argv[1] === "close" && argv[2] === `${old.workspace}:p2`));
  assert.equal(calls.some(argv => argv[0] === "pane" && argv[1] === "send-text" && argv[3] === "/exit"), false);
});

test("replacement does not accept a Claude agent reporting a different session ID", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  const requestedId = "expected' '--resume' 'other";
  await assert.rejects(
    x.mux.replaceController!(old, { cwd: x.dir, sessionId: requestedId, env: {} }),
    new RegExp(`old controller exited.*cd ${x.dir} && claude --resume ${requestedId}`),
  );
  const replacement = x.fake.state().panes.find(p => p.id !== old.pane);
  assert.equal(x.fake.state().agents[replacement!.terminal]?.agent, "claude");
  assert.notEqual(x.fake.state().agents[replacement!.terminal]?.sessionId, requestedId);
});

test("exit poll errors close the replacement pane before rethrowing", async (t) => {
  let freezeHerdr = () => {};
  const x = setup({}, undefined, { sleep: async () => freezeHerdr(), restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  x.fake.keepControllerOnExit(true);
  freezeHerdr = () => x.fake.freeze();
  await assert.rejects(x.mux.replaceController!(old, { cwd: x.dir, sessionId: "resume-1", env: {} }));
  const splitPane = `${old.workspace}:p2`;
  assert.ok(x.fake.calls().some(call => call.argv[0] === "pane" && call.argv[1] === "close" && call.argv[2] === splitPane));
});

test("a replacement without the resumed session reports a manual recovery command", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  await assert.rejects(
    x.mux.replaceController!(old, { cwd: x.dir, sessionId: "", env: {} }),
    new RegExp(`old controller exited.*manual recovery: cd ${x.dir} && claude --resume`),
  );
});

test("replacement resumes in the same workspace and tab after old pane exits", async (t) => {
  const x = setup({}, undefined, { sleep: async () => {}, restartWaitMs: 20 });
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "controller" }) as any;
  const old = await x.mux.startController!(workspace, { cwd: x.dir, argv: SLEEP, env: {}, label: "controller" }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  x.call("pane", "report-agent", old.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle");
  const result = await x.mux.replaceController!(old, { cwd: x.dir, sessionId: "resume-1", env: { TEST_RESTART: "yes" } });
  const pane = result.pane as HerdrRef;
  assert.equal(pane.workspace, old.workspace);
  assert.equal(pane.tab, old.tab);
  assert.notEqual(pane.pane, old.pane);
  assert.deepEqual(x.fake.state().panes.map(p => p.id), [pane.pane]);
  const calls = x.fake.calls().map(c => c.argv);
  assert.ok(calls.some(argv => argv[0] === "pane" && argv[1] === "send-text" && argv[3] === "/exit"));
  assert.ok(calls.some(argv => argv[0] === "pane" && argv[1] === "send-keys" && argv[3] === "Enter"));
  assert.ok(calls.some(argv => argv[0] === "pane" && argv[1] === "read" && argv[2] === pane.pane));
  const launch = x.fake.state().panes.find(p => p.id === pane.pane)?.typed[0] ?? "";
  assert.match(launch, /exec sh/);
  assert.equal((await x.mux.paneProcessInfo!(pane))?.agentSessionId, "resume-1");
});

test("worktree capability belongs only to herdr", () => {
  const x = setup();
  assert.equal(x.mux.capabilities.has("worktree"), true);
  for (const mux of [cmuxMux({ env: x.env, store: x.store }), noneMux({ runsDir: x.dir, store: x.store })]) {
    assert.equal(mux.capabilities.has("worktree"), false);
    assert.equal(mux.openWorktree, undefined);
  }
});

test("openWorktree passes path, cwd, label and --no-focus as argv", async () => {
  const x = setup({ HERDR_SESSION: "s1", HERDR_SOCKET_PATH: "hidden" });
  const path = join(x.dir, "linked");
  const label = '-x: "y"';
  const ref = await x.mux.openWorktree!({ path, mainCheckout: x.dir, label });
  assert.deepEqual(ref, { session: "s1", workspace: "w2", created: true, root: x.fake.state().panes.find(p => p.workspace === "w2")?.terminal });
  assert.deepEqual(x.fake.calls()[0]?.argv, ["--session", "s1", "worktree", "open", "--path", path, "--cwd", x.dir, "--label", label, "--no-focus"]);
  assert.ok(x.fake.calls().every(c => Object.keys(c.env).every(k => !k.startsWith("HERDR_"))));
});

test("openWorkspace identifies newly created workspaces", async () => {
  const x = setup();
  const first = await x.mux.openWorkspace!({ cwd: x.dir, label: "merge-queue" }) as { workspace: string; root: string; created: boolean };
  const second = await x.mux.openWorkspace!({ cwd: x.dir, label: "merge-queue" }) as { workspace: string; root: string; created: boolean };
  assert.notEqual(first.workspace, second.workspace);
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  assert.equal(first.root, x.fake.state().panes.find(p => p.workspace === first.workspace)?.terminal);
  assert.deepEqual(x.fake.calls().map(c => c.argv), [
    ["workspace", "list"],
    ["workspace", "create", "--label", "merge-queue", "--cwd", x.dir, "--no-focus"],
    ["workspace", "list"],
    ["workspace", "create", "--label", "merge-queue", "--cwd", x.dir, "--no-focus"],
  ]);
});

test("openWorkspace marks checkout reuse and restores its prior label", async () => {
  const x = setup();
  const existing = { workspace: "w1" };
  assert.equal(x.call("workspace", "create", "--label", "main", "--cwd", x.dir, "--no-focus").status, 0);
  x.fake.reuseWorkspaceFor(x.dir);
  const ref = await x.mux.openWorkspace!({ cwd: x.dir, label: "merge-queue" });
  assert.deepEqual(ref, { session: null, workspace: existing.workspace, created: false });
  assert.equal(x.fake.state().workspaces.find(w => w.id === existing.workspace)?.label, "main");
  assert.deepEqual(x.fake.calls().slice(-3).map(c => c.argv), [
    ["workspace", "list"],
    ["workspace", "create", "--label", "merge-queue", "--cwd", x.dir, "--no-focus"],
    ["workspace", "rename", existing.workspace, "main"],
  ]);
});

test("startController runs only in a new tab when openWorkspace reuses a checkout", async () => {
  const x = setup();
  const existing = { workspace: "w1" };
  assert.equal(x.call("workspace", "create", "--label", "main", "--cwd", x.dir, "--no-focus").status, 0);
  const original = x.fake.state().panes.find(p => p.workspace === existing.workspace)!;
  x.fake.reuseWorkspaceFor(x.dir);
  const ref = await x.mux.openWorkspace!({ cwd: x.dir, label: "merge-queue" });
  const pane = await x.mux.startController!(ref, { cwd: x.dir, argv: [process.execPath, "-e", ""], env: {}, label: "merge-queue" }) as HerdrRef;
  assert.notEqual(pane.pane, original.id);
  assert.equal(x.fake.state().tabs.find(t => t.id === pane.tab)?.label, "merge-queue");
  assert.equal(x.fake.state().panes.find(p => p.id === original.id)?.typed.length, 0);
  assert.deepEqual(x.fake.calls().findLast(c => c.argv[0] === "pane" && c.argv[1] === "run")?.argv.slice(0, 3), ["pane", "run", pane.pane]);
});

test("startController labels the root tab of a new workspace", async () => {
  const x = setup();
  const ref = await x.mux.openWorkspace!({ cwd: x.dir, label: "queue workspace" });
  const pane = await x.mux.startController!(ref, { cwd: x.dir, argv: [process.execPath, "-e", ""], env: {}, label: "merge-queue" }) as HerdrRef;
  assert.equal(x.fake.state().tabs.find(t => t.id === pane.tab)?.label, "merge-queue");
});

test("findController requires a labelled tab, agent, and matching cwd", async () => {
  const x = setup({ HERDR_SESSION: "s1" });
  const ref = await x.mux.openWorkspace!({ cwd: x.dir, label: "queue" }) as { workspace: string };
  const shell = x.call("--session", "s1", "tab", "create", "--workspace", ref.workspace, "--label", "merge-queue", "--cwd", x.dir, "--no-focus");
  assert.equal(shell.status, 0);
  assert.equal(await legacyFind(x.mux, x.dir), undefined);
  const other = x.call("--session", "s1", "tab", "create", "--workspace", ref.workspace, "--label", "merge-queue", "--cwd", join(x.dir, "other"), "--no-focus");
  const otherPane = JSON.parse(other.stdout).result.root_pane.pane_id as string;
  assert.equal(x.call("--session", "s1", "pane", "report-agent", otherPane, "--source", "maestro", "--agent", "claude", "--state", "working").status, 0);
  assert.equal(await legacyFind(x.mux, x.dir), undefined);
  const wrongLabel = x.fake.state().panes.find(p => p.workspace === ref.workspace)!;
  assert.equal(x.call("--session", "s1", "pane", "report-agent", wrongLabel.id, "--source", "maestro", "--agent", "claude", "--state", "working").status, 0);
  assert.equal(await legacyFind(x.mux, x.dir), undefined);
  const foundPane = JSON.parse(shell.stdout).result.root_pane.pane_id as string;
  assert.equal(x.call("--session", "s1", "pane", "report-agent", foundPane, "--source", "maestro", "--agent", "claude", "--state", "working").status, 0);
  assert.deepEqual(await legacyFind(x.mux, x.dir), {
    session: "s1", workspace: ref.workspace, tab: `${ref.workspace}:t2`, pane: foundPane,
    terminal: x.fake.state().panes.find(p => p.id === foundPane)?.terminal,
  });
});

test("findTab matches label and cwd in the workspace without requiring an agent", async () => {
  const x = setup();
  const ref = await x.mux.openWorkspace!({ cwd: x.dir, label: "serve" }) as { workspace: string };
  x.call("tab", "create", "--workspace", ref.workspace, "--label", "serve", "--cwd", x.dir, "--no-focus");
  const findTab = (x.mux as any).findTab;
  assert.equal(typeof findTab, "function");
  const callsBefore = x.fake.calls().length;
  const paneCwd = x.fake.state().panes.find(pane => pane.workspace === ref.workspace)!.cwd;
  assert.ok(await findTab.call(x.mux, { cwd: paneCwd, label: "serve", workspace: ref }));
  assert.equal(await findTab.call(x.mux, { cwd: join(x.dir, "other"), label: "serve", workspace: ref }), undefined);
  assert.equal(await findTab.call(x.mux, { cwd: paneCwd, label: "other", workspace: ref }), undefined);
  const calls = x.fake.calls().slice(callsBefore).map(c => c.argv);
  const tabLists = calls.filter(argv => argv[0] === "tab" && argv[1] === "list");
  assert.ok(tabLists.length > 0);
  assert.ok(tabLists.every(argv => argv.includes("--workspace") && argv[argv.indexOf("--workspace") + 1] === ref.workspace));
  assert.equal(calls.some(argv => argv[0] === "pane" && argv[1] === "run"), false);
  x.fake.freeze();
  await assert.rejects(findTab.call(x.mux, { cwd: x.dir, label: "serve", workspace: ref }), MuxUnavailable);
});

test("findController distinguishes a herdr call error from an unavailable server", async () => {
  const x = setup();
  x.fake.malformedOnce();
  assert.equal(await legacyFind(x.mux, x.dir), undefined);
  x.fake.freeze();
  await assert.rejects(x.mux.findController!({ cwd: x.dir, label: "merge-queue" }), MuxUnavailable);
});

test("findController maps a gone herdr pane or tab error to absent", async () => {
  const x = setup();
  const bin = join(x.dir, "gone-herdr");
  writeFileSync(bin, "#!/bin/sh\nprintf '%s' '{\"error\":{\"code\":\"pane_not_found\",\"message\":\"gone\"}}' >&2\nexit 1\n");
  chmodSync(bin, 0o755);
  const mux = herdrMux({ env: x.env, store: x.store, runsDir: x.dir, bin });
  assert.deepEqual(await mux.findController!({ cwd: x.dir, label: "controller" }), { state: "absent" });
});

test("findController maps a non-gone herdr call error to unknown", async () => {
  const x = setup(); x.fake.malformedOnce();
  assert.deepEqual(await x.mux.findController!({ cwd: x.dir, label: "controller" }), { state: "unknown" });
});

test("openTab creates an unfocused tab in the worktree workspace and runs its root pane", async () => {
  const x = setup();
  const ref = await x.mux.openWorktree!({ path: x.dir, mainCheckout: x.dir, label: "linked" });
  const command = "'maestro' feature signoff-sheet 'F1'; exec \"\${SHELL:-sh}\"";
  const opened = await x.mux.openTab!({ cwd: x.dir, label: "signoff: F1", command, env: x.env, workspace: ref });
  const calls = x.fake.calls().slice(-2).map(c => c.argv);
  assert.deepEqual(calls[0], ["tab", "create", "--workspace", (ref as { workspace: string }).workspace, "--label", "signoff: F1", "--cwd", x.dir, "--no-focus"]);
  assert.deepEqual(calls[1], ["pane", "run", (opened as { pane: string }).pane, command]);
});

test("startController uses the recorded root terminal even when a split is listed first", async () => {
  const x = setup();
  const linked = join(x.dir, "linked");
  mkdirSync(linked);
  const ref = await x.mux.openWorktree!({ path: linked, mainCheckout: x.dir, label: "linked" }) as { workspace: string; root: string };
  const root = x.fake.state().panes.find(p => p.workspace === ref.workspace)!;
  const split = x.call("pane", "split", root.id, "--direction", "right", "--cwd", x.dir, "--no-focus");
  assert.equal(split.status, 0, split.stderr);
  const splitId = JSON.parse(split.stdout).result.pane.pane_id as string;
  x.fake.listPaneFirst(splitId);
  await x.mux.startController!(ref, { cwd: x.dir, argv: [process.execPath, "-e", ""], env: {} });
  assert.deepEqual(x.fake.calls().findLast(c => c.argv[0] === "pane" && c.argv[1] === "run")?.argv.slice(0, 3), ["pane", "run", root.id]);
});

test("startController opens a new tab when worktree open reuses a workspace", async () => {
  const x = setup();
  const path = join(x.dir, "linked");
  mkdirSync(path);
  const first = await x.mux.openWorktree!({ path, mainCheckout: x.dir, label: "linked" });
  const original = x.fake.state().panes.find(p => p.workspace === (first as { workspace: string }).workspace)!;
  const reopened = await x.mux.openWorktree!({ path, mainCheckout: x.dir, label: "linked" });
  assert.equal((reopened as { created: boolean }).created, false);
  const pane = await x.mux.startController!(reopened, { cwd: path, argv: [process.execPath, "-e", ""], env: {} }) as HerdrRef;
  assert.notEqual(pane.pane, original.id);
  assert.deepEqual(x.fake.calls().findLast(c => c.argv[0] === "pane" && c.argv[1] === "run")?.argv.slice(0, 3), ["pane", "run", pane.pane]);
  assert.equal(x.fake.state().panes.find(p => p.id === original.id)?.typed.length, 0);
});

test("failed controller start in a reused workspace closes only its new pane", async () => {
  const x = setup();
  const path = join(x.dir, "linked");
  await x.mux.openWorktree!({ path, mainCheckout: x.dir, label: "linked" });
  const original = x.fake.state().panes.at(-1)!;
  const reopened = await x.mux.openWorktree!({ path, mainCheckout: x.dir, label: "linked" });
  x.fake.failRunOnce();
  await assert.rejects(x.mux.startController!(reopened, { cwd: path, argv: [process.execPath, "-e", ""], env: {} }));
  assert.equal(x.fake.state().panes.find(p => p.id === original.id)?.typed.length, 0);
  assert.equal(x.fake.state().panes.filter(p => p.workspace === original.workspace).length, 1);
  assert.equal(x.fake.calls().some(c => c.argv[0] === "workspace" && c.argv[1] === "close"), false);
});

test("host with worktree workspace creates workers tab there without workspace create", async () => {
  const x = setup();
  const ref = await x.mux.openWorktree!({ path: join(x.dir, "linked"), mainCheckout: x.dir, label: "linked" });
  x.addRun("r1");
  const pane = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP, env: {}, cwd: x.dir, label: "r1", workspace: ref }) as HerdrRef;
  assert.equal(pane.workspace, (ref as { workspace: string }).workspace);
  assert.equal(x.fake.state().tabs.find(t => t.id === pane.tab)?.label, "workers");
  assert.equal(x.fake.calls().filter(c => c.argv.includes("workspace") && c.argv.includes("create")).length, 0);
});

test("S21/S39: queue host creates a merge-queue tab in the selected workspace without focus or rename", async () => {
  const x = setup({ HERDR_SESSION: "s1" });
  x.call("--session", "s1", "workspace", "create", "--label", "main", "--cwd", x.dir, "--no-focus");
  const before = x.fake.state().workspaces.map(w => w.label);
  const selected = { session: "s1", workspace: "w1" };
  x.addRun("queue1");
  const pane = await x.mux.host({ runId: "queue1", n: 1, argv: SLEEP, env: {}, cwd: x.dir, label: "queue1",
    workspace: selected, screen: "merge-queue" } as any) as HerdrRef;
  assert.equal(x.fake.state().tabs.find(t => t.id === pane.tab)?.label, "merge-queue");
  assert.deepEqual(x.fake.state().workspaces.map(w => w.label), before);
  assert.ok(x.fake.calls().some(c => c.argv.includes("--no-focus")));
  assert.equal(x.fake.calls().some(c => c.argv[0] === "workspace" && c.argv[1] === "create"), false);
});

test("S34: queue pane returns to its shell after the driver exits", async () => {
  const x = setup();
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "main" }) as { workspace: string };
  const ref = await x.mux.host({ runId: "driver", n: 1, argv: [process.execPath, "-e", "process.exit(0)"],
    env: {}, cwd: x.dir, label: "queue", workspace: { session: null, workspace: workspace.workspace }, screen: "merge-queue" }) as HerdrRef;
  const script = join(x.dir, "driver.1.launch.sh");
  assert.deepEqual(x.fake.state().panes.find(p => p.id === ref.pane)?.typed, [`sh ${shQuote(script)}`]);
  assert.equal(statSync(script).mode & 0o777, 0o600);
  assert.match(readFileSync(script, "utf8"), /^rm -- "\$0"\nenv -i /);
  const completed = spawnSync("sh", [script], { cwd: x.dir, encoding: "utf8" });
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(completed.stdout.trim(), "[merge-queue] driver exited; transcript kept");
  assert.equal(existsSync(script), false);
});

test("S24: main-checkout workspace lookup prefers current socket then lexical session/workspace", async () => {
  const x = setup({ HERDR_SOCKET_PATH: "/home/user/.config/herdr/sessions/s2/herdr.sock" });
  for (const session of ["s2", "s1"]) {
    const made = x.call("--session", session, "workspace", "create", "--label", `main-${session}`, "--cwd", x.dir, "--no-focus");
    assert.equal(made.status, 0, made.stderr);
    assert.equal(x.fake.state(session).panes[0]?.cwd, x.dir);
  }
  const before = x.fake.calls().length;
  const lookup = (x.mux as any).findWorkspaceForCwd;
  assert.equal(typeof lookup, "function", "herdr exposes read-only cwd workspace discovery");
  const chosen = await lookup.call(x.mux, x.dir);
  assert.deepEqual([chosen.session, chosen.workspace], ["s2", "w1"]);
  assert.equal(x.fake.calls().some(c => c.argv.join(" ") === "session list --json"), true,
    "workspace lookup enumerates sessions before inspecting their panes");

  const noCurrentSession = herdrMux({ env: { ...x.env, HERDR_SOCKET_PATH: "" }, store: x.store, runsDir: x.dir, bin: x.fake.bin });
  const lexical = await (noCurrentSession as any).findWorkspaceForCwd(x.dir);
  assert.deepEqual([lexical.session, lexical.workspace], ["s1", "w1"]);
  assert.deepEqual(lexical, { session: "s1", workspace: "w1" }, "lookup reports the selected identifiers");
  assert.equal(x.fake.calls().slice(before).some(c => c.argv[0] === "workspace" && ["create", "rename"].includes(c.argv[1]!)), false);
});

test("S24: lookup skips stopped sessions and queries the default session once", async () => {
  const x = setup();
  assert.equal(x.call("workspace", "create", "--label", "main", "--cwd", x.dir, "--no-focus").status, 0);
  assert.equal(x.call("--session", "stopped", "workspace", "create", "--label", "stopped", "--cwd", x.dir, "--no-focus").status, 0);
  x.fake.setSessionRunning("stopped", false);
  const firstCall = x.fake.calls().length;
  assert.deepEqual(await x.mux.findWorkspaceForCwd!(x.dir), { session: null, workspace: "w1" });
  const lookupCalls = x.fake.calls().slice(firstCall).map(c => c.argv);
  assert.deepEqual(lookupCalls[0], ["session", "list", "--json"]);
  assert.equal(lookupCalls.filter(argv => argv.join(" ") === "workspace list").length, 1);
  assert.equal(lookupCalls.filter(argv => argv.join(" ") === "pane list").length, 1);
  assert.equal(lookupCalls.some(argv => argv.includes("stopped")), false);
});

test("S22/S25: queue pane reuse never writes to a foreign pane", async () => {
  const x = setup();
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "main" }) as { workspace: string };
  const foreign = x.fake.state().panes.find(p => p.workspace === workspace.workspace)!;
  x.addRun("queue2");
  await x.mux.host({ runId: "queue2", n: 1, argv: SLEEP, env: {}, cwd: x.dir, label: "queue2",
    workspace: { session: null, workspace: workspace.workspace }, screen: "merge-queue" } as any);
  assert.equal(x.fake.state().panes.find(p => p.id === foreign.id)?.typed.length, 0);
  assert.equal(x.fake.calls().some(c => c.argv[0] === "pane" && c.argv[1] === "run" && c.argv[2] === foreign.id), false);
});

for (const priorGone of [false, "unknown"] as const) {
  test(`S22: an exited attempt does not prove its queue pane is free (${priorGone})`, async () => {
    const x = setup();
    const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "main" }) as { workspace: string };
    const selected = { session: null, workspace: workspace.workspace };
    x.addRun("old-driver");
    assert.equal(x.store.casRun("old-driver", {}, { role: "merge-queue" }), true);
    const old = await x.mux.host({ runId: "old-driver", n: 1, argv: SLEEP, env: {}, cwd: x.dir,
      label: "old", workspace: selected, screen: "merge-queue" }) as HerdrRef;
    x.store.mergeQueue.setLock({ heartbeat_at: Date.now(), state: "legacy", generation: 1,
      pane_ref: old, driver_pid: 41, driver_start: "41" });
    x.addRun("new-driver");
    let checked = 0;
    const before = x.fake.calls().filter(c => c.argv[0] === "pane" && c.argv[1] === "run" && c.argv[2] === old.pane).length;
    const next = await x.mux.host({ runId: "new-driver", n: 1, argv: SLEEP, env: {}, cwd: x.dir,
      label: "new", workspace: selected, screen: "merge-queue",
      priorGone: async () => { checked++; return priorGone; } }) as HerdrRef;
    assert.equal(checked, 1);
    assert.notEqual(next.pane, old.pane);
    assert.equal(x.fake.calls().filter(c => c.argv[0] === "pane" && c.argv[1] === "run" && c.argv[2] === old.pane).length, before);
    assert.ok(x.fake.calls().some(c => c.argv[0] === "pane" && c.argv[1] === "split" && c.argv[2] === old.pane));
  });
}

test("S22: a retained queue pane is reused only after proven driver exit", async () => {
  const x = setup();
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "main" }) as { workspace: string };
  const foreign = x.fake.state().panes.find(p => p.workspace === workspace.workspace)!;
  const selected = { session: null, workspace: workspace.workspace };
  const old = await x.mux.host({ runId: "old-driver", n: 1, argv: SLEEP, env: {}, cwd: x.dir,
    label: "old", workspace: selected, screen: "merge-queue" }) as HerdrRef;
  x.store.mergeQueue.setLock({ heartbeat_at: Date.now(), state: "legacy", generation: 1,
    pane_ref: old, driver_pid: 41, driver_start: "41" });
  let checks = 0;
  const next = await x.mux.host({ runId: "new-driver", n: 2, argv: SLEEP, env: {}, cwd: x.dir,
    label: "new", workspace: selected, screen: "merge-queue", priorGone: async () => { checks++; return true; } }) as HerdrRef;
  assert.equal(checks, 1);
  assert.equal(next.pane, old.pane);
  assert.equal(x.fake.calls().filter(c => c.argv[0] === "pane" && c.argv[1] === "run" && c.argv[2] === old.pane).length, 2);
  assert.equal(x.fake.calls().some(c => c.argv[0] === "pane" && c.argv[1] === "split" && c.argv[2] === old.pane), false);
  assert.equal(x.fake.state().panes.find(p => p.id === foreign.id)?.typed.length, 0);
});

test("S22/S25: a missing retained pane falls back to a new pane without running in a foreign pane", async () => {
  const x = setup();
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "main" }) as { workspace: string };
  const selected = { session: null, workspace: workspace.workspace };
  const old = await x.mux.host({ runId: "old-driver", n: 1, argv: SLEEP, env: {}, cwd: x.dir,
    label: "old", workspace: selected, screen: "merge-queue" }) as HerdrRef;
  const split = x.call("pane", "split", old.pane, "--direction", "right", "--cwd", x.dir, "--no-focus");
  assert.equal(split.status, 0, split.stderr);
  const foreign = JSON.parse(split.stdout).result.pane.pane_id as string;
  await x.mux.close(old);
  x.store.mergeQueue.setLock({ heartbeat_at: Date.now(), state: "legacy", generation: 1,
    pane_ref: old, driver_pid: 41, driver_start: "41" });
  const next = await x.mux.host({ runId: "new-driver", n: 2, argv: SLEEP, env: {}, cwd: x.dir,
    label: "new", workspace: selected, screen: "merge-queue", priorGone: async () => true }) as HerdrRef;
  assert.notEqual(next.pane, old.pane);
  assert.notEqual(next.pane, foreign);
  assert.equal(x.fake.calls().some(c => c.argv[0] === "pane" && c.argv[1] === "run" && c.argv[2] === foreign), false);
});

test("S21: queue host creates its launch directory on a fresh checkout", async () => {
  const runsDir = join(tempDir("maestro-herdr-fresh-runs-"), "missing", "runs");
  const x = setup({}, runsDir);
  const workspace = await x.mux.openWorkspace!({ cwd: x.dir, label: "main" }) as { workspace: string };
  assert.equal(existsSync(runsDir), false);
  const ref = await x.mux.host({ runId: "new-driver", n: 1, argv: SLEEP, env: {}, cwd: x.dir,
    label: "queue", workspace: { session: null, workspace: workspace.workspace }, screen: "merge-queue" }) as HerdrRef;
  assert.equal(existsSync(runsDir), true);
  assert.equal(statSync(join(runsDir, "new-driver.1.launch.sh")).mode & 0o777, 0o600);
  await x.mux.close(ref);
});

test("S21/S24: queue host refuses to create a workspace when the selected ref is missing", async () => {
  const x = setup(); x.addRun("queue-missing");
  await assert.rejects(x.mux.host({ runId: "queue-missing", n: 1, argv: SLEEP, env: {}, cwd: x.dir, label: "queue",
    screen: "merge-queue" } as any));
  assert.equal(x.fake.calls().some(c => c.argv[0] === "workspace" && c.argv[1] === "create"), false);
});

test("closeWorktree returns closed then gone", async () => {
  const x = setup();
  const ref = await x.mux.openWorktree!({ path: join(x.dir, "linked"), mainCheckout: x.dir, label: "linked" });
  assert.equal(await x.mux.closeWorktree!(ref), "closed");
  assert.equal(await x.mux.closeWorktree!(ref), "gone");
  assert.deepEqual(x.fake.calls().slice(-2).map(c => c.argv), [["workspace", "close", "w2"], ["workspace", "close", "w2"]]);
});

test("closeWorktree throws MuxUnavailable when server is down", async () => {
  const x = setup();
  const ref = await x.mux.openWorktree!({ path: join(x.dir, "linked"), mainCheckout: x.dir, label: "linked" });
  x.fake.freeze();
  await assert.rejects(x.mux.closeWorktree!(ref), MuxUnavailable);
});
async function host(x: ReturnType<typeof setup>, id: string, argv = SLEEP, env: Record<string, string> = {}): Promise<HerdrRef> {
  x.addRun(id);
  return x.mux.host({ runId: id, n: 1, argv, env, cwd: x.dir, label: id }) as Promise<HerdrRef>;
}
async function until(fn: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.fail("timed out waiting for runner");
}

test("uses caller workspace and session, splits four panes per workers tab, and cleans CLI env", async () => {
  const x = setup({ HERDR_SESSION: "s1", HERDR_WORKSPACE_ID: "w1", HERDR_SOCKET_PATH: "hidden" });
  assert.equal(x.call("--session", "s1", "workspace", "create", "--label", "own", "--cwd", x.dir, "--no-focus").status, 0);
  const refs = [];
  for (let i = 1; i <= 5; i++) refs.push(await host(x, `r${i}`));
  assert.deepEqual(refs.map(r => r.session), Array(5).fill("s1"));
  assert.deepEqual(refs.map(r => r.workspace), Array(5).fill("w1"));
  assert.equal(new Set(refs.slice(0, 4).map(r => r.tab)).size, 1);
  assert.notEqual(refs[4]!.tab, refs[0]!.tab);
  assert.deepEqual(x.fake.state().tabs.filter(t => t.label.startsWith("workers")).map(t => t.label), ["workers", "workers-2"]);
  const calls = x.fake.calls();
  assert.ok(calls.every(c => c.argv[0] === "--session" && c.argv[1] === "s1"));
  for (const c of calls.slice(1)) assert.ok(Object.keys(c.env).every(k => !k.startsWith("HERDR_")));
  assert.equal(calls.filter(c => c.argv.includes("split")).length, 3);
});

test("duplicate workers tabs split the lowest numbered one", async () => {
  const x = setup();
  x.call("workspace", "create", "--label", "maestro", "--cwd", x.dir, "--no-focus");
  x.call("tab", "create", "--workspace", "w1", "--label", "workers", "--cwd", x.dir, "--no-focus");
  x.call("tab", "create", "--workspace", "w1", "--label", "workers", "--cwd", x.dir, "--no-focus");
  const ref = await host(x, "r1");
  assert.equal(ref.tab, "w1:t2");
  assert.equal(x.fake.state().panes.filter(p => p.tab === "w1:t2").length, 2);
});

test("host labels each new pane and survives a failed rename", async () => {
  const x = setup();
  const first = await host(x, "r1");
  assert.equal(x.fake.state().panes.find(p => p.id === first.pane)?.label, "r1");
  x.fake.failRenameOnce();
  const second = await host(x, "r2");
  assert.equal(await x.mux.alive(second), true);
  assert.equal(x.fake.state().panes.find(p => p.id === second.pane)?.label, undefined);
});

test("empty HERDR_SESSION uses the default session", async () => {
  const x = setup({ HERDR_SESSION: "" });
  const ref = await host(x, "r1");
  assert.equal(ref.session, null);
  assert.ok(x.fake.calls().every(c => !c.argv.includes("--session")));
});

for (const kind of ["pane", "tab"] as const) {
  test(`host recovers when the newest ${kind} disappears during split`, async () => {
    const x = setup();
    const old = await host(x, "r1");
    if (kind === "pane") await host(x, "r2");
    const dying = x.fake.state().panes.at(-1)!;
    assert.equal(x.store.casRun(kind === "pane" ? "r2" : "r1", { concluded_at: undefined }, { concluded_at: Date.now(), status: "done" }), true);
    x.fake.removeOnNextSplit(kind);
    const next = await host(x, "r3");
    assert.notEqual(next.pane, dying.id);
    assert.equal(await x.mux.alive(next), true);
    assert.equal(x.fake.state().panes.find(p => p.id === next.pane)?.label, "r3");
    if (kind === "pane") assert.equal(next.tab, old.tab);
    else assert.notEqual(next.tab, old.tab);
  });
}

test("creates and reuses fallback workspace, including when caller workspace was closed", async () => {
  for (const extra of [{}, { HERDR_WORKSPACE_ID: "w1" }]) {
    const x = setup(extra);
    if (extra.HERDR_WORKSPACE_ID) {
      x.call("workspace", "create", "--label", "old", "--cwd", x.dir, "--no-focus");
      x.fake.closeWorkspace("w1");
    }
    const a = await host(x, "r1"); const b = await host(x, "r2");
    assert.equal(a.workspace, b.workspace); assert.equal(a.session, null);
    assert.deepEqual(x.fake.state().workspaces.map(w => w.label), ["maestro"]);
    assert.equal(x.fake.calls().filter(c => c.argv.includes("create") && c.argv.includes("workspace")).length, extra.HERDR_WORKSPACE_ID ? 2 : 1);
    assert.ok(x.fake.calls().some(c => c.argv.includes("workspace") && c.argv.includes("create") && c.argv.includes("--no-focus")));
    assert.ok(x.fake.calls().every(c => !c.argv.includes("--session")));
  }
});

test("alive becomes false after the runner exits naturally", async () => {
  const x = setup();
  const release = join(x.dir, "release-runner");
  const runner = "const fs=require('fs');const cap=setTimeout(()=>process.exit(1),30000);const tick=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(tick);clearTimeout(cap)}},10)";
  const ref = await host(x, "r1", [process.execPath, "-e", runner, release]);
  assert.equal(await x.mux.alive(ref), true);
  await (await import("node:fs/promises")).writeFile(release, "");
  let alive = true;
  const deadline = Date.now() + 15_000;
  while (alive && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
    alive = await x.mux.alive(ref);
  }
  assert.equal(alive, false);
});

test("a concluded run with a live pane starts the next runner in a new pane", async () => {
  const x = setup();
  const old = await host(x, "r1");
  assert.equal(await x.mux.alive(old), true);
  assert.equal(x.store.casRun("r1", { concluded_at: undefined }, { concluded_at: Date.now(), status: "done" }), true);
  const marker = join(x.dir, "second-ran");
  const next = await host(x, "r2", [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1],'ran');setTimeout(()=>{},30000)", marker]);
  await until(() => existsSync(marker));
  assert.equal(readFileSync(marker, "utf8"), "ran");
  assert.equal(next.tab, old.tab);
  assert.notEqual(next.terminal, old.terminal);
  assert.notEqual(next.pane, old.pane);
  const rows = x.store.paneRows(`herdr:default:${old.workspace}`);
  assert.deepEqual(rows.find(r => r.run_id === "r1")?.ref, old);
  assert.deepEqual(rows.find(r => r.run_id === "r2")?.ref, next);
  assert.equal(await x.mux.alive(old), true);
  assert.equal(await x.mux.alive(next), true);
  await x.mux.close(old); await x.mux.close(next);
});

test("#30: a concluded run's live pane on a full screen does not push it past four panes", async () => {
  const x = setup();
  const full = [await host(x, "r1"), await host(x, "r2"), await host(x, "r3"), await host(x, "r4")];
  assert.ok(full.every(ref => ref.tab === full[0]!.tab));
  assert.equal(x.store.casRun("r1", { concluded_at: undefined }, { concluded_at: Date.now(), status: "done" }), true);
  const next = await host(x, "r5");
  assert.equal(x.fake.state().panes.filter(p => p.tab === full[0]!.tab).length, 4);
  assert.notEqual(next.tab, full[0]!.tab);
  assert.equal(await x.mux.alive(full[0]!), true);
  for (const ref of [...full, next]) await x.mux.close(ref);
});

test("launch script quotes every word, has mode 0600, deletes itself and hides env values", async () => {
  const root = tempDir("maestro-herdr-runs-");
  const runsDir = join(root, "it's runs");
  mkdirSync(runsDir);
  const x = setup({}, runsDir);
  const output = join(x.dir, "runner.json");
  const tricky = "a'$` space\nline";
  const runner = [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1],JSON.stringify({env:process.env,argv:process.argv.slice(2)}));setTimeout(()=>{},30000)", output, tricky];
  const runEnv = { SPECIAL: tricky, SECOND: "' $ ` \n" };
  const ref = await host(x, "r1", runner, runEnv);
  const script = join(runsDir, "r1.1.launch.sh");
  assert.equal(x.fake.state().panes.find(p => p.id === ref.pane)?.typed[0], `exec sh ${shQuote(script)}`);
  assert.equal(x.fake.state().launchModes?.[script], 0o600);
  await until(() => existsSync(output));
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), { env: runEnv, argv: [tricky] });
  assert.equal(existsSync(script), false);
  for (const c of x.fake.calls()) for (const v of Object.values(runEnv)) assert.ok(!c.argv.some(a => a.includes(v)));
  await x.mux.close(ref);
});

test("failed pane run removes launch script and claim reservation", async () => {
  const x = setup(); x.fake.failRunOnce();
  await assert.rejects(host(x, "r1"));
  assert.equal(existsSync(join(x.dir, "r1.1.launch.sh")), false);
  assert.deepEqual(x.store.paneRows("herdr:default:w1"), []);
});

test("a successful herdr call with malformed JSON is an ordinary error", async () => {
  const x = setup(); x.addRun("r1"); x.fake.malformedOnce();
  await assert.rejects(
    x.mux.host({ runId: "r1", n: 1, argv: SLEEP, env: {}, cwd: x.dir, label: "r1" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof MuxUnavailable));
      assert.equal((error as Error & { kind?: string }).kind, "error");
      return true;
    },
  );
});

test("alive tracks runner and moved terminal, and rejects unavailable or malformed refs", async () => {
  const x = setup(); const ref = await host(x, "r1");
  assert.equal(await x.mux.alive(ref), true);
  x.fake.move(ref.pane);
  assert.equal(await x.mux.alive(ref), true);
  await x.mux.close(ref);
  assert.equal(await x.mux.alive(ref), false);
  await assert.rejects(x.mux.alive({ pane: ref.pane }), MuxUnavailable);
  x.fake.freeze(); await assert.rejects(x.mux.alive(ref), MuxUnavailable);
});

test("close and label resolve moved pane IDs; --clear is treated as text", async () => {
  const x = setup(); const ref = await host(x, "r1");
  await x.mux.label(ref, "original");
  assert.equal(x.fake.state().panes.find(p => p.id === ref.pane)?.label, "original");
  const moved = x.fake.move(ref.pane);
  await x.mux.label(ref, "--clear");
  assert.equal(x.fake.state().panes.find(p => p.id === moved)?.label, " --clear");
  assert.deepEqual(x.fake.calls().at(-1)?.argv, ["pane", "rename", moved, " --clear"]);
  assert.equal(await x.mux.close(ref), "closed");
  assert.equal(await x.mux.close(ref), "gone");
  x.fake.freeze(); await assert.doesNotReject(x.mux.label(ref, "ignored"));
});

test("agent events map runner and hook sequences, resolve moved panes, and ignore unmapped events", async () => {
  const sequences = [
    ["claude", ["SessionStart", "UserPromptSubmit", "PermissionRequest", "UserPromptSubmit", "SessionEnd"]],
    ["codex", ["SessionStart", "UserPromptSubmit", "PermissionRequest", "UserPromptSubmit", "SessionEnd"]],
    ["opencode", ["session.created", "UserPromptSubmit", "permission.asked", "UserPromptSubmit", "session.deleted"]],
  ] as const;
  for (const [runtime, events] of sequences) {
    const x = setup(); const ref = await host(x, runtime);
    const states = ["idle", "working", "blocked", "working"];
    for (let i = 0; i < events.length; i++) {
      await x.mux.agentEvent!(ref, { source: runtime, event: events[i]! });
      if (i < 4) assert.equal(x.fake.state().agents[ref.terminal]?.state, states[i]);
      else assert.equal(x.fake.state().agents[ref.terminal], undefined);
    }
    const calls = x.fake.calls().map(c => c.argv).filter(a => a.includes("report-agent") || a.includes("release-agent"));
    assert.deepEqual(calls, [
      ["pane", "report-agent", ref.pane, "--source", "maestro", "--agent", runtime, "--state", "idle"],
      ["pane", "report-agent", ref.pane, "--source", "maestro", "--agent", runtime, "--state", "working"],
      ["pane", "report-agent", ref.pane, "--source", "maestro", "--agent", runtime, "--state", "blocked"],
      ["pane", "report-agent", ref.pane, "--source", "maestro", "--agent", runtime, "--state", "working"],
      ["pane", "release-agent", ref.pane, "--source", "maestro", "--agent", runtime],
    ]);
  }
  const x = setup(); const ref = await host(x, "moved"); const moved = x.fake.move(ref.pane);
  let count = x.fake.calls().length;
  await x.mux.agentEvent!(ref, { source: "claude", event: "SubagentStart" });
  await x.mux.agentEvent!(ref, { source: "claude", event: "unknown" });
  await x.mux.agentEvent!(ref, { source: "claude", event: "toString" });
  await x.mux.agentEvent!(ref, { source: "claude", event: "__proto__" });
  assert.equal(x.fake.calls().length, count);
  await x.mux.agentEvent!(ref, { source: "claude", event: "SessionStart" });
  assert.deepEqual(x.fake.calls().at(-1)?.argv, ["pane", "report-agent", moved, "--source", "maestro", "--agent", "claude", "--state", "idle"]);
  assert.deepEqual(x.mux.capabilities, new Set(["agent", "notify", "worktree"]));
});

test("notify maps sound and preserves dash-leading text; event errors are swallowed", async () => {
  const x = setup(); const ref = await host(x, "notify");
  for (const [level, sound] of [["warning", "request"], ["info", "done"], ["error", "done"]] as const) {
    await x.mux.notify!(ref, { title: "-x", body: "--y", level });
    assert.deepEqual(x.fake.calls().at(-1)?.argv, ["notification", "show", "-x", "--body", "--y", "--sound", sound]);
  }
  assert.deepEqual(x.fake.state().notifications, [
    { title: "-x", body: "--y", sound: "request" },
    { title: "-x", body: "--y", sound: "done" },
    { title: "-x", body: "--y", sound: "done" },
  ]);
  x.fake.freeze();
  await assert.doesNotReject(x.mux.agentEvent!(ref, { source: "claude", event: "SessionStart" }));
  await assert.doesNotReject(x.mux.notify!(ref, { title: "t", body: "b", level: "info" }));
});

test("#177: startController labels a new worktree's root tab controller by default so findController sees it live", async (t) => {
  const x = setup();
  const linked = join(x.dir, "linked");
  mkdirSync(linked);
  const ref = await x.mux.openWorktree!({ path: linked, mainCheckout: x.dir, label: "linked" }) as { workspace: string };
  const pane = await x.mux.startController!(ref, { cwd: linked, argv: SLEEP, env: {} }) as HerdrRef;
  t.after(() => { for (const p of x.fake.state().panes) if (p.pid) try { process.kill(p.pid); } catch { /* gone */ } });
  await until(() => x.fake.state().panes.some(p => p.id === pane.pane && p.pid));
  assert.equal(pane.tab, `${ref.workspace}:t1`);
  assert.equal(x.fake.state().tabs.find(t => t.id === pane.tab)?.label, "controller");
  assert.equal(x.call("pane", "report-agent", pane.pane, "--source", "herdr:claude", "--agent", "claude", "--state", "idle").status, 0);
  assert.deepEqual(await x.mux.findController!({ cwd: linked, label: "controller" }), { state: "live", ref: pane });
});

test("#177: findController treats a legacy root tab still labelled with its number as the controller", async () => {
  const x = setup();
  const linked = join(x.dir, "linked");
  mkdirSync(linked);
  const ref = await x.mux.openWorktree!({ path: linked, mainCheckout: x.dir, label: "linked" }) as { workspace: string };
  const root = x.fake.state().panes.find(p => p.workspace === ref.workspace)!;
  assert.equal(x.fake.state().tabs.find(t => t.id === root.tab)?.label, "1");
  const workers = JSON.parse(x.call("tab", "create", "--workspace", ref.workspace, "--label", "workers", "--cwd", linked, "--no-focus").stdout).result.root_pane.pane_id as string;
  const second = JSON.parse(x.call("tab", "create", "--workspace", ref.workspace, "--label", "2", "--cwd", linked, "--no-focus").stdout).result.root_pane.pane_id as string;
  for (const id of [workers, second]) assert.equal(x.call("pane", "report-agent", id, "--source", "herdr:claude", "--agent", "claude", "--state", "working").status, 0);
  assert.deepEqual(await x.mux.findController!({ cwd: linked, label: "controller" }), { state: "absent" });
  assert.equal(x.call("pane", "report-agent", root.id, "--source", "herdr:claude", "--agent", "claude", "--state", "idle").status, 0);
  const live = { state: "live", ref: { session: null, workspace: ref.workspace, tab: root.tab, pane: root.id, terminal: root.terminal } };
  assert.deepEqual(await x.mux.findController!({ cwd: linked, label: "controller" }), live);
  const alias = join(x.dir, "alias");
  symlinkSync(linked, alias);
  assert.deepEqual(await x.mux.findController!({ cwd: alias, label: "controller" }), live);
  assert.deepEqual(await x.mux.findController!({ cwd: linked, label: "merge-queue" }), { state: "absent" });
  const split = JSON.parse(x.call("pane", "split", root.id, "--direction", "right", "--cwd", linked, "--no-focus").stdout).result.pane.pane_id as string;
  assert.equal(x.call("pane", "report-agent", split, "--source", "herdr:claude", "--agent", "claude", "--state", "working").status, 0);
  assert.deepEqual(await x.mux.findController!({ cwd: linked, label: "controller" }), { state: "unknown" });
});
