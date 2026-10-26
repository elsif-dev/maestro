import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fakeClock, makeProject } from "../helpers/project.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
import { herdrMux, type HerdrRef } from "../../src/mux/herdr.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { ensureQueueSession, heartbeat, STALE_MS } from "../../src/queue/session.ts";

const QUEUE_PANE = { session: null, workspace: "w0", tab: "t1", pane: "p1", terminal: "term_queue" };

type FakeMux = Multiplexer & {
  opens: unknown[];
  starts: Array<{ ref: unknown; cwd: string; argv: string[] }>;
  closes: unknown[];
};

function fakeMux(o: {
  alive?: (ref: unknown) => Promise<boolean>;
  controller?: boolean;
  startController?: (ref: unknown, opts: { cwd: string; argv: string[]; env: Record<string, string> }) => Promise<unknown>;
  findController?: (o: { cwd: string; label: string }) => Promise<unknown | undefined>;
  created?: boolean;
} = {}): FakeMux {
  const opens: unknown[] = [];
  const starts: Array<{ ref: unknown; cwd: string; argv: string[] }> = [];
  const closes: unknown[] = [];
  const base = {
    name: "none" as const,
    capabilities: new Set<never>(),
    async host(): Promise<unknown> { throw new Error("not used"); },
    alive: o.alive ?? (async () => true),
    async close(): Promise<"closed" | "gone"> { return "closed"; },
    async label(): Promise<void> {},
    async closeWorktree(ref: unknown): Promise<"closed" | "gone"> { closes.push(ref); return "closed"; },
    opens,
    starts,
    closes,
  };
  if (o.controller === false) return base as unknown as FakeMux;
  return {
    ...base,
    async openWorkspace(): Promise<unknown> {
      const ref = { session: null, workspace: `w${opens.length}`, created: o.created ?? true };
      opens.push(ref);
      return ref;
    },
    startController: o.startController ?? (async (ref: unknown, opts: { cwd: string; argv: string[]; env: Record<string, string> }) => {
      starts.push({ ref, cwd: opts.cwd, argv: opts.argv });
      return { session: null, workspace: (ref as { workspace: string }).workspace, tab: "t1", pane: "p1", terminal: "term_queue" };
    }),
    ...(o.findController ? { findController: o.findController } : {}),
  } as unknown as FakeMux;
}

test("no lock starts a session and writes the lock", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux();
  const ctx = project.ctx({ mux, now: clock.now });
  const result = await ensureQueueSession(ctx);
  assert.deepEqual(result, { status: "started" });
  assert.equal(mux.starts.length, 1);
  const lock = project.store.mergeQueue.lock();
  assert.ok(lock);
  assert.equal(lock!.workspace, JSON.stringify(QUEUE_PANE));
});

test("findController recovers a live queue pane before opening a workspace", async () => {
  const project = makeProject();
  const mux = fakeMux({ findController: async o => {
    assert.deepEqual(o, { cwd: project.root, label: "merge-queue" });
    return QUEUE_PANE;
  } });
  const active = project.store.mergeQueue.insert({
    pr: 1, branch: "b1", worktree: "/w/1", report_to: "controller", enqueued_at: 1_000,
    state: "testing", updated_at: 1_000,
  });
  assert.deepEqual(await ensureQueueSession(project.ctx({ mux, now: () => 1_000 })), { status: "running" });
  assert.deepEqual(mux.opens, []);
  assert.deepEqual(mux.starts, []);
  assert.equal(project.store.mergeQueue.get(active.id)!.state, "testing");
  assert.deepEqual(project.store.mergeQueue.lock(), { heartbeat_at: 1_000, workspace: JSON.stringify(QUEUE_PANE) });
});

test("unavailable controller discovery falls through to starting the queue", async () => {
  const project = makeProject();
  const mux = fakeMux({ findController: async () => { throw new MuxUnavailable("down"); } });
  assert.deepEqual(await ensureQueueSession(project.ctx({ mux })), { status: "started" });
  assert.equal(mux.opens.length, 1);
});

