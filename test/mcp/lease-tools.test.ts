/**
 * Planned API (src/mcp/tools.ts, src/mcp/worker.ts). Neither export exists yet; this file's
 * imports fail at load (ESM) until Task 7 lands them.
 *
 *   // src/mcp/tools.ts
 *   export type ControllerLeaseDeps = {
 *     dbPath: string; leaseDeps: LeaseDeps; cap: number | undefined; maxWaitS: number | undefined;
 *     sizeReader: HistoryReader; parentPid: number;
 *   };
 *   export function createServer(getCtx, cwd?, bugEnv?, openDeps?, stale?, lease?: ControllerLeaseDeps): McpServer;
 *
 *   // src/mcp/worker.ts
 *   export type WorkerLeaseDeps = { dbPath: string; leaseDeps: LeaseDeps; cap: number | undefined; maxWaitS: number | undefined; sizeReader: HistoryReader };
 *   // Deps (the existing createWorkerServer parameter type) gains: lease?: WorkerLeaseDeps
 *   export function createWorkerServer(d: Deps): McpServer;
 *
 * Both registrations expose `lease_acquire` ({command: string}), `lease_poll`/`lease_cancel`/
 * `lease_release` ({lease_id: number}, a positive safe integer), with the four descriptions
 * below copied verbatim from architecture.md's Interfaces table. The controller derives its
 * owner key from its Claude session (see lease-owner.test.ts, #225) and its holder from `parentPid`/`leaseDeps.procStart`/
 * `leaseDeps.bootId`, captured once. The worker derives its owner key from the token-bound run
 * and its holder from that run's stored live attempt pid/pid_start in `Store`, re-resolved on
 * every call. Neither `owner_key` nor `proof` ever appears in a tool response.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer, type ControllerLeaseDeps } from "../../src/mcp/tools.ts";
import { createWorkerServer, type WorkerLeaseDeps } from "../../src/mcp/worker.ts";
import type { LeaseDeps } from "../../src/lease/db.ts";
import type { HistoryReader } from "../../src/lease/size.ts";
import { mintToken } from "../../src/inbox/tokens.ts";
import type { Run } from "../../src/store/store.ts";
import { fakeClock, makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

const SKILL_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugin", "skills", "maestro-dispatch", "SKILL.md");

const DESCRIPTIONS = {
  lease_acquire: "Acquire capacity before running this heavy command yourself. Returns `granted` or `queued`; queued requests do not block this call. If queued, do not run the command; poll with `lease_poll` or cancel if you no longer need it. Run the command once only after grant, then call `lease_release` as soon as it ends. If the response was lost, repeat acquire with the same command to recover the same active id. Never hold one lease while waiting for another.",
  lease_poll: "Check your own lease. While queued, poll about every 30 seconds or between other useful work; each poll costs an agent model turn. Cancel if the command is no longer needed. Run the command only after `granted`, once, and release immediately after it ends. A terminal state such as `cancelled`, `expired`, or `reclaimed` means do not run under that id.",
  lease_cancel: "Remove your queued request when you no longer need the command. This works only while queued; if already granted, finish or stop the command as appropriate and call `lease_release`. A repeated cancel can recover its `cancelled` receipt after a lost response.",
  lease_release: "Release your granted lease immediately after its command ends, including when the command failed. This works only for a granted lease; if queued, call `lease_cancel`. A repeated release can recover its `released` receipt after a lost response.",
};

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id, role: "worker", requested_tier: "sonnet", label: "l", tags: {}, brief_path: "b", checkout: "/checkout/worker",
    cwd: "w", timeout_s: 3600, deadline_at: Date.now() + 3_600_000, created_at: Date.now(), status: "running", ...overrides,
  };
}

function leaseFixture() {
  const root = tempDir("maestro-lease-mcp-");
  const home = join(root, "home");
  mkdirSync(join(home, ".maestro"), { recursive: true, mode: 0o700 });
  const dbPath = join(home, ".maestro", "leases.db");
  const clock = fakeClock(1_000);
  const starts = new Map<number, string>([[401, "401"], [402, "402"], [501, "501"]]);
  const leaseDeps: LeaseDeps = {
    env: { HOME: home },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => starts.get(pid) ?? null,
    bootId: () => "boot-a",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  const sizeReader: HistoryReader = () => [];
  return { dbPath, clock, starts, leaseDeps, sizeReader };
}

function controllerLease(fx: ReturnType<typeof leaseFixture>, parentPid: number, cap: number | undefined = 1): ControllerLeaseDeps {
  return { dbPath: fx.dbPath, leaseDeps: fx.leaseDeps, cap, maxWaitS: undefined, sizeReader: fx.sizeReader, parentPid };
}

function workerLease(fx: ReturnType<typeof leaseFixture>, cap: number | undefined = 1): WorkerLeaseDeps {
  return { dbPath: fx.dbPath, leaseDeps: fx.leaseDeps, cap, maxWaitS: undefined, sizeReader: fx.sizeReader };
}

/** Links a server in-process and returns a tiny JSON-RPC harness over it. */
function link(server: { connect: (t: unknown) => Promise<void> }) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (m: any) => void>();
  client.onmessage = (message: any) => { if ("id" in message) pending.get(Number(message.id))?.(message); };
  let id = 0;
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve) => {
    const next = ++id;
    pending.set(next, resolve);
    void client.send({ jsonrpc: "2.0", id: next, method, params });
  });
  const init = async () => {
    const r = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.ok(r.result, JSON.stringify(r));
    await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  };
  const call = (name: string, args: unknown) => request("tools/call", { name, arguments: args });
  const list = () => request("tools/list", {});
  const start = async () => { await server.connect(transport); await init(); };
  const close = () => client.close();
  return { request, call, list, start, close };
}

