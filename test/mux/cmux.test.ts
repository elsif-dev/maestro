import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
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
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: dir, TERM: "xterm", XDG_RUNTIME_DIR: runtimeDir, ...extraEnv };
  const mux = cmuxMux({ env, store, session: "miestro" });
  const addRun = (id: string, n = 1) => {
    store.insertRun({ id, role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending" });
    store.insertAttempt({ run_id: id, n, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "cmux", log_path: join(dir, `${id}.${n}.jsonl`) });
  };
  const logged = (): Array<{ argv: string[]; env: Record<string, string> }> => readFileSync(join(dir, "bin", "state.json.calls"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const call = (...args: string[]) => spawnSync(fake.bin, ["--socket", socket, "--json", ...args], { encoding: "utf8", env });
  return { dir, fake, store, env, mux, socket, addRun, logged, call };
}
const SLEEP_ARGV = [process.execPath, "-e", "setTimeout(()=>{}, 10000)"];
const host = (x: ReturnType<typeof setup>, id: string, argv = SLEEP_ARGV, env: Record<string, string> = {}, label = id) => x.mux.host({ runId: id, n: 1, argv, cwd: x.dir, env, label }) as Promise<any>;

test("host creates one durable workspace and workers screen with a labelled worker tab", async () => {
  const x = setup(); x.addRun("r1");
  const ref = await host(x, "r1", SLEEP_ARGV, { A: "1" }, "role@tier: l");
  for (const [k, prefix] of [["workspace", "ws"], ["screen", "screen"], ["pane", "pane"], ["surface", "term"], ["tab", "tab"]] as const) assert.match(ref[k], new RegExp(`^${prefix}_[0-9a-f]+$`));
  assert.equal(x.fake.state().workspaces.length, 1);
  const screen = x.fake.state().screens.find((s) => s.name === "workers")!;
  assert.equal(x.fake.state().panes[ref.pane]!._screen, screen.id);
  assert.deepEqual(x.fake.state().panes[ref.pane]!.tabs.map((t) => t.terminal), [ref.surface]);
  assert.equal(x.fake.state().procs[ref.surface]!.command, ["env", "-i", "A=1", ...SLEEP_ARGV].join(" "));
  assert.equal(x.fake.state().panes[ref.pane]!.tabs[0]!.name, "role@tier: l");
  assert.ok(!x.logged().some((c) => c.argv.includes("split")));
});

test("alive, close and malformed refs follow terminal show and close", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  assert.equal(await x.mux.alive(ref), true);
  assert.equal(await x.mux.close(ref), "closed");
  assert.equal(await x.mux.alive(ref), false);
  assert.equal(await x.mux.close(ref), "gone");
  await assert.rejects(x.mux.alive({ workspace: ref.workspace, screen: ref.screen, pane: ref.pane }), MuxUnavailable);
  await assert.rejects(x.mux.alive(null), MuxUnavailable);
});

test("a second host splits a pane, runs env -i, then closes the shell terminal", async () => {
  const x = setup(); x.addRun("r1"); x.addRun("r2");
  const one = await host(x, "r1"); const two = await host(x, "r2", SLEEP_ARGV, { A: "1", B: "2" }, "role@tier: l2");
  assert.equal(one.workspace, two.workspace); assert.notEqual(one.pane, two.pane);
  assert.equal(x.fake.state().screens.filter((s) => s.name === "workers").length, 1);
  const calls = x.logged(); const split = calls.findIndex((c) => c.argv.includes("split"));
  const run = calls.findIndex((c, i) => i > split && c.argv.includes("run") && c.argv.includes("role@tier: l2"));
  const close = calls.findIndex((c, i) => i > run && c.argv.includes("terminal") && c.argv.includes("close"));
  assert.ok(split >= 0 && run > split && close > run);
  assert.deepEqual(calls[run]!.argv.slice(calls[run]!.argv.indexOf("--") + 1), ["env", "-i", "A=1", "B=2", ...SLEEP_ARGV]);
  assert.notEqual(calls[close]!.argv[4], two.surface);
});

test("a concluded run's live pane is reused with a fresh terminal and registry ref", async () => {
  const x = setup(); x.addRun("r1"); x.addRun("r2");
  const one = await host(x, "r1");
  x.store.casRun("r1", { concluded_at: undefined }, { concluded_at: Date.now(), status: "done" });
  const two = await host(x, "r2", SLEEP_ARGV, { A: "1" });
  assert.equal(two.pane, one.pane); assert.notEqual(two.surface, one.surface); assert.notEqual(two.tab, one.tab);
  assert.equal(await x.mux.alive(two), true);
  const rows = x.store.paneRows("cmux").filter((r) => (r.ref as any)?.pane === one.pane);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.run_id, "r2");
  assert.equal((rows[0]!.ref as any).surface, two.surface);
  const runCall = x.logged().find((c) => c.argv.slice(3, 6).join(" ") === `pane ${one.pane} run` && c.argv.includes("r2"));
  assert.ok(runCall);
  assert.deepEqual(runCall.argv.slice(runCall.argv.indexOf("--") + 1), ["env", "-i", "A=1", ...SLEEP_ARGV]);
  assert.ok(!x.logged().some((c) => c.argv.includes("split")));
});

test("the fifth pane rolls over to workers-2", async () => {
  const x = setup(); const refs = [];
  for (let i = 0; i < 5; i++) { x.addRun(`r${i}`); refs.push(await host(x, `r${i}`)); }
  assert.equal(refs.filter((r) => x.fake.state().screens.find((s) => s.id === r.screen)?.name === "workers").length, 4);
  assert.equal(x.fake.state().screens.find((s) => s.id === refs[4]!.screen)?.name, "workers-2");
});

test("a missing screen is recreated", async () => {
  const x = setup(); x.addRun("r1"); x.addRun("r2");
  const one = await host(x, "r1"); x.fake.closePane(one.pane);
  const two = await host(x, "r2");
  assert.notEqual(one.screen, two.screen); assert.equal(await x.mux.alive(two), true);
});

test("exited terminal is not live, including when retained", async () => {
  for (const retained of [false, true]) {
    const x = setup({}, { retainDeadTabs: retained }); x.addRun("r1"); x.addRun("r2");
    const one = await host(x, "r1", [process.execPath, "-e", "setTimeout(()=>{},100)"]);
    for (let i = 0; i < 60; i++) { x.call("tab", "list"); if (!x.fake.state().procs[one.surface] || x.fake.state().procs[one.surface]!.dead) break; await new Promise((r) => setTimeout(r, 20)); }
    assert.equal(await x.mux.alive(one), false);
    x.store.casRun("r1", { concluded_at: undefined }, { concluded_at: Date.now(), status: "done" });
    const two = await host(x, "r2"); assert.notEqual(two.pane, one.pane);
  }
});

test("closed workspace replays its old id and hosts rotate the key", async () => {
  const x = setup(); x.addRun("r1"); x.addRun("r2");
  const one = await host(x, "r1"); assert.equal(x.call("workspace", one.workspace, "close").status, 0);
  const two = await host(x, "r2"); assert.notEqual(two.workspace, one.workspace);
  assert.equal(x.fake.state().workspaces.length, 1);
});

test("concurrent hosts on separate stores converge on one live workspace", async () => {
  const x = setup(); x.addRun("r1"); x.addRun("r2");
  const secondStore = openStore(join(x.dir, "miestro.db")); const second = cmuxMux({ env: x.env, store: secondStore, session: "miestro" });
  const [one, two] = await Promise.all([host(x, "r1"), second.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "r2" })]) as any[];
  assert.equal(one.workspace, two.workspace);
  assert.notEqual(one.pane, two.pane);
  assert.equal(x.fake.state().workspaces.length, 1);
  assert.equal(x.fake.state().screens.filter((s) => s.name === "workers").length, 1);
  secondStore.close();
});

