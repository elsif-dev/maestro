import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cmuxMux } from "../../src/mux/cmux.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import { fakeCmux } from "../helpers/fake-cmux.ts";
import { openStore } from "../../src/store/sqlite.ts";

function setup(extraEnv: Record<string, string> = {}, o: { skipSocket?: boolean; retainDeadTabs?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "miestro-cmux-"));
  const fake = fakeCmux(join(dir, "bin"), { retainDeadTabs: o.retainDeadTabs });
  const runtimeDir = join(dir, "runtime");
  mkdirSync(join(runtimeDir, "cmux-tui-" + process.getuid!()), { recursive: true });
  const socket = join(runtimeDir, "cmux-tui-" + process.getuid!(), "miestro.sock");
  if (!o.skipSocket) writeFileSync(socket, "");
  const store = openStore(join(dir, "miestro.db"));
  const env = {
    PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    HOME: dir,
    TERM: "xterm",
    XDG_RUNTIME_DIR: runtimeDir,
    ...extraEnv,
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
  const logged = (): Array<{ argv: string[]; env: Record<string, string> }> =>
    readFileSync(join(dir, "bin", "state.json.calls"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { dir, fake, store, env, mux, socket, addRun, logged };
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

test("S65: a fresh workers screen runs the worker directly in its root pane, with no split", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: { A: "1" }, label: "role@tier: l" });
  const screen = x.fake.state().screens.find((s) => s.name === "workers")!;
  const pane = x.fake.state().panes[ref.pane]!;
  assert.equal(pane._screen, screen.id, "the host's pane is the fresh screen's own pane, not a split-off one");
  assert.equal(pane.tabs.length, 1, "the root pane carries only the one tab created by apply-layout");
  assert.equal(String(pane.tabs[0]!.surface), ref.surface);
  const proc = x.fake.state().procs[ref.surface]!;
  assert.equal(proc.command, ["env", "-i", "A=1", ...SLEEP_ARGV].join(" "), "the worker argv runs straight in the layout's leaf, with no split/run indirection");
  assert.ok(!x.logged().some((c) => c.argv.includes("split")), "a fresh screen needs no split call");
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

test("concurrent hosts using separate store handles converge on one workspace key", async () => {
  const x = setup();
  x.addRun("r1");
  x.addRun("r2");
  const secondStore = openStore(join(x.dir, "miestro.db"));
  const secondMux = cmuxMux({ env: x.env, store: secondStore, session: "miestro" });
  const [one, two] = await Promise.all([
    x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" }),
    secondMux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l2" }),
  ]) as any[];
  assert.equal(one.workspace, two.workspace);
  assert.equal(x.fake.state().workspaces.length, 1);
  secondStore.close();
});

test("a 5th pane rolls over to a new workers-2 screen", async () => {
  const x = setup();
  const refs: any[] = [];
  for (let i = 0; i < 5; i++) {
    x.addRun(`r${i}`);
    refs.push(await x.mux.host({ runId: `r${i}`, n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: `l${i}` }));
  }
  const screenNames = refs.map((r) => {
    const screen = x.fake.state().screens.find((s) => String(s.id) === r.screen);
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

test("alive is true for a ref built from real cmux's numeric ids (the live-run forensics bug)", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  // A real cmux CLI call deserialises workspace/screen/pane/surface as JSON numbers, never strings.
  const numericRef = {
    workspace: Number(ref.workspace), screen: Number(ref.screen), pane: Number(ref.pane), surface: Number(ref.surface),
  };
  assert.equal(await x.mux.alive(numericRef), true);
});

test("alive throws MuxUnavailable, never false, for a malformed ref", async () => {
  const x = setup();
  await assert.rejects(x.mux.alive({ workspace: "1", screen: "1", pane: "1" }), MuxUnavailable); // no surface
  await assert.rejects(x.mux.alive(null), MuxUnavailable);
  await assert.rejects(x.mux.alive("opaque-string-handle"), MuxUnavailable);
});

test("alive is false once process-info's tab is retained dead:true (an attached client keeps a finished tab)", async () => {
  const x = setup({}, { retainDeadTabs: true });
  x.addRun("r1");
  const shortLived = [process.execPath, "-e", "setTimeout(()=>{}, 300)"];
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: shortLived, cwd: x.dir, env: {}, label: "l" });
  assert.equal(await x.mux.alive(ref), true);
  for (let i = 0; i < 50 && !x.fake.state().panes[ref.pane]?.tabs.find((t) => String(t.surface) === ref.surface)?.dead; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(await x.mux.alive(ref), false, "process-info alone does not prove liveness: the tab is dead");
});

test("a host after dead-tab retention never reuses the dead pane; it splits a fresh live one", async () => {
  const x = setup({}, { retainDeadTabs: true });
  x.addRun("r1");
  x.addRun("r2");
  const shortLived = [process.execPath, "-e", "setTimeout(()=>{}, 300)"];
  const ref1: any = await x.mux.host({ runId: "r1", n: 1, argv: shortLived, cwd: x.dir, env: {}, label: "l1" });
  for (let i = 0; i < 50 && !x.fake.state().panes[ref1.pane]?.tabs.find((t) => String(t.surface) === ref1.surface)?.dead; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(x.fake.state().panes[ref1.pane]!.tabs.find((t: any) => String(t.surface) === ref1.surface)!.dead, true);
  // r1's run concludes, so its pane row would normally be reusable were it still "live".
  x.store.casRun("r1", { concluded_at: undefined }, { concluded_at: Date.now(), status: "done" });
  const ref2: any = await x.mux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l2" });
  assert.notEqual(ref2.pane, ref1.pane, "the dead-tab pane is not reused; a new one is created");
  const calls = x.logged();
  assert.ok(calls.some((c) => c.argv.includes("split")), "a fresh pane is split into the screen rather than reusing the dead one");
});

test("S73: a workers screen that has gone missing (its last pane closed) is recreated on the next host", async () => {
  const x = setup();
  x.addRun("r1");
  x.addRun("r2");
  const ref1: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" });
  const originalScreen = x.fake.state().screens.find((s) => String(s.id) === ref1.screen)!;
  assert.equal(originalScreen.name, "workers");
  x.fake.closePane(Number(ref1.pane)); // the pane, and with it the now-empty workers screen, vanish
  assert.ok(!x.fake.state().screens.some((s) => s.name === "workers"), "the screen is actually gone, not just its pane");
  const ref2: any = await x.mux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l2" });
  assert.equal(typeof ref2.pane, "string"); // host recovered rather than failing
  const recreated = x.fake.state().screens.find((s) => s.name === "workers")!;
  assert.notEqual(recreated.id, originalScreen.id, "a fresh workers screen is created, not the vanished one");
  assert.equal(await x.mux.alive(ref2), true);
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

test("concurrent hosts on separate stores reuse one rotated tombstone key", async () => {
  const x = setup();
  x.addRun("r0");
  x.addRun("r1");
  x.addRun("r2");
  const initial: any = await x.mux.host({ runId: "r0", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l0" });
  const { spawnSync } = await import("node:child_process");
  const close = spawnSync(x.fake.bin, ["--socket", x.socket, "--json", "close-workspace", "--workspace", initial.workspace], { encoding: "utf8" });
  assert.equal(close.status, 0);

  const secondStore = openStore(join(x.dir, "miestro.db"));
  const secondMux = cmuxMux({ env: x.env, store: secondStore, session: "miestro" });
  const [one, two] = await Promise.all([
    x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" }),
    secondMux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l2" }),
  ]) as any[];
  assert.equal(one.workspace, two.workspace);
  assert.equal(x.fake.state().workspaces.length, 1);
  secondStore.close();
});

test("label renames the surface; errors are swallowed", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  await x.mux.label(ref, "new name");
  assert.equal(x.fake.state().procs[ref.surface].name, "new name");
  x.fake.freeze();
  await x.mux.label(ref, "ignored"); // does not throw
});

test("Review Focus 1: every call uses --socket and carries none of CMUX_TUI_SOCKET, CMUX_MUX_SOCKET, CLAUDE_CODE_* or HERDR_*", async () => {
  const x = setup({ CMUX_TUI_SOCKET: "leak-me", CMUX_MUX_SOCKET: "leak-me-too", CLAUDE_CODE_ENTRYPOINT: "cli", HERDR_SESSION: "s1" });
  x.addRun("r1");
  await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  const calls = x.logged();
  assert.ok(calls.length > 0);
  for (const c of calls) {
    assert.deepEqual(c.argv.slice(0, 2), ["--socket", x.socket]);
    assert.equal(c.env.CMUX_TUI_SOCKET, undefined);
    assert.equal(c.env.CMUX_MUX_SOCKET, undefined);
    assert.equal(c.env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(c.env.HERDR_SESSION, undefined);
  }
});

test("with the server absent, it is started detached (setsid env -i HOME PATH TERM XDG_RUNTIME_DIR) before any --socket call succeeds", async () => {
  const x = setup(
    { CMUX_TUI_SOCKET: "leak-me", CMUX_MUX_SOCKET: "leak-me-too", CLAUDE_CODE_ENTRYPOINT: "cli", HERDR_SESSION: "s1" },
    { skipSocket: true },
  );
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  assert.equal(typeof ref.workspace, "string"); // host succeeded once the server was up
  const calls = x.logged();
  const startupIndex = calls.findIndex((c) => c.argv.includes("--headless"));
  assert.notEqual(startupIndex, -1, "the headless server is started");
  const startup = calls[startupIndex]!;
  assert.deepEqual(startup.argv, ["--headless", "--session", "miestro"]);
  assert.ok(!startup.argv.includes("--socket"), "the headless server start carries no --socket");
  assert.deepEqual(Object.keys(startup.env).sort(), ["HOME", "PATH", "TERM", "XDG_RUNTIME_DIR"]);
  assert.equal(startup.env.HOME, x.env.HOME);
  assert.equal(startup.env.PATH, x.env.PATH);
  assert.equal(startup.env.TERM, x.env.TERM);
  assert.equal(startup.env.XDG_RUNTIME_DIR, x.env.XDG_RUNTIME_DIR);
  // Every other call is a --socket call: a failing ping before the server existed, then calls that succeed after.
  const socketCalls = calls.filter((c) => c.argv.includes("--socket"));
  assert.ok(socketCalls.length > 0);
  assert.ok(socketCalls.every((c) => c.argv.slice(0, 2).join(" ") === `--socket ${x.socket}`));
  // At least one ping preceded the headless start (the one that found no server), and one followed it (the one that found it up).
  const pingIndices = calls.flatMap((c, i) => (c.argv.includes("ping") ? [i] : []));
  assert.ok(pingIndices.some((i) => i < startupIndex));
  assert.ok(pingIndices.some((i) => i > startupIndex));
});

test("the split path wraps the worker argv in env -i and closes the split's shell surface", async () => {
  const x = setup();
  x.addRun("r1");
  x.addRun("r2");
  await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" });
  const ref2: any = await x.mux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: { A: "1", B: "2" }, label: "role@tier: l2" });
  const calls = x.logged();
  const splitCall = calls.find((c) => c.argv.includes("split"))!;
  assert.ok(splitCall, "split is called to add a 2nd pane to an existing screen");
  const splitIndex = calls.indexOf(splitCall);
  const runCall = calls.find((c, i) => i > splitIndex && c.argv.includes("run") && c.argv.includes("--name") && c.argv[c.argv.indexOf("--name") + 1] === "role@tier: l2")!;
  assert.ok(runCall, "run --pane ... --name <label> is called after the split");
  const dashDash = runCall.argv.indexOf("--");
  assert.deepEqual(runCall.argv.slice(dashDash + 1, dashDash + 3), ["env", "-i"]);
  assert.ok(runCall.argv.includes("A=1") && runCall.argv.includes("B=2"), "the worker env is passed as K=V pairs to env -i");
  assert.deepEqual(runCall.argv.slice(-SLEEP_ARGV.length), SLEEP_ARGV);
  const runIndex = calls.indexOf(runCall);
  const closeCall = calls.find((c, i) => i > runIndex && c.argv.includes("close-surface"))!;
  assert.ok(closeCall, "the split's shell surface is closed after the worker pane is running");
  const closedSurface = closeCall.argv[closeCall.argv.indexOf("--surface") + 1];
  assert.notEqual(closedSurface, ref2.surface, "the surface closed is the split's shell, not the new worker surface");
});

test("Important 1: host into a reused live pane runs the new command and returns a fresh surface", async () => {
  const x = setup();
  x.addRun("r1");
  x.addRun("r2");
  const ref1: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" });
  // r1's run concludes in the store while its runner (the pane's own process) is still up:
  // the exact gap the spec describes between `wait` concluding a run and its runner exiting.
  x.store.casRun("r1", { concluded_at: undefined }, { concluded_at: Date.now(), status: "done" });
  assert.equal(await x.mux.alive(ref1), true, "the pane's process is still running");

  const ref2: any = await x.mux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: { A: "1" }, label: "role@tier: l2" });
  assert.equal(ref2.pane, ref1.pane, "the concluded run's pane is reused, not split off");
  assert.notEqual(ref2.surface, ref1.surface, "reuse hosts a fresh surface, not the stale one");
  assert.equal(await x.mux.alive(ref2), true, "a runner now actually runs in the reused pane");

  const calls = x.logged();
  const runCall = calls.find((c) => c.argv.includes("run") && c.argv.includes("--pane") &&
    c.argv[c.argv.indexOf("--pane") + 1] === String(ref1.pane) && c.argv.includes("--cwd"))!;
  assert.ok(runCall, "run --pane <reused pane> --cwd ... is actually called");
  const dashDash = runCall.argv.indexOf("--");
  assert.deepEqual(runCall.argv.slice(dashDash + 1, dashDash + 3), ["env", "-i"]);
  assert.ok(runCall.argv.includes("A=1"));
  assert.ok(!calls.some((c) => c.argv.includes("split")), "a reuse never splits a new pane");

  const rows = x.store.paneRows("cmux").filter((row) => row.ref !== null && (row.ref as any).pane === ref1.pane);
  assert.equal(rows.length, 1, "the registry row is updated in place, not duplicated");
  assert.equal(rows[0]!.run_id, "r2");
  assert.equal((rows[0]!.ref as any).surface, ref2.surface);
});

test("minor: a split pane missing from the follow-up listing throws MuxUnavailable, not a raw TypeError, and closes the split's shell", async () => {
  const x = setup();
  x.addRun("r1");
  x.addRun("r2");
  await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l1" });
  const binPath = join(x.dir, "bin", "cmux");
  const original = readFileSync(binPath, "utf8");
  const brokenSplit = original.replace(
    `if(verb==='split'){\n    const old=s.panes[Number(get('--pane'))];if(!old)return {error:'unknown surface '+(get('--pane')||''),code:1};\n    const pane=addPane(old._screen);const t=addTab(pane,process.env.HOME||process.cwd(),'shell',['sleep','3600']);\n    return {value:{surface:t.surface}};\n  }`,
    `if(verb==='split'){ return {value:{surface: 999999}}; }`,
  );
  assert.notEqual(brokenSplit, original, "the split verb's source must match for this patch to apply");
  writeFileSync(binPath, brokenSplit);
  await assert.rejects(
    x.mux.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l2" }),
    MuxUnavailable,
  );
  const calls = x.logged();
  assert.ok(
    calls.some((c) => c.argv.includes("close-surface") && c.argv[c.argv.indexOf("--surface") + 1] === "999999"),
    "the phantom split surface is closed rather than left behind",
  );
});

test("alive wraps a list-workspaces failure as MuxUnavailable, never a raw CmuxCallError", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  const binPath = join(x.dir, "bin", "cmux");
  const original = readFileSync(binPath, "utf8");
  // process-info still succeeds; list-workspaces (consulted next, for dead-tab retention) fails with an ordinary server error.
  writeFileSync(binPath, original.replace(
    "if(verb==='list-workspaces')",
    "if(verb==='list-workspaces')return {error:'boom',code:1};if(false)",
  ));
  await assert.rejects(x.mux.alive(ref), MuxUnavailable);
});

test("every call passes a 12 s timeout", async () => {
  const x = setup();
  x.addRun("r1");
  const ref: any = await x.mux.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "l" });
  const slowBin = join(x.dir, "bin", "cmux");
  const original = readFileSync(slowBin, "utf8");
  // Make the fake hang forever on every call, so the adapter's own timeout is what ends a single call.
  writeFileSync(slowBin, original.replace("try{\n  const answer=locked", "setTimeout(()=>{},1<<30);try{\n  const answer=locked"));
  const t0 = Date.now();
  await assert.rejects(x.mux.alive(ref), MuxUnavailable);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 11_000 && elapsed < 20_000, `expected ~12s, took ${elapsed}ms`);
});

test("S53: closePane in the fake kills the runner's group; the run reports error with pane closed", async () => {
  const { makeProject, until } = await import("../helpers/project.ts");
  const { dispatch } = await import("../../src/dispatch/launch.ts");
  const { wait } = await import("../../src/dispatch/wait.ts");

  const p = makeProject();
  p.bin("claude", { sleep: "forever" });
  const fake = fakeCmux(join(p.root, "cmuxbin"));
  const runtimeDir = join(p.root, "cmux-runtime");
  mkdirSync(join(runtimeDir, "cmux-tui-" + process.getuid!()), { recursive: true });
  writeFileSync(join(runtimeDir, "cmux-tui-" + process.getuid!(), "miestro.sock"), "");
  const muxEnv = {
    PATH: [dirname(fake.bin), p.ctx().env.PATH].join(":"),
    HOME: p.root,
    TERM: "xterm",
    XDG_RUNTIME_DIR: runtimeDir,
  };
  const mux = cmuxMux({ env: muxEnv, store: p.store, session: "miestro" });
  const ctx = p.ctx({ mux });

  const d = (await dispatch(ctx, { role: "ts-writer", brief: "x", cwd: p.root, detach: true })) as { run_id: string };
  const id = d.run_id;
  const pid = await until(() => p.store.getAttempt(id, 1)?.pid);
  const ref = p.store.getAttempt(id, 1)!.pane_ref as any;
  fake.closePane(ref.pane);
  const result = await wait(ctx, [id], 20);
  assert.equal(result.pending.length, 0, "the run concluded within 20s");
  const report = result.reports[0] as any;
  assert.equal(report.status, "error");
  assert.match(report.result, /pane closed/);
  await until(() => {
    try { process.kill(-pid, 0); return false; } catch { return true; }
  });
});