function rawRow(dbPath: string, id: number): Record<string, unknown> | undefined {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare("SELECT * FROM lease WHERE id = ?").get(id) as Record<string, unknown> | undefined; }
  finally { db.close(); }
}

test("F5 S11 both servers expose the four lease tools with byte-identical descriptions and schemas", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  const controller = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 501)));
  await controller.start();
  t.after(controller.close);

  const token = mintToken(p.store, "worker-run", Date.now());
  p.store.insertRun(run("worker-run"));
  const worker = link(createWorkerServer({ store: p.store, token, now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx) } as any));
  await worker.start();
  t.after(worker.close);

  const controllerTools = (await controller.list()).result.tools;
  const workerTools = (await worker.list()).result.tools;
  const names = ["lease_acquire", "lease_poll", "lease_cancel", "lease_release"] as const;
  for (const name of names) {
    const onController = controllerTools.find((tool: any) => tool.name === name);
    const onWorker = workerTools.find((tool: any) => tool.name === name);
    assert.ok(onController, `controller must expose ${name}`);
    assert.ok(onWorker, `worker must expose ${name}`);
    assert.equal(onController.description, DESCRIPTIONS[name], name);
    assert.equal(onWorker.description, DESCRIPTIONS[name], name);
    assert.deepEqual(onController.inputSchema, onWorker.inputSchema, `${name} schema must match across servers`);
  }
  const acquireSchema = controllerTools.find((tool: any) => tool.name === "lease_acquire").inputSchema;
  assert.deepEqual(Object.keys(acquireSchema.properties), ["command", "kind"]);
  assert.equal(acquireSchema.additionalProperties, false, "lease_acquire must use a strict object schema");
  const pollSchema = controllerTools.find((tool: any) => tool.name === "lease_poll").inputSchema;
  assert.deepEqual(Object.keys(pollSchema.properties), ["lease_id"]);
  assert.equal(pollSchema.additionalProperties, false, "lease_poll must use a strict object schema");
});

