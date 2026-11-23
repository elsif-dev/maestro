/**
 * #225: a controller keeps ownership of its explicit leases across an MCP reconnect (same Claude
 * process, new server) and across `session restart` (new Claude process resuming the same session id).
 * The owner key is an HMAC of the Claude session id and checkout under a per-user secret stored next to
 * the lease database, so other sessions still get the identical "lease unavailable to this owner".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer, type ControllerLeaseDeps } from "../../src/mcp/tools.ts";
import { controllerOwnerKey } from "../../src/lease/controller-owner.ts";
import type { LeaseDeps } from "../../src/lease/db.ts";
import { fakeClock, makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

function fixture() {
  const root = tempDir("maestro-lease-owner-");
  const home = join(root, "home");
  mkdirSync(join(home, ".maestro"), { recursive: true, mode: 0o700 });
  const dbPath = join(home, ".maestro", "leases.db");
  const clock = fakeClock(1_000);
  const starts = new Map<number, string>([[501, "501"], [502, "502"], [503, "503"]]);
  const leaseDeps: LeaseDeps = {
    env: { HOME: home },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => starts.get(pid) ?? null,
    bootId: () => "boot-a",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  return { home, dbPath, starts, leaseDeps };
}

function lease(fx: ReturnType<typeof fixture>, parentPid: number, sessionId: string | undefined): ControllerLeaseDeps {
  return { dbPath: fx.dbPath, leaseDeps: fx.leaseDeps, cap: 1, maxWaitS: undefined, sizeReader: () => [], parentPid, ...(sessionId !== undefined ? { sessionId } : {}) };
}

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
  const start = async () => {
    await server.connect(transport);
    const r = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.ok(r.result, JSON.stringify(r));
    await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  };
  const call = async (name: string, args: unknown) => (await request("tools/call", { name, arguments: args })).result;
  return { call, start, close: () => client.close() };
}

function row(dbPath: string, id: number): Record<string, unknown> | undefined {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare("SELECT * FROM lease WHERE id = ?").get(id) as Record<string, unknown> | undefined; }
  finally { db.close(); }
}

test("shared controller server resolves caller identity for each lease call", async () => {
  const fx = fixture();
  const p = makeProject();
  let calls = 0;
  const server = createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1"), () => {
    calls++;
    return { cwd: p.root, checkout: p.root, sessionId: `session-${calls}` };
  });
  const client = link(server);
  await client.start();
  await client.call("lease_poll", { lease_id: 1 });
  await client.call("lease_poll", { lease_id: 1 });
  assert.equal(calls, 2);
  await client.close();
});

test("session identity resolver does not adopt the daemon pid as the lease holder", async () => {
  const fx = fixture();
  const p = makeProject();
  const before = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await before.start();
  const id = (await before.call("lease_acquire", { command: "npm run build" })).structuredContent.lease_id;
  await before.close();
  assert.equal(row(fx.dbPath, id)?.holder_pid, 501);

  const shared = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 502, "session-1"), () => ({
    cwd: p.root, checkout: p.root, sessionId: "session-1",
  })));
  await shared.start();
  await shared.call("lease_poll", { lease_id: id });
  assert.equal(row(fx.dbPath, id)?.holder_pid, 501, "session-only identity must not stamp the daemon pid onto the lease");
  await shared.close();
});

test("#225 after an MCP reconnect the same session can poll and release a lease acquired before it", async () => {
  const fx = fixture();
  const p = makeProject();
  const before = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await before.start();
  const granted = await before.call("lease_acquire", { command: "npm run build" });
  assert.equal(granted.isError, undefined, JSON.stringify(granted));
  const id = granted.structuredContent.lease_id;
  await before.close();
  assert.equal(row(fx.dbPath, id)?.state, "granted", "closing the MCP server must not drop the session's lease");

  const after = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await after.start();
  assert.deepEqual((await after.call("lease_poll", { lease_id: id })).structuredContent, { lease_id: id, state: "granted" });
  assert.deepEqual((await after.call("lease_release", { lease_id: id })).structuredContent, { lease_id: id, state: "released" });
  await after.close();
});

test("#225 without a session id the owner is still stable across a reconnect to the same Claude process", async () => {
  const fx = fixture();
  const p = makeProject();
  const before = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, undefined)));
  await before.start();
  const id = (await before.call("lease_acquire", { command: "npm run build" })).structuredContent.lease_id;
  await before.close();

  const after = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, undefined)));
  await after.start();
  assert.deepEqual((await after.call("lease_release", { lease_id: id })).structuredContent, { lease_id: id, state: "released" });
  await after.close();
});

test("#225 after session restart the resumed Claude process adopts and can release its pre-restart lease", async () => {
  const fx = fixture();
  const p = makeProject();
  const before = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await before.start();
  const id = (await before.call("lease_acquire", { command: "npm run build" })).structuredContent.lease_id;
  await before.close();
  fx.starts.delete(501); // the old Claude process has exited

  const resumed = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 502, "session-1")));
  await resumed.start();
  assert.equal(Number(row(fx.dbPath, id)?.holder_pid), 502, "the resumed process holds the lease, so it is not reclaimed as dead");
  assert.deepEqual((await resumed.call("lease_poll", { lease_id: id })).structuredContent, { lease_id: id, state: "granted" });
  assert.deepEqual((await resumed.call("lease_release", { lease_id: id })).structuredContent, { lease_id: id, state: "released" });
  await resumed.close();
});

test("#225 another session, or the same session in another checkout, still gets the identical unavailable error", async () => {
  const fx = fixture();
  const p = makeProject();
  const q = makeProject();
  const owner = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await owner.start();
  const id = (await owner.call("lease_acquire", { command: "npm run build" })).structuredContent.lease_id;

  const other = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 502, "session-2")));
  await other.start();
  const elsewhere = link(createServer(() => q.ctx(), q.root, q.ctx().env, undefined, undefined, lease(fx, 503, "session-1")));
  await elsewhere.start();
  for (const server of [other, elsewhere]) {
    for (const tool of ["lease_poll", "lease_release", "lease_cancel"]) {
      const result = await server.call(tool, { lease_id: id });
      assert.equal(result.isError, true, tool);
      assert.equal(result.content[0].text, "lease unavailable to this owner");
    }
  }
  assert.equal(Number(row(fx.dbPath, id)?.holder_pid), 501, "another session's server must not adopt the lease");
  for (const server of [owner, other, elsewhere]) await server.close();
});

test("#225 the owner key is an HMAC under a private per-user secret, not the session id itself", () => {
  const fx = fixture();
  const key = controllerOwnerKey(fx.dbPath, { sessionId: "session-1" }, "/repo");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(key, /session-1/);
  assert.equal(controllerOwnerKey(fx.dbPath, { sessionId: "session-1" }, "/repo"), key, "stable for the same session and checkout");
  assert.notEqual(controllerOwnerKey(fx.dbPath, { sessionId: "session-2" }, "/repo"), key);
  assert.notEqual(controllerOwnerKey(fx.dbPath, { sessionId: "session-1" }, "/other"), key);
  assert.notEqual(controllerOwnerKey(fx.dbPath, { holder: { pid: 501, start: "501", bootId: "boot-a" } }, "/repo"), key);
  const secret = join(fx.home, ".maestro", "controller-owner.secret");
  assert.equal(statSync(secret).mode & 0o777, 0o600);
  const other = fixture();
  assert.notEqual(controllerOwnerKey(other.dbPath, { sessionId: "session-1" }, "/repo"), key, "a different secret yields a different key");
});

test("#225 the secret is created with its directory when the lease home does not exist yet", () => {
  const root = tempDir("maestro-lease-owner-fresh-");
  const dbPath = join(root, "home", ".maestro", "leases.db");
  assert.match(controllerOwnerKey(dbPath, { sessionId: "session-1" }, "/repo"), /^[0-9a-f]{64}$/);
  assert.equal(statSync(join(root, "home", ".maestro")).mode & 0o777, 0o700);
});

test("#225 a new session id in the same Claude process (e.g. after /clear) keeps that process's leases", async () => {
  const fx = fixture();
  const p = makeProject();
  const before = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await before.start();
  const id = (await before.call("lease_acquire", { command: "npm run build" })).structuredContent.lease_id;
  await before.close();

  const after = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-2")));
  await after.start();
  assert.deepEqual((await after.call("lease_release", { lease_id: id })).structuredContent, { lease_id: id, state: "released" });
  await after.close();
});

test("#225 if the old holder is reclaimed before the resumed session takes over, release returns the reclaimed receipt", async () => {
  const fx = fixture();
  const p = makeProject();
  const before = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await before.start();
  const id = (await before.call("lease_acquire", { command: "npm run build" })).structuredContent.lease_id;
  await before.close();
  fx.starts.delete(501);
  const bystander = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 503, "session-3")));
  await bystander.start();
  await bystander.call("lease_poll", { lease_id: 999 }); // any lease operation reclaims the dead holder's row
  assert.equal(row(fx.dbPath, id), undefined);

  const resumed = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 502, "session-1")));
  await resumed.start();
  assert.deepEqual((await resumed.call("lease_poll", { lease_id: id })).structuredContent, { lease_id: id, state: "reclaimed" });
  assert.deepEqual((await resumed.call("lease_release", { lease_id: id })).structuredContent, { lease_id: id, state: "reclaimed" });
  const foreign = await bystander.call("lease_release", { lease_id: id });
  assert.equal(foreign.content[0].text, "lease unavailable to this owner");
  for (const server of [bystander, resumed]) await server.close();
});

test("#225 starting a controller server with no lease database writes nothing to the lease home", async () => {
  const fx = fixture();
  const p = makeProject();
  const server = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 501, "session-1")));
  await server.start();
  assert.deepEqual(readdirSync(join(fx.home, ".maestro")), []);
  await server.close();
});

test("#307 a daemon resolver with session and holder acquires, and a resumed process adopts the lease", async () => {
  const fx = fixture();
  const p = makeProject();
  const caller = (pid: number) => () => ({ cwd: p.root, checkout: p.root, sessionId: "session-1",
    holder: { pid, start: String(pid), bootId: "boot-a" } });
  const before = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 999, undefined), caller(501)));
  await before.start();
  const granted = await before.call("lease_acquire", { command: "npm run build" });
  assert.equal(granted.isError, undefined, JSON.stringify(granted));
  const id = granted.structuredContent.lease_id;
  await before.close();
  fx.starts.delete(501);

  const resumed = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 999, undefined), caller(502)));
  await resumed.start();
  assert.deepEqual((await resumed.call("lease_poll", { lease_id: id })).structuredContent, { lease_id: id, state: "granted" });
  assert.equal(Number(row(fx.dbPath, id)?.holder_pid), 502, "the resumed process holds the lease, so it is not reclaimed as dead");
  assert.deepEqual((await resumed.call("lease_release", { lease_id: id })).structuredContent, { lease_id: id, state: "released" });
  await resumed.close();
});

test("#307 a resolver never moves a session's lease off a live holder", async () => {
  const fx = fixture();
  const p = makeProject();
  const caller = (pid: number) => () => ({ cwd: p.root, checkout: p.root, sessionId: "session-1",
    holder: { pid, start: String(pid), bootId: "boot-a" } });
  const first = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 999, undefined), caller(501)));
  await first.start();
  const id = (await first.call("lease_acquire", { command: "npm run build" })).structuredContent.lease_id;
  const second = link(createServer(() => p.ctx(), p.root, p.ctx().env, undefined, undefined, lease(fx, 999, undefined), caller(502)));
  await second.start();
  assert.deepEqual((await second.call("lease_poll", { lease_id: id })).structuredContent, { lease_id: id, state: "granted" });
  assert.equal(Number(row(fx.dbPath, id)?.holder_pid), 501, "501 is still alive, so its lease stays with it");
  await first.close();
  await second.close();
});
