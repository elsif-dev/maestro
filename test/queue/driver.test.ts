import { test } from "node:test";
import assert from "node:assert/strict";
import { queueStop } from "../../src/queue/ops.ts";

test("queueStop verifies stored pid and process start identity before signalling", async () => {
  const calls: string[] = [];
  const ctx: any = { now: () => 1000, store: { mergeQueue: { lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", pane_ref: "pane", generation: 3 }), setLock: (x: any) => calls.push(`lock:${x.state}`) } }, mux: { close: async () => calls.push("close") } };
  const result = await queueStop(ctx, { processAlive: async (pid: number, start: string) => { calls.push(`identity:${pid}:${start}`); return true; } });
  assert.equal(calls[0], "identity:42:start-42"); assert.ok(calls.includes("lock:legacy")); assert.equal(result.outcome, "stopped");
});

test("queueStop reports stopped, already_gone, and unknown distinctly", async () => {
  const make = (lock: any) => ({ now: () => 1000, store: { mergeQueue: { lock: () => lock, setLock() {} } }, mux: { close: async () => {} } });
  assert.deepEqual(await queueStop(make(undefined) as any), { outcome: "already_gone" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => false }), { outcome: "unknown" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => "unknown" }), { outcome: "unknown" });
  assert.deepEqual(await queueStop(make({ state: "running", driver_pid: 2, driver_start: "x" }) as any, { processAlive: async () => true }), { outcome: "stopped" });
});

test("queueStop clears the lock and attempts both cleanup steps when either fails", async () => {
  for (const failingStep of ["stop", "close"] as const) {
    const calls: string[] = [];
    const ctx: any = {
      now: () => 1000,
      store: {
        mergeQueue: {
          lock: () => ({ state: "running", driver_pid: 42, driver_start: "start-42", generation: 3, run_id: "run", pane_ref: "pane" }),
          setLock: (lock: any) => calls.push(`lock:${lock.state}:${lock.generation}`),
        },
        getRun: () => {
          calls.push("stop");
          if (failingStep === "stop") throw new Error("stop failed");
          return undefined;
        },
      },
      mux: { close: async () => {
        calls.push("close");
        if (failingStep === "close") throw new Error("close failed");
        return "closed";
      } },
    };
    assert.deepEqual(await queueStop(ctx, { processAlive: async () => true }), { outcome: "unknown" });
    assert.deepEqual(calls, ["lock:legacy:4", "stop", "close"]);
  }
});