test("concurrent hosts on separate stores converge after closure", async () => {
  const x = setup(); x.addRun("r0"); x.addRun("r1"); x.addRun("r2");
  const initial = await host(x, "r0"); assert.equal(x.call("workspace", initial.workspace, "close").status, 0);
  const secondStore = openStore(join(x.dir, "miestro.db")); const second = cmuxMux({ env: x.env, store: secondStore, session: "miestro" });
  const [one, two] = await Promise.all([host(x, "r1"), second.host({ runId: "r2", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "r2" })]) as any[];
  assert.equal(one.workspace, two.workspace); assert.equal(x.fake.state().workspaces.length, 1); secondStore.close();
});

test("label resolves a legacy ref's tab, and swallows failures", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  const { tab, ...legacy } = ref; await x.mux.label(legacy, "new name");
  assert.equal(x.fake.state().panes[ref.pane]!.tabs.find((t) => t.id === tab)?.name, "new name");
  x.fake.freeze(); await x.mux.label(ref, "ignored");
});

test("transport and ordinary CLI errors in alive become MuxUnavailable", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  const path = join(x.dir, "bin", "cmux"), original = readFileSync(path, "utf8");
  const broken = original.replace("if(scope==='terminal'&&action==='show'){", "if(scope==='terminal'&&action==='show')return error('internal.error','boom',1);if(false){");
  assert.notEqual(broken, original); writeFileSync(path, broken);
  await assert.rejects(x.mux.alive(ref), MuxUnavailable);
  writeFileSync(path, original);
  x.fake.freeze(); await assert.rejects(x.mux.alive(ref), MuxUnavailable);
});