test("failed start in a reused workspace never closes it", async () => {
  const project = makeProject();
  const mux = fakeMux({ created: false, startController: async () => { throw new Error("boom"); } });
  assert.equal((await ensureQueueSession(project.ctx({ mux }))).status, "manual");
  assert.equal(mux.opens.length, 1);
  assert.deepEqual(mux.closes, []);
});

test("queue reuses the main checkout workspace through a new tab", async () => {
  const project = makeProject();
  const fake = fakeHerdr(join(project.root, "herdr-bin"));
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: project.root };
  const mux = herdrMux({ env, store: project.store, runsDir: project.root, bin: fake.bin });
  assert.equal(spawnSync(fake.bin, ["workspace", "create", "--label", "main", "--cwd", project.root, "--no-focus"], { env, encoding: "utf8" }).status, 0);
  fake.reuseWorkspaceFor(project.root);
  const original = fake.state().panes[0]!;
  assert.equal(spawnSync(fake.bin, ["pane", "report-agent", original.id, "--source", "maestro", "--agent", "claude", "--state", "working"], { env, encoding: "utf8" }).status, 0);
  const before = fake.calls().length;
  const ctx = project.ctx({ mux });
  assert.deepEqual(await ensureQueueSession(ctx), { status: "started" });
  const pane = JSON.parse(project.store.mergeQueue.lock()!.workspace!) as HerdrRef;
  assert.notEqual(pane.pane, original.id);
  assert.equal(pane.workspace, original.workspace);
  assert.equal(fake.state().panes.find(p => p.id === original.id)?.typed.length, 0);
  const calls = fake.calls().slice(before).map(c => c.argv);
  assert.deepEqual(calls.slice(0, 2).map(argv => argv.join(" ")).sort(), ["pane list", "tab list"]);
  assert.equal(calls.some(argv => argv[0] === "tab" && argv[1] === "create"), true);
  assert.equal(calls.some(argv => argv[0] === "pane" && ["run", "close"].includes(argv[1]!) && argv[2] === original.id), false);
  assert.equal(calls.some(argv => argv[0] === "workspace" && argv[1] === "close" && argv[2] === original.workspace), false);
  assert.deepEqual(calls.findLast(argv => argv[0] === "pane" && argv[1] === "run")?.slice(0, 3), ["pane", "run", pane.pane]);
  assert.equal(fake.state().tabs.find(t => t.id === pane.tab)?.number, 2);
  assert.equal(fake.state().workspaces.find(w => w.id === original.workspace)?.label, "main");
  assert.equal(fake.state().agents[original.terminal]?.state, "working");
  assert.equal(project.store.mergeQueue.lock()?.workspace, JSON.stringify(pane));
});

test("merge queue workspace never gets a serve tab and leaves the original pane untouched", async () => {
  const project = makeProject();
  const fake = fakeHerdr(join(project.root, "herdr-bin"));
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: project.root };
  const mux = herdrMux({ env, store: project.store, runsDir: project.root, bin: fake.bin });
  assert.equal(spawnSync(fake.bin, ["workspace", "create", "--label", "main", "--cwd", project.root, "--no-focus"], { env, encoding: "utf8" }).status, 0);
  fake.reuseWorkspaceFor(project.root);
  const original = fake.state().panes[0]!;
  await ensureQueueSession(project.ctx({ mux }));
  assert.equal(fake.state().tabs.some(tab => tab.label === "serve"), false);
  assert.equal(fake.state().panes.find(pane => pane.id === original.id)?.typed.length, 0);
  project.store.close();
});