test("F5 S11 strict schemas reject extra fields and non-positive-safe-integer lease ids", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  const controller = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 501)));
  await controller.start();
  t.after(controller.close);

  const extra = await controller.call("lease_acquire", { command: "npm run build", extra: true });
  assert.ok(extra.error !== undefined || extra.result?.isError === true, JSON.stringify(extra));

  for (const bad of [-1, 1.5, 0]) {
    const result = await controller.call("lease_poll", { lease_id: bad });
    assert.ok(result.error !== undefined || result.result?.isError === true, `lease_id ${bad}: ${JSON.stringify(result)}`);
  }
});

test("F5 S1/S11 acquire returns structured grant/queue results without owner_key or proof", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  const a = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 501)));
  await a.start();
  t.after(a.close);
  const b = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 502)));
  await b.start();
  t.after(b.close);
  fx.starts.set(502, "502");

  const granted = await a.call("lease_acquire", { command: "npm run build" });
  assert.equal(granted.result.isError, undefined, JSON.stringify(granted));
  assert.deepEqual(granted.result.structuredContent, { lease_id: granted.result.structuredContent.lease_id, state: "granted" });
  const queued = await b.call("lease_acquire", { command: "npm run build" });
  assert.equal(queued.result.isError, undefined, JSON.stringify(queued));
  assert.equal(queued.result.structuredContent.state, "queued");
  assert.equal(queued.result.structuredContent.lease_position, 1);
  assert.equal(typeof queued.result.structuredContent.lease_wait_s, "number");
  for (const value of [granted, queued]) {
    assert.equal("owner_key" in value.result.structuredContent, false);
    assert.equal("proof" in value.result.structuredContent, false);
    assert.doesNotMatch(value.result.content[0].text, /owner_key|proof/);
  }
});

test("F5 S5/S11 two controller sessions are isolated; a worker token cannot see a controller's id", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  const a = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 501)));
  await a.start();
  t.after(a.close);
  const b = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 502)));
  await b.start();
  t.after(b.close);
  fx.starts.set(502, "502");

  const granted = await a.call("lease_acquire", { command: "npm run build" });
  const leaseId = granted.result.structuredContent.lease_id;

  const foreign = await b.call("lease_poll", { lease_id: leaseId });
  assert.equal(foreign.result.isError, true);
  assert.equal(foreign.result.content[0].text, "lease unavailable to this owner");

  const unknownForeign = await b.call("lease_poll", { lease_id: 999999 });
  assert.equal(unknownForeign.result.isError, true);
  assert.equal(unknownForeign.result.content[0].text, foreign.result.content[0].text, "foreign and unknown ids must share the identical error");

  p.store.insertRun(run("worker-run-x"));
  const token = mintToken(p.store, "worker-run-x", Date.now());
  const worker = link(createWorkerServer({ store: p.store, token, now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx) } as any));
  await worker.start();
  t.after(worker.close);
  const fromWorker = await worker.call("lease_poll", { lease_id: leaseId });
  assert.equal(fromWorker.result.isError, true);
  assert.equal(fromWorker.result.content[0].text, "lease unavailable to this owner");
});