test("missing cmux executable is unavailable", async () => {
  const x = setup(); x.addRun("r1");
  const missing = cmuxMux({ env: x.env, store: x.store, bin: join(x.dir, "no-such-cmux"), session: "miestro" });
  await assert.rejects(missing.host({ runId: "r1", n: 1, argv: SLEEP_ARGV, cwd: x.dir, env: {}, label: "r1" }), MuxUnavailable);
});

test("all calls route through the socket with a clean env; server ensure has four env keys", async () => {
  const x = setup({ CMUX_TUI_SOCKET: "leak", CMUX_MUX_SOCKET: "leak", CLAUDE_CODE_ENTRYPOINT: "cli", HERDR_SESSION: "s" }, { skipSocket: true });
  x.addRun("r1"); await host(x, "r1");
  const calls = x.logged(); assert.deepEqual(calls[0]!.argv, ["server", "ensure", "--session", "miestro"]);
  assert.equal(x.fake.state().screens.filter((s) => s.name === null).length, 0, "empty workspace has no shell screen");
  assert.ok(calls.some((c) => c.argv.slice(3, 6).join(" ") === "workspace create --empty"));
  assert.deepEqual(Object.keys(calls[0]!.env).sort(), ["HOME", "PATH", "TERM", "XDG_RUNTIME_DIR"]);
  for (const c of calls.slice(1)) {
    assert.deepEqual(c.argv.slice(0, 3), ["--socket", x.socket, "--json"]);
    for (const k of ["CMUX_TUI_SOCKET", "CMUX_MUX_SOCKET", "CLAUDE_CODE_ENTRYPOINT", "HERDR_SESSION"]) assert.equal(c.env[k], undefined);
  }
});

test("a missing split pane is reported as MuxUnavailable and its shell closed", async () => {
  const x = setup(); x.addRun("r1"); x.addRun("r2"); await host(x, "r1");
  const path = join(x.dir, "bin", "cmux"), original = readFileSync(path, "utf8");
  const replacement = original.replace("return mutation({workspace_id:sc.workspace,screen_id:sc.id,...addPane(s,sc.id,cwd)})", "return mutation({workspace_id:sc.workspace,screen_id:sc.id,pane_id:'pane_missing',tab_id:'tab_missing',terminal_id:'term_missing'})");
  assert.notEqual(replacement, original); writeFileSync(path, replacement);
  await assert.rejects(host(x, "r2"), MuxUnavailable);
  assert.ok(x.logged().some((c) => c.argv.includes("term_missing") && c.argv.includes("close")));
});

test("a timed-out pane run's error message redacts env -i K=V argv values", async () => {
  const x = setup(); x.addRun("r1");
  const path = join(x.dir, "bin", "cmux"), original = readFileSync(path, "utf8");
  const broken = original.replace(
    "if(scope==='pane'&&action==='run'){",
    "if(scope==='pane'&&action==='run'){setTimeout(()=>{},1<<30);",
  );
  assert.notEqual(broken, original);
  writeFileSync(path, broken);
  try {
    await assert.rejects(
      host(x, "r1", SLEEP_ARGV, { SECRET: "do-not-leak" }),
      (e: any) => {
        assert.ok(e instanceof MuxUnavailable);
        assert.equal(e.message.includes("do-not-leak"), false);
        assert.match(e.message, /env -i SECRET=\*+/);
        return true;
      },
    );
  } finally {
    writeFileSync(path, original);
  }
});

test("every call has a 12 s timeout", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  const path = join(x.dir, "bin", "cmux"), original = readFileSync(path, "utf8");
  writeFileSync(path, original.replace("try{const result=locked", "setTimeout(()=>{},1<<30);try{const result=locked"));
  const start = Date.now(); await assert.rejects(x.mux.alive(ref), MuxUnavailable);
  assert.ok(Date.now() - start >= 11_000 && Date.now() - start < 20_000);
});

test("the cmux multiplexer advertises the agent capability", () => {
  const x = setup();
  assert.deepEqual([...x.mux.capabilities], ["agent", "notify"]);
});