test("failed queue start does not close an existing main checkout workspace", async () => {
  const project = makeProject();
  const fake = fakeHerdr(join(project.root, "herdr-bin"));
  const env = { PATH: [dirname(fake.bin), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: project.root };
  const mux = herdrMux({ env, store: project.store, runsDir: project.root, bin: fake.bin });
  assert.equal(spawnSync(fake.bin, ["workspace", "create", "--label", "main", "--cwd", project.root, "--no-focus"], { env, encoding: "utf8" }).status, 0);
  fake.reuseWorkspaceFor(project.root);
  const workspace = "w1";
  const original = fake.state().panes.find(p => p.workspace === workspace)!;
  const before = fake.calls().length;
  fake.failRunOnce();
  assert.equal((await ensureQueueSession(project.ctx({ mux }))).status, "manual");
  assert.equal(fake.state().workspaces.some(w => w.id === workspace), true);
  assert.equal(fake.state().panes.find(p => p.id === original.id)?.typed.length, 0);
  const calls = fake.calls().slice(before).map(c => c.argv);
  assert.equal(calls.some(argv => argv[0] === "tab" && argv[1] === "create"), true);
  assert.equal(calls.some(argv => argv[0] === "pane" && ["run", "close"].includes(argv[1]!) && argv[2] === original.id), false);
  assert.equal(calls.some(argv => argv[0] === "workspace" && argv[1] === "close"), false);
  assert.equal(fake.state().workspaces.find(w => w.id === workspace)?.label, "main");
});

test("legacy workspace lock is never alive even with a recent heartbeat", async () => {
  const project = makeProject();
  const mux = fakeMux();
  project.store.mergeQueue.setLock({ workspace: JSON.stringify({ session: null, workspace: "w7Z", root: "term_65e466780d65c2" }), heartbeat_at: 1_000 });
  assert.deepEqual(await ensureQueueSession(project.ctx({ mux, now: () => 1_000 })), { status: "started" });
  assert.equal(mux.starts.length, 1);
});

test("an alive workspace returns running with the session name", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ alive: async () => true });
  project.store.mergeQueue.setLock({ session: "controller-7", workspace: JSON.stringify(QUEUE_PANE), heartbeat_at: clock.now() });
  const ctx = project.ctx({ mux, now: clock.now });
  const result = await ensureQueueSession(ctx);
  assert.deepEqual(result, { status: "running", session: "controller-7" });
  assert.equal(mux.starts.length, 0);
});

test("a dead workspace starts a new session and resets active entries", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ alive: async () => false });
  project.store.mergeQueue.setLock({ session: "controller-7", workspace: JSON.stringify(QUEUE_PANE), heartbeat_at: clock.now() });
  const active = project.store.mergeQueue.insert({
    pr: 1, branch: "b1", worktree: "/w/1", report_to: "controller", enqueued_at: clock.now(),
    state: "testing", updated_at: clock.now(),
  });
  const ctx = project.ctx({ mux, now: clock.now });
  const result = await ensureQueueSession(ctx);
  assert.deepEqual(result, { status: "started" });
  assert.equal(mux.starts.length, 1);
  const entry = project.store.mergeQueue.get(active.id)!;
  assert.equal(entry.state, "queued");
});

test("MuxUnavailable falls back to the heartbeat: fresh is running, stale (>15 min) starts", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ alive: async () => { throw new MuxUnavailable("down"); } });
  project.store.mergeQueue.setLock({ session: "controller-7", workspace: JSON.stringify(QUEUE_PANE), heartbeat_at: clock.now() });
  const ctx = project.ctx({ mux, now: clock.now });
  const fresh = await ensureQueueSession(ctx);
  assert.deepEqual(fresh, { status: "running", session: "controller-7" });
  assert.equal(mux.starts.length, 0);

  clock.advance(STALE_MS + 1);
  const stale = await ensureQueueSession(ctx);
  assert.deepEqual(stale, { status: "started" });
  assert.equal(mux.starts.length, 1);
});