test("F5 S5/S11 two worker sessions are isolated; foreign and unknown ids share the identical error", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  fx.starts.set(403, "403");

  p.store.insertRun(run("worker-run-x"));
  p.store.insertAttempt({
    run_id: "worker-run-x", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", log_path: "lx", launched_at: Date.now(), pid: 401, pid_start: Number(fx.starts.get(401)),
  } as any);
  const tokenX = mintToken(p.store, "worker-run-x", Date.now());
  const workerX = link(createWorkerServer({ store: p.store, token: tokenX, now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx) } as any));
  await workerX.start();
  t.after(workerX.close);

  p.store.insertRun(run("worker-run-y"));
  p.store.insertAttempt({
    run_id: "worker-run-y", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", log_path: "ly", launched_at: Date.now(), pid: 403, pid_start: Number(fx.starts.get(403)),
  } as any);
  const tokenY = mintToken(p.store, "worker-run-y", Date.now());
  const workerY = link(createWorkerServer({ store: p.store, token: tokenY, now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx) } as any));
  await workerY.start();
  t.after(workerY.close);

  const granted = await workerX.call("lease_acquire", { command: "npm run build" });
  assert.equal(granted.result.isError, undefined, JSON.stringify(granted));
  const leaseId = granted.result.structuredContent.lease_id;

  const polledByY = await workerY.call("lease_poll", { lease_id: leaseId });
  assert.equal(polledByY.result.isError, true);
  assert.equal(polledByY.result.content[0].text, "lease unavailable to this owner");

  const cancelledByY = await workerY.call("lease_cancel", { lease_id: leaseId });
  assert.equal(cancelledByY.result.isError, true);
  assert.equal(cancelledByY.result.content[0].text, "lease unavailable to this owner");

  const releasedByY = await workerY.call("lease_release", { lease_id: leaseId });
  assert.equal(releasedByY.result.isError, true);
  assert.equal(releasedByY.result.content[0].text, "lease unavailable to this owner");

  const unknownByY = await workerY.call("lease_poll", { lease_id: 999999 });
  assert.equal(unknownByY.result.isError, true);
  assert.equal(unknownByY.result.content[0].text, "lease unavailable to this owner");
  assert.equal(unknownByY.result.content[0].text, polledByY.result.content[0].text, "foreign and unknown ids must share the identical error");

  // X still holds its own lease; Y's refused calls did not disturb it.
  const stillGranted = await workerX.call("lease_poll", { lease_id: leaseId });
  assert.equal(stillGranted.result.isError, undefined, JSON.stringify(stillGranted));
  assert.equal(stillGranted.result.structuredContent.state, "granted");
});

test("F5 S6/S11 the stored holder is the injected controller parent, not the test process pid", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  const controller = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 501)));
  await controller.start();
  t.after(controller.close);
  const granted = await controller.call("lease_acquire", { command: "npm run build" });
  const row = rawRow(fx.dbPath, granted.result.structuredContent.lease_id);
  assert.ok(row);
  assert.equal(Number(row!.holder_pid), 501);
  assert.equal(String(row!.holder_start), "501");
  assert.notEqual(Number(row!.holder_pid), process.pid);
});

test("F5 S6/S11 the stored holder is the worker's live attempt, not the test process pid", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  p.store.insertRun(run("worker-run-holder"));
  p.store.insertAttempt({
    run_id: "worker-run-holder", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", log_path: "l", launched_at: Date.now(), pid: 402, pid_start: Number(fx.starts.get(402)),
  } as any);
  const token = mintToken(p.store, "worker-run-holder", Date.now());
  const worker = link(createWorkerServer({ store: p.store, token, now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx) } as any));
  await worker.start();
  t.after(worker.close);
  const granted = await worker.call("lease_acquire", { command: "npm run build" });
  assert.equal(granted.result.isError, undefined, JSON.stringify(granted));
  const row = rawRow(fx.dbPath, granted.result.structuredContent.lease_id);
  assert.ok(row);
  assert.equal(Number(row!.holder_pid), 402);
  assert.equal(String(row!.holder_start), "402");
  assert.notEqual(Number(row!.holder_pid), process.pid);
  assert.equal(row!.run_id, "worker-run-holder");
});

test("F5 S11 errors render as MCP tool errors with the exact approved next-action text", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  const controller = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, controllerLease(fx, 501)));
  await controller.start();
  t.after(controller.close);
  const granted = await controller.call("lease_acquire", { command: "npm run build" });
  const leaseId = granted.result.structuredContent.lease_id;
  const released = await controller.call("lease_cancel", { lease_id: leaseId });
  assert.equal(released.result.isError, true);
  assert.equal(released.result.content[0].text, "lease already granted; call lease_release");
});