test("agentEvent emits the exact native event command and swallows errors", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  await x.mux.agentEvent!(ref, { source: "claude", event: "SessionStart" });
  assert.deepEqual(x.logged().at(-1)!.argv.slice(3), ["agent", "hook", "emit", "--source", "claude", "--event", "SessionStart", "--terminal", ref.surface]);
  assert.equal(x.fake.state().agents[ref.surface]!.state, "idle");
  await assert.doesNotReject(x.mux.agentEvent!(null, { source: "claude", event: "Stop" }));
  await x.mux.close(ref);
  await assert.doesNotReject(x.mux.agentEvent!(ref, { source: "claude", event: "Stop" }));
});

test("notify creates a notification with explicit level and swallows errors", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  await x.mux.notify!(ref, { title: "miestro: asks", body: "question?", level: "warning" });
  assert.deepEqual(x.logged().at(-1)!.argv.slice(3), ["notification", "create", "--title", "miestro: asks", "--body", "question?", "--level", "warning"]);
  assert.equal(JSON.parse(x.call("notification", "list").stdout)[0].level, "warning");
  x.fake.freeze();
  await assert.doesNotReject(x.mux.notify!(ref, { title: "x", body: "y", level: "error" }));
});

test("reportAgent issues agent report with the surface and state, and agent list shows it", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  await x.mux.reportAgent!(ref, "working");
  const call = x.logged().at(-1)!;
  assert.deepEqual(call.argv.slice(3), ["agent", "report", "--terminal", ref.surface, "--state", "working", "--source", "socket"]);
  const agents = x.call("agent", "list");
  assert.deepEqual(JSON.parse(agents.stdout), [{ id: `agent_${ref.surface}`, terminal_id: ref.surface, state: "working", source: "socket", updated_at_ms: x.fake.state().agents[ref.surface]!.updated_at_ms }]);
});

test("the fake rejects an invalid state or source with usage.invalid", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  const badState = x.call("agent", "report", "--terminal", ref.surface, "--state", "nope", "--source", "socket");
  assert.equal(badState.status, 1);
  assert.deepEqual(JSON.parse(badState.stderr), { code: "usage.invalid", details: {}, message: "--state must be one of working, blocked, idle, done, unknown", retryable: false });
  const badSource = x.call("agent", "report", "--terminal", ref.surface, "--state", "working", "--source", "nope");
  assert.equal(badSource.status, 1);
  assert.deepEqual(JSON.parse(badSource.stderr), { code: "usage.invalid", details: {}, message: "--source must be one of hook, socket", retryable: false });
});

test("reportAgent swallows a gone-terminal error from the fake", async () => {
  const x = setup(); x.addRun("r1"); const ref = await host(x, "r1");
  await x.mux.close(ref);
  await assert.doesNotReject(x.mux.reportAgent!(ref, "working"));
});

test("closing a fake pane makes a dispatched run report pane closed", async () => {
  const { makeProject, until } = await import("../helpers/project.ts");
  const { dispatch } = await import("../../src/dispatch/launch.ts");
  const { wait } = await import("../../src/dispatch/wait.ts");
  const p = makeProject(); p.bin("claude", { sleep: "forever" });
  const fake = fakeCmux(join(p.root, "cmuxbin")), runtimeDir = join(p.root, "cmux-runtime");
  mkdirSync(join(runtimeDir, "cmux-tui-" + process.getuid!()), { recursive: true });
  writeFileSync(join(runtimeDir, "cmux-tui-" + process.getuid!(), "miestro.sock"), "");
  const mux = cmuxMux({ env: { PATH: [dirname(fake.bin), p.ctx().env.PATH].join(":"), HOME: p.root, TERM: "xterm", XDG_RUNTIME_DIR: runtimeDir }, store: p.store, session: "miestro" });
  const ctx = p.ctx({ mux }); const d = await dispatch(ctx, { role: "ts-writer", brief: "x", cwd: p.root, detach: true }) as { run_id: string };
  const pid = await until(() => p.store.getAttempt(d.run_id, 1)?.pid);
  const ref = p.store.getAttempt(d.run_id, 1)!.pane_ref as any; fake.closePane(ref.pane);
  const result = await wait(ctx, [d.run_id], 20);
  assert.equal(result.pending.length, 0); assert.equal((result.reports[0] as any).status, "error");
  assert.match((result.reports[0] as any).result, /pane closed/);
  await until(() => { try { process.kill(-pid, 0); return false; } catch { return true; } });
});