test("a mux without startController returns a manual command", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ controller: false });
  const ctx = project.ctx({ mux, now: clock.now });
  const result = await ensureQueueSession(ctx);
  assert.equal(result.status, "manual");
  assert.ok("command" in result && result.command.includes("claude"));
});

test("a mux with only openWorktree returns a manual command without opening it", async () => {
  const project = makeProject();
  const mux = fakeMux();
  mux.openWorkspace = undefined;
  let opened = false;
  mux.openWorktree = async () => { opened = true; throw new Error("must not open the main checkout"); };
  const result = await ensureQueueSession(project.ctx({ mux }));
  assert.equal(result.status, "manual");
  assert.equal(opened, false);
});

test("two ensureQueueSession calls in a row start once", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux();
  const ctx = project.ctx({ mux, now: clock.now });
  const [first, second] = await Promise.all([ensureQueueSession(ctx), ensureQueueSession(ctx)]);
  const results = [first, second];
  assert.equal(results.filter((r) => r.status === "started").length, 1);
  assert.equal(results.filter((r) => r.status === "running").length, 1);
  assert.equal(mux.starts.length, 1);
});

test("heartbeat records the session name", () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux();
  project.store.mergeQueue.setLock({ workspace: JSON.stringify(QUEUE_PANE), heartbeat_at: clock.now() });
  const ctx = project.ctx({ mux, now: clock.now });
  clock.advance(500);
  heartbeat(ctx, "controller-9");
  const lock = project.store.mergeQueue.lock();
  assert.equal(lock!.session, "controller-9");
  assert.equal(lock!.heartbeat_at, 1_500);
  assert.equal(lock!.workspace, JSON.stringify(QUEUE_PANE));
});

test("an unclaimed manual lock returns the manual command again", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ controller: false });
  const ctx = project.ctx({ mux, now: clock.now });
  const first = await ensureQueueSession(ctx);
  assert.equal(first.status, "manual");

  clock.advance(1_000);
  const second = await ensureQueueSession(ctx);
  assert.equal(second.status, "manual");
  const lock = project.store.mergeQueue.lock();
  assert.equal(lock!.heartbeat_at, 2_000);
});

test("a manual lock becomes running once heartbeat records a session", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ controller: false });
  const ctx = project.ctx({ mux, now: clock.now });
  await ensureQueueSession(ctx);

  clock.advance(1_000);
  heartbeat(ctx, "controller-5");
  const result = await ensureQueueSession(ctx);
  assert.deepEqual(result, { status: "running", session: "controller-5" });
});

test("concurrent claims at the same millisecond start once", async () => {
  const project = makeProject();
  const now = () => 1_000;
  let aliveCalls = 0;
  let releaseGate: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const mux = fakeMux({
    alive: async () => {
      aliveCalls += 1;
      if (aliveCalls === 2) releaseGate();
      await gate;
      return false;
    },
  });
  // A lock that is already dead with no claimant: no workspace to invalidate and no
  // session, at the exact millisecond `now()` still reports. A claim that only sets
  // heartbeat_at to the same value a second caller already saw is, value-for-value,
  // indistinguishable from no claim at all unless the heartbeat is forced to advance.
  project.store.mergeQueue.setLock({ heartbeat_at: now() });
  const ctx = project.ctx({ mux, now });
  const [first, second] = await Promise.all([ensureQueueSession(ctx), ensureQueueSession(ctx)]);
  const results = [first, second];
  assert.equal(results.filter((r) => r.status === "started").length, 1);
  assert.equal(results.filter((r) => r.status === "running").length, 1);
  assert.equal(mux.starts.length, 1);
});

test("a failed controller start closes the opened workspace", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ startController: async () => { throw new Error("boom"); } });
  const ctx = project.ctx({ mux, now: clock.now });
  const result = await ensureQueueSession(ctx);
  assert.equal(result.status, "manual");
  assert.equal(mux.opens.length, 1);
  assert.deepEqual(mux.closes, [mux.opens[0]]);
});