test("F5 S12 the maestro-dispatch skill instructs the controller on the full explicit lease sequence", () => {
  const skill = readFileSync(SKILL_PATH, "utf8");
  for (const pattern of [
    /lease_acquire/, /lease_poll/, /lease_cancel/, /lease_release/,
    /queued/i, /do not run|never run.*command/i, /once/i, /release/i,
    /fail|failure/i, /lost|retry|repeat/i, /never hold one lease while waiting for another|nested/i,
  ]) {
    assert.match(skill, pattern, `maestro-dispatch SKILL.md missing guidance matching ${pattern}`);
  }
});

test("#235 a worker's lease_acquire takes priority 1 from its trusted run record (queue child) and 0 otherwise", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  fx.starts.set(403, "403");
  fx.starts.set(404, "404");
  const cases = [
    { id: "queue-child-tag", pid: 401, over: { tags: { queue_child_of: "queue-run" } }, expected: 1 },
    { id: "queue-child-priority", pid: 402, over: { lease_priority: 1 }, expected: 1 },
    { id: "routine", pid: 403, over: {}, expected: 0 },
    { id: "caller-tagged", pid: 404, over: { tags: { reviews: "queue-run", priority: "1" } }, expected: 0 },
  ];
  for (const c of cases) {
    p.store.insertRun(run(c.id, c.over as Partial<Run>));
    p.store.insertAttempt({
      run_id: c.id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
      mux: "none", log_path: `l-${c.id}`, launched_at: Date.now(), pid: c.pid, pid_start: Number(fx.starts.get(c.pid)),
    } as any);
    const worker = link(createWorkerServer({ store: p.store, token: mintToken(p.store, c.id, Date.now()), now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx, 24) } as any));
    await worker.start();
    t.after(worker.close);
    const acquired = await worker.call("lease_acquire", { command: "npm run build" });
    assert.equal(acquired.result.isError, undefined, JSON.stringify(acquired));
    assert.equal(rawRow(fx.dbPath, acquired.result.structuredContent.lease_id)?.priority, c.expected, c.id);
  }
});

test("#330 a launched worker acquires before the controller's first wait flips its run from pending to running", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  for (const [id, status, pid] of [["worker-330-pending", "pending", 401], ["worker-330-input", "input_required", 402]] as const) {
    p.store.insertRun(run(id, { status }));
    p.store.insertAttempt({
      run_id: id, n: 1, tier: "free-cloud", runtime: "grok", model: "m", argv: [], env: {},
      mux: "none", log_path: "l", launched_at: Date.now(), pid, pid_start: Number(fx.starts.get(pid)),
    } as any);
    const worker = link(createWorkerServer({ store: p.store, token: mintToken(p.store, id, Date.now()), now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx) } as any));
    await worker.start();
    t.after(worker.close);
    const granted = await worker.call("lease_acquire", { command: `npm run test:file -- test/${id}.test.ts`, kind: "file" });
    assert.equal(granted.result.isError, undefined, `${status}: ${JSON.stringify(granted)}`);
    assert.equal(rawRow(fx.dbPath, granted.result.structuredContent.lease_id)!.run_id, id);
  }
});

test("#330 a worker whose run is waiting on its host lease, or already concluded, still has no live attempt", async (t) => {
  const fx = leaseFixture();
  const p = makeProject();
  for (const [id, status] of [["worker-330-waiting", "waiting_lease"], ["worker-330-done", "done"]] as const) {
    p.store.insertRun(run(id, { status }));
    p.store.insertAttempt({
      run_id: id, n: 1, tier: "free-cloud", runtime: "grok", model: "m", argv: [], env: {},
      mux: "none", log_path: "l", launched_at: Date.now(), pid: 401, pid_start: Number(fx.starts.get(401)),
    } as any);
    const worker = link(createWorkerServer({ store: p.store, token: mintToken(p.store, id, Date.now()), now: fx.clock.now, runsDir: p.runsDir, askWaitMs: 1_000, lease: workerLease(fx) } as any));
    await worker.start();
    t.after(worker.close);
    const refused = await worker.call("lease_acquire", { command: "npm run build" });
    assert.equal(refused.result.isError, true, status);
    assert.match(refused.result.content[0].text, /worker run has no live attempt/);
  }
});
