import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeClock, makeProject } from "../helpers/project.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { ensureQueueSession, heartbeat, STALE_MS } from "../../src/queue/session.ts";

type FakeMux = Multiplexer & {
  opens: unknown[];
  starts: Array<{ ref: unknown; cwd: string; argv: string[] }>;
  closes: unknown[];
};

function fakeMux(o: {
  alive?: (ref: unknown) => Promise<boolean>;
  controller?: boolean;
  startController?: (ref: unknown, opts: { cwd: string; argv: string[]; env: Record<string, string> }) => Promise<void>;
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
    async openWorktree(): Promise<unknown> {
      const ref = { ws: opens.length };
      opens.push(ref);
      return ref;
    },
    startController: o.startController ?? (async (ref: unknown, opts: { cwd: string; argv: string[]; env: Record<string, string> }) => {
      starts.push({ ref, cwd: opts.cwd, argv: opts.argv });
    }),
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
  assert.equal(lock!.workspace, JSON.stringify(mux.opens[0]));
});

test("an alive workspace returns running with the session name", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ alive: async () => true });
  project.store.mergeQueue.setLock({ session: "controller-7", workspace: JSON.stringify({ ws: 0 }), heartbeat_at: clock.now() });
  const ctx = project.ctx({ mux, now: clock.now });
  const result = await ensureQueueSession(ctx);
  assert.deepEqual(result, { status: "running", session: "controller-7" });
  assert.equal(mux.starts.length, 0);
});

test("a dead workspace starts a new session and resets active entries", async () => {
  const project = makeProject();
  const clock = fakeClock(1_000);
  const mux = fakeMux({ alive: async () => false });
  project.store.mergeQueue.setLock({ session: "controller-7", workspace: JSON.stringify({ ws: 0 }), heartbeat_at: clock.now() });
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
  project.store.mergeQueue.setLock({ session: "controller-7", workspace: JSON.stringify({ ws: 0 }), heartbeat_at: clock.now() });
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
  project.store.mergeQueue.setLock({ workspace: JSON.stringify({ ws: 0 }), heartbeat_at: clock.now() });
  const ctx = project.ctx({ mux, now: clock.now });
  clock.advance(500);
  heartbeat(ctx, "controller-9");
  const lock = project.store.mergeQueue.lock();
  assert.equal(lock!.session, "controller-9");
  assert.equal(lock!.heartbeat_at, 1_500);
  assert.equal(lock!.workspace, JSON.stringify({ ws: 0 }));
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

