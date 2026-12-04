import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureMcpDaemon, type EnsureMcpDaemonOptions, type Health } from "../../src/mcp/daemon-lifecycle.ts";
import { createDaemon, type Daemon } from "../../src/mcp/daemon.ts";
import { mintToken, refreshTokenIdentity } from "../../src/inbox/tokens.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";
import type { Store } from "../../src/store/store.ts";
import type { Run } from "../../src/store/store.ts";
import { reservePort } from "../helpers/ports.ts";
import { CONFIG, makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

const initParams = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
const recordPath = (stateDir: string) => join(stateDir, "maestro", "mcp-daemon.json");

/**
 * A port nothing listens on. The fixture's spawn is fake, so ensureMcpDaemon only probes this port.
 * A fixed port (once 47991, inside the ephemeral range) failed whenever another process held it
 * (#322); a released listen(0) port failed whenever a concurrent listen(0) or outgoing connection
 * took it before the probe (#347). Nothing in this file binds it, so its tests share one reservation.
 */
let reserved: Promise<number> | undefined;
const freePort = () => reserved ??= reservePort();

async function lifecycle() {
  const home = tempDir("maestro-mcp-home-");
  const stateDir = tempDir("maestro-mcp-state-");
  let now = 1_000;
  let nextPid = 9000;
  const alive = new Set<number>();
  const health = new Map<number, Health>();
  const spawned: Array<{ argv: string[]; logPath: string; pid: number }> = [];
  const signals: Array<{ pid: number; sig: NodeJS.Signals }> = [];
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms; await Promise.resolve(); } };
  const port = await freePort();
  const options: EnsureMcpDaemonOptions = {
    env: { HOME: home, XDG_STATE_HOME: stateDir },
    stateDir, port, build: "build-one", clock, startupWaitMs: 1_000, pollMs: 10,
    spawn: (argv, logPath) => {
      const pid = ++nextPid;
      spawned.push({ argv, logPath, pid });
      alive.add(pid);
      health.set(pid, { build: options.build, pid, kind: "maestro-mcp-daemon" });
      return { pid };
    },
    isAlive: pid => alive.has(pid),
    kill: (pid, sig) => { signals.push({ pid, sig }); alive.delete(pid); health.delete(pid); },
    ownsProcess: () => true,
    fetchHealth: async url => {
      assert.equal(url, `http://127.0.0.1:${port}/__maestro`);
      const pid = spawned.at(-1)?.pid;
      return pid ? health.get(pid) ?? null : null;
    },
  };
  return { options, spawned, signals, alive, health, stateDir, port };
}

function post(daemon: Daemon, checkout: string, token: string, method: string, params: unknown, sessionId?: string) {
  return daemon.handle(new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "x-maestro-checkout": checkout,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
}

async function session(daemon: Daemon, checkout: string, token: string) {
  const response = await post(daemon, checkout, token, "initialize", initParams);
  assert.equal(response.status, 200);
  const id = response.headers.get("mcp-session-id");
  assert.ok(id, "initialize must issue a streamable HTTP session id");
  return id;
}

function controller(project: ReturnType<typeof makeProject>) {
  return (mintToken as unknown as (store: Store, id: string, now: number, scopes: string[], identity: {
    checkout: string; kind: "controller"; scope: "project";
  }) => string)(project.store, `controller-${project.root}`, Date.now(), [], {
    checkout: project.root, kind: "controller", scope: "project",
  });
}

function run(id: string, checkout: string): Run {
  return { id, role: "explorer", requested_tier: "sonnet", label: id, tags: {}, brief_path: "/tmp/brief",
    checkout, cwd: checkout, timeout_s: 60, created_at: Date.now(), status: "pending" };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("daemon operation did not settle")), 2_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

test("S1 cold start writes a per-user record and /__maestro identifies the daemon", async () => {
  const f = await lifecycle();
  const started = await ensureMcpDaemon(f.options);
  assert.deepEqual({ port: started.port, pid: started.pid, started: started.started, replaced: started.replaced },
    { port: f.port, pid: f.spawned[0]?.pid, started: true, replaced: false });
  assert.equal(started.url, `http://127.0.0.1:${f.port}/mcp`);
  const record = JSON.parse(readFileSync(recordPath(f.stateDir), "utf8"));
  assert.equal(record.port, f.port);
  assert.equal(record.pid, started.pid);
  assert.equal(record.build, "build-one");
  assert.deepEqual(f.spawned[0]?.argv.slice(1), [
    expectMain(f.spawned[0]!.argv[1]), "_mcp-daemon", f.stateDir, String(f.port),
  ]);
  assert.equal(f.spawned[0]?.argv[0], process.execPath);
  const daemon = createDaemon({ env: f.options.env, stateDir: f.stateDir, build: "build-one" });
  const identity = await daemon.handle(new Request("http://127.0.0.1/__maestro"));
  assert.equal(identity.status, 200);
  assert.deepEqual(await identity.json(), { pid: process.pid, kind: "maestro-mcp-daemon", build: "build-one" });
  await daemon.close();
});

test("daemon health over a real listener carries build identity used by ensure", async () => {
  const f = await lifecycle();
  const daemon = createDaemon({ env: f.options.env, stateDir: f.stateDir, build: f.options.build });
  const listening = await daemon.listen(0);
  f.options.port = listening.port;
  f.options.isAlive = pid => pid === process.pid;
  f.options.spawn = () => { assert.fail("a healthy daemon on the port should be adopted"); };
  f.options.fetchHealth = async (url, signal) => {
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    return await response.json() as Health;
  };
  try {
    const result = await ensureMcpDaemon(f.options);
    assert.deepEqual(result, { url: `http://127.0.0.1:${listening.port}/mcp`, port: listening.port,
      pid: process.pid, started: false, replaced: false });
  } finally { await daemon.close(); }
});

function expectMain(path: string) {
  assert.match(path, /\/(?:src|dist)\/cli\/main\.(?:ts|js)$/);
  return path;
}

test("S2 foreign listener on the injected port refuses startup and names the conflict", async () => {
  const f = await lifecycle();
  const foreign = createServer((_req, res) => { res.writeHead(200); res.end("{}"); });
  await new Promise<void>(resolve => foreign.listen(0, "127.0.0.1", resolve));
  try {
    const address = foreign.address();
    assert.ok(address && typeof address !== "string");
    f.options.port = address.port;
    f.options.fetchHealth = async url => {
      const response = await fetch(url);
      const body = await response.json() as unknown;
      return body && typeof body === "object" && "kind" in body && body.kind === "maestro-mcp-daemon" ? body as Health : null;
    };
    await assert.rejects(ensureMcpDaemon(f.options), new RegExp(`(?:conflict|occupied|port).*?${address.port}|${address.port}.*(?:conflict|occupied|port)`, "i"));
    assert.equal(f.spawned.length, 0, "foreign listener must not trigger an attempted rebind");
  } finally {
    await new Promise<void>((resolve, reject) => foreign.close(error => error ? reject(error) : resolve()));
  }
});

test("S3 healthy daemon is reused without changing its record", async () => {
  const f = await lifecycle();
  const first = await ensureMcpDaemon(f.options);
  const before = readFileSync(recordPath(f.stateDir), "utf8");
  const second = await ensureMcpDaemon(f.options);
  assert.deepEqual(second, { ...first, started: false, replaced: false });
  assert.equal(readFileSync(recordPath(f.stateDir), "utf8"), before);
  assert.equal(f.spawned.length, 1);
});

test("S4 concurrent ensure calls start exactly one daemon under the lock", async () => {
  const f = await lifecycle();
  const [a, b] = await Promise.all([ensureMcpDaemon(f.options), ensureMcpDaemon(f.options)]);
  assert.equal([a, b].filter(row => row.started).length, 1);
  assert.equal(a.pid, b.pid);
  assert.equal(f.spawned.length, 1);
  assert.equal(JSON.parse(readFileSync(recordPath(f.stateDir), "utf8")).pid, a.pid);
});

test("S5 two project stores stay isolated and only changed config reloads and closes", async () => {
  const a = makeProject();
  const b = makeProject();
  const stateDir = tempDir("maestro-daemon-state-");
  const loaded = new Map<string, number>();
  const opened: Array<{ root: string; store: Store }> = [];
  const daemon = createDaemon({
    env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test",
    loadCtx: root => {
      loaded.set(root, (loaded.get(root) ?? 0) + 1);
      const store = openStore(join(root, ".maestro", "maestro.db"));
      opened.push({ root, store });
      return (root === a.root ? a : b).ctx({ store });
    },
    runMutation: async (_name, args, ctx) => {
      const id = String(args.brief);
      ctx.store.insertRun(run(id, ctx.cfg.mainCheckout));
      return { id };
    },
  });
  try {
    const ta = controller(a), tb = controller(b);
    const sa = await session(daemon, a.root, ta);
    const sb = await session(daemon, b.root, tb);
    const write = await post(daemon, b.root, tb, "tools/call",
      { name: "dispatch", arguments: { role: "explorer", brief: "b-only" } }, sb);
    assert.equal(write.status, 200);
    assert.equal(b.store.listRuns({}).length, 1);
    assert.equal(a.store.listRuns({}).length, 0);
    const cross = await post(daemon, b.root, ta, "tools/call",
      { name: "dispatch", arguments: { role: "explorer", brief: "cross" } }, sa);
    assert.equal(cross.status, 401);
    assert.equal(b.store.listRuns({}).length, 1);
    const config = join(a.root, ".maestro", "config.yml");
    const before = statSync(config).mtimeMs;
    writeFileSync(config, CONFIG + "\n# reload\n");
    utimesSync(config, new Date(before + 2_000), new Date(before + 2_000));
    const stale = await post(daemon, a.root, ta, "tools/list", {}, sa);
    assert.equal(stale.status, 404);
    const fresh = await session(daemon, a.root, ta);
    const again = await post(daemon, a.root, ta, "tools/list", {}, fresh);
    assert.equal(again.status, 200);
    assert.deepEqual(Object.fromEntries(loaded), { [a.root]: 2, [b.root]: 1 });
    assert.throws(() => opened[0]!.store.listRuns({}), /closed|database/i);
    assert.equal(opened[1]!.store.listRuns({}).length, 1);
    assert.equal(opened[2]!.store.listRuns({}).length, 0);
    assert.equal(a.store.listRuns({}).length, 0);
  } finally { await daemon.close(); }
});

test("config reload invalidates sessions tied to the old Ctx", async () => {
  const project = makeProject();
  const stateDir = tempDir("maestro-daemon-state-");
  let loads = 0;
  const daemon = createDaemon({
    env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test",
    loadCtx: root => {
      loads++;
      const store = openStore(join(root, ".maestro", "maestro.db"));
      return project.ctx({ store });
    },
  });
  try {
    const token = controller(project);
    const oldSession = await session(daemon, project.root, token);
    const config = join(project.root, ".maestro", "config.yml");
    const before = statSync(config).mtimeMs;
    writeFileSync(config, CONFIG + "\n# reload\n");
    utimesSync(config, new Date(before + 2_000), new Date(before + 2_000));
    assert.equal((await post(daemon, project.root, token, "tools/list", {}, oldSession)).status, 404);
    assert.equal((await session(daemon, project.root, token)).length > 0, true);
    assert.equal(loads, 2);
  } finally { await daemon.close(); }
});

test("idle MCP sessions expire by the injected clock and can reconnect", async () => {
  const project = makeProject();
  const stateDir = tempDir("maestro-daemon-state-");
  let now = 1_000;
  const daemon = createDaemon({ env: { HOME: stateDir }, stateDir, build: "test",
    clock: { now: () => now, sleep: async () => {} }, loadCtx: () => project.ctx() });
  try {
    const token = controller(project);
    const stale = await session(daemon, project.root, token);
    now += 30 * 60_000 + 1;
    assert.equal((await post(daemon, project.root, token, "tools/list", {}, stale)).status, 404);
    const fresh = await session(daemon, project.root, token);
    assert.notEqual(fresh, stale);
    assert.equal((await post(daemon, project.root, token, "tools/list", {}, fresh)).status, 200);
  } finally { await daemon.close(); }
});

test("MCP session cap evicts the least recently used session", async () => {
  const project = makeProject();
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir }, stateDir, build: "test",
    loadCtx: () => project.ctx() });
  try {
    const token = controller(project);
    const first = await session(daemon, project.root, token);
    const second = await session(daemon, project.root, token);
    for (let i = 2; i < 512; i++) await session(daemon, project.root, token);
    assert.equal((await post(daemon, project.root, token, "tools/list", {}, first)).status, 200);
    await session(daemon, project.root, token);
    assert.equal((await post(daemon, project.root, token, "tools/list", {}, second)).status, 404);
    assert.equal((await post(daemon, project.root, token, "tools/list", {}, first)).status, 200);
  } finally { await daemon.close(); }
});

// The runMutation seam blocks an admitted JSON-RPC dispatch call after scope checks.
test("S25 build replacement waits for an in-flight mutation before old daemon exits", async () => {
  const f = await lifecycle();
  const project = makeProject();
  const entered = deferred<void>(), release = deferred<unknown>();
  const daemon = createDaemon({ env: f.options.env, stateDir: f.stateDir, build: "build-one",
    loadCtx: () => project.ctx(),
    runMutation: async () => { entered.resolve(); return release.promise; },
  });
  try {
    const token = controller(project), sid = await session(daemon, project.root, token);
    const call = post(daemon, project.root, token, "tools/call",
      { name: "dispatch", arguments: { role: "explorer", brief: "blocked" } }, sid);
    await bounded(entered.promise);
    const draining = bounded(daemon.drain());
    let drained = false;
    void draining.then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);
    release.resolve({ id: "finished" });
    assert.equal((await bounded(call)).status, 200);
    await draining;
    assert.equal(drained, true);
    const first = await ensureMcpDaemon(f.options);
    f.options.build = "build-two";
    const second = await ensureMcpDaemon(f.options);
    assert.equal(second.replaced, true);
    assert.notEqual(second.pid, first.pid);
    assert.equal(f.spawned.length, 2);
    assert.deepEqual(f.signals, [{ pid: first.pid, sig: "SIGTERM" }]);
  } finally { release.resolve({ id: "finished" }); await daemon.close(); }
});

test("S26 post-drain call is rejected by old instance and succeeds on replacement", async () => {
  const p = makeProject(), stateDir = tempDir("maestro-daemon-state-");
  const opts = { env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "old",
    loadCtx: () => p.ctx() };
  const old = createDaemon(opts);
  const token = controller(p);
  try {
    const sid = await session(old, p.root, token);
    await old.drain();
    const rejected = await post(old, p.root, token, "tools/call",
      { name: "configure_check", arguments: {} }, sid);
    assert.equal(rejected.status, 503);
    const replacementStore = openStore(join(p.root, ".maestro", "maestro.db"));
    const replacement = createDaemon({ ...opts, build: "new", loadCtx: () => p.ctx({ store: replacementStore }) });
    try {
      const fresh = await session(replacement, p.root, token);
      const retried = await post(replacement, p.root, token, "tools/call",
        { name: "configure_check", arguments: {} }, fresh);
      assert.equal(retried.status, 200);
    } finally { await replacement.close(); }
  } finally { await old.close(); }
});

test("drain deadline releases shutdown when an admitted mutation stays blocked", async () => {
  const p = makeProject(), stateDir = tempDir("maestro-daemon-state-");
  const entered = deferred<void>(), release = deferred<unknown>();
  const daemon = createDaemon({ env: { HOME: stateDir }, stateDir, build: "old", drainMs: 0,
    loadCtx: () => p.ctx(), runMutation: async () => { entered.resolve(); return release.promise; } });
  try {
    const token = controller(p), sid = await session(daemon, p.root, token);
    const call = post(daemon, p.root, token, "tools/call", { name: "dispatch", arguments: {} }, sid);
    await bounded(entered.promise);
    await bounded(daemon.drain());
    assert.equal((await post(daemon, p.root, token, "tools/list", {}, sid)).status, 503);
    release.resolve({ id: "finished" });
    assert.equal((await bounded(call)).status, 200);
  } finally { release.resolve({ id: "finished" }); await daemon.close(); }
});

test("close after a timed-out drain lets an admitted mutation settle", async () => {
  const p = makeProject(), stateDir = tempDir("maestro-daemon-state-");
  const entered = deferred<void>(), release = deferred<unknown>();
  const daemon = createDaemon({ env: { HOME: stateDir }, stateDir, build: "old", drainMs: 0,
    loadCtx: () => p.ctx(), runMutation: async () => { entered.resolve(); return release.promise; } });
  const token = controller(p), sid = await session(daemon, p.root, token);
  const call = post(daemon, p.root, token, "tools/call", { name: "dispatch", arguments: {} }, sid);
  try {
    await bounded(entered.promise);
    await bounded(daemon.drain());
    await bounded(daemon.close());
    release.resolve({ id: "finished" });
    assert.equal((await bounded(call)).status, 200);
  } finally {
    release.resolve({ id: "finished" });
    await daemon.close();
  }
});

test("S27 stale session id gets 404 on replacement, then reinitialize succeeds", async () => {
  const p = makeProject(), stateDir = tempDir("maestro-daemon-state-");
  const opts = { env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "old",
    loadCtx: () => p.ctx() };
  const old = createDaemon(opts), token = controller(p);
  try {
    const stale = await session(old, p.root, token);
    await old.drain();
    const replacementStore = openStore(join(p.root, ".maestro", "maestro.db"));
    const replacement = createDaemon({ ...opts, build: "new", loadCtx: () => p.ctx({ store: replacementStore }) });
    try {
      assert.equal((await post(replacement, p.root, token, "tools/list", {}, stale)).status, 404);
      const fresh = await session(replacement, p.root, token);
      assert.notEqual(fresh, stale);
      assert.equal((await post(replacement, p.root, token, "tools/list", {}, fresh)).status, 200);
    } finally { await replacement.close(); }
  } finally { await old.close(); }
});

test("S33 mcp restart signals recorded pid, waits for exit, and starts one replacement", async () => {
  const f = await lifecycle();
  const first = await ensureMcpDaemon(f.options);
  let oldGoneAtSpawn = false;
  const spawn = f.options.spawn;
  f.options.spawn = (argv, logPath) => {
    if (f.spawned.length === 1) oldGoneAtSpawn = !f.alive.has(first.pid);
    return spawn(argv, logPath);
  };
  const second = await ensureMcpDaemon({ ...f.options, restart: true });
  assert.equal(oldGoneAtSpawn, true);
  assert.deepEqual(f.signals, [{ pid: first.pid, sig: "SIGTERM" }]);
  assert.equal(f.spawned.length, 2);
  assert.deepEqual([...f.alive], [second.pid]);
  assert.equal(second.replaced, true);
  assert.equal(second.started, true);
  assert.equal(JSON.parse(readFileSync(recordPath(f.stateDir), "utf8")).pid, second.pid);
});

test("daemon-served controllers get the four lease tools (#307)", async () => {
  const project = makeProject();
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test",
    loadCtx: () => project.ctx() });
  try {
    const token = controller(project);
    const sid = await session(daemon, project.root, token);
    const response = await post(daemon, project.root, token, "tools/list", {}, sid);
    assert.equal(response.status, 200);
    const names = ((await response.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name);
    for (const name of ["lease_acquire", "lease_poll", "lease_cancel", "lease_release"]) {
      assert.ok(names.includes(name), `${name} missing from daemon controller tools`);
    }
  } finally { await daemon.close(); }
});

test("daemon-served controller acquires and releases a lease owned by its session (#307)", async () => {
  const project = makeProject();
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test", hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 }, 
    loadCtx: () => project.ctx() });
  try {
    const token = controller(project);
    refreshTokenIdentity(project.store, token, { sessionId: "session-307" });
    refreshTokenIdentity(project.store, token, { holder: { pid: process.pid, start: procStart(process.pid)!, bootId: bootId()! } });
    const sid = await session(daemon, project.root, token);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await post(daemon, project.root, token, "tools/call", { name, arguments: args }, sid);
      assert.equal(response.status, 200);
      const result = ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
      assert.ok(!result.isError, result.content[0]?.text);
      return JSON.parse(result.content[0]!.text) as { lease_id: number; state: string };
    };
    const acquired = await call("lease_acquire", { command: "npm test" });
    assert.equal(acquired.state, "granted");
    assert.equal((await call("lease_release", { lease_id: acquired.lease_id })).state, "released");
  } finally { await daemon.close(); }
});

test("the daemon lease hook lets a controller run the command its granted lease covers (#307)", async () => {
  const project = makeProject(CONFIG.replace("roles:\n", "workflow:\n  test_command: npm test\n  lease_hook: deny\nroles:\n"));
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test", hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 }, 
    loadCtx: () => project.ctx() });
  try {
    const token = controller(project);
    refreshTokenIdentity(project.store, token, { sessionId: "session-307" });
    refreshTokenIdentity(project.store, token, { holder: { pid: process.pid, start: procStart(process.pid)!, bootId: bootId()! } });
    const hook = async () => {
      const response = await daemon.handle(new Request("http://127.0.0.1/hooks/lease", { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-maestro-checkout": project.root },
        body: JSON.stringify({ cwd: project.root, tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "tu-1" }) }));
      assert.equal(response.status, 200);
      return (await response.json()) as { hookSpecificOutput: { permissionDecision: string; updatedInput?: { command: string } } };
    };
    assert.equal((await hook()).hookSpecificOutput.permissionDecision, "deny", "no lease yet");
    const sid = await session(daemon, project.root, token);
    const response = await post(daemon, project.root, token, "tools/call", { name: "lease_acquire", arguments: { command: "npm test" } }, sid);
    const result = ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    assert.ok(!result.isError, result.content[0]?.text);
    const leaseId = (JSON.parse(result.content[0]!.text) as { lease_id: number }).lease_id;
    const allowed = (await hook()).hookSpecificOutput;
    assert.equal(allowed.permissionDecision, "allow");
    assert.match(allowed.updatedInput?.command ?? "", new RegExp(`--attach' '${leaseId}'|--attach ${leaseId} `));
  } finally { await daemon.close(); }
});

test("#383: after an MCP reconnect, the hook covers a held lease whatever holder the hook's own token records", { skip: process.platform !== "linux" }, async () => {
  const project = makeProject(CONFIG.replace("roles:\n", "workflow:\n  test_command: npm test\n  lease_hook: deny\nroles:\n"));
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test", hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
    loadCtx: () => project.ctx() });
  const mint = (id: string) => (mintToken as unknown as (store: Store, id: string, now: number, scopes: string[], identity: {
    checkout: string; kind: "controller"; scope: "project";
  }) => string)(project.store, id, Date.now(), [], { checkout: project.root, kind: "controller", scope: "project" });
  // This test process plays the Claude session: it holds the lease and sends the hook over its own socket.
  const claude = { pid: process.pid, start: procStart(process.pid)!, bootId: bootId()! };
  // A launcher's env token, used only by the hooks; no headers helper ever refreshed its holder.
  const envToken = mint("controller-383-env");
  const connect = (id: string) => {
    const token = mint(id);
    refreshTokenIdentity(project.store, token, { sessionId: "session-383" });
    refreshTokenIdentity(project.store, token, { holder: claude });
    return token;
  };
  try {
    const { port } = await daemon.listen(0);
    const hook = async (headers: Record<string, string>) => {
      const response = await fetch(`http://127.0.0.1:${port}/hooks/lease`, { method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ cwd: project.root, tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "tu-383" }) });
      assert.equal(response.status, 200);
      return ((await response.json()) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
    };
    const withEnvToken = { authorization: `Bearer ${envToken}`, "x-maestro-checkout": project.root };
    const unauthenticated = { authorization: "Bearer ", "x-maestro-checkout": "" };
    assert.equal(await hook(withEnvToken), "deny", "no lease yet");

    const first = connect("controller-383-first");
    const sid = await session(daemon, project.root, first);
    const response = await post(daemon, project.root, first, "tools/call", { name: "lease_acquire", arguments: { command: "npm test" } }, sid);
    const result = ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    assert.ok(!result.isError, result.content[0]?.text);
    assert.equal((JSON.parse(result.content[0]!.text) as { state: string }).state, "granted");

    // /mcp reconnect: the headers helper mints a new connection token for the same session.
    const second = connect("controller-383-second");
    const resumed = await session(daemon, project.root, second);
    assert.equal((await post(daemon, project.root, second, "tools/list", {}, resumed)).status, 200);

    assert.equal(await hook(withEnvToken), "allow", "a hook token without a holder still reaches the lease's holder");
    assert.equal(await hook(unauthenticated), "allow", "an uncredentialed same-user hook from the holder is covered");
  } finally { await daemon.close(); }
});

test("#383: a hook from a process that does not hold the lease is still denied", { skip: process.platform !== "linux" }, async () => {
  const project = makeProject(CONFIG.replace("roles:\n", "workflow:\n  test_command: npm test\n  lease_hook: deny\nroles:\n"));
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test", hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
    loadCtx: () => project.ctx() });
  try {
    const token = controller(project);
    refreshTokenIdentity(project.store, token, { sessionId: "session-383-other" });
    // The lease holder is this process's parent, alive but not the process that sends the hook.
    const parent = { pid: process.ppid, start: procStart(process.ppid)!, bootId: bootId()! };
    refreshTokenIdentity(project.store, token, { holder: parent });
    const sid = await session(daemon, project.root, token);
    const response = await post(daemon, project.root, token, "tools/call", { name: "lease_acquire", arguments: { command: "npm test" } }, sid);
    const result = ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    assert.ok(!result.isError, result.content[0]?.text);
    const { port } = await daemon.listen(0);
    const decision = await fetch(`http://127.0.0.1:${port}/hooks/lease`, { method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ", "x-maestro-checkout": "" },
      body: JSON.stringify({ cwd: project.root, tool_name: "Bash", tool_input: { command: "npm test" } }) });
    assert.equal(((await decision.json()) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, "deny");
  } finally { await daemon.close(); }
});

function liveWorker(project: ReturnType<typeof makeProject>, id: string) {
  project.store.insertRun({ ...run(id, project.root), status: "running" });
  project.store.insertAttempt({ run_id: id, n: 1, tier: "sonnet", runtime: "claude", model: "m", argv: [], env: {},
    mux: "none", log_path: `${id}.log`, launched_at: Date.now(), pid: process.pid, pid_start: Number(procStart(process.pid)) } as never);
  return (mintToken as unknown as (store: Store, id: string, now: number, scopes: string[], identity: {
    checkout: string; kind: "worker"; scope: "worker";
  }) => string)(project.store, id, Date.now(), [], { checkout: project.root, kind: "worker", scope: "worker" });
}

test("daemon-served workers get the four lease tools (#314)", async () => {
  const project = makeProject();
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test",
    loadCtx: () => project.ctx() });
  try {
    const token = liveWorker(project, "worker-314-list");
    const sid = await session(daemon, project.root, token);
    const response = await post(daemon, project.root, token, "tools/list", {}, sid);
    assert.equal(response.status, 200);
    const names = ((await response.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name);
    for (const name of ["lease_acquire", "lease_poll", "lease_cancel", "lease_release"]) {
      assert.ok(names.includes(name), `${name} missing from daemon worker tools`);
    }
  } finally { await daemon.close(); }
});

test("a daemon-served worker acquires a lease, the lease hook allows the covered command, and it releases (#314)", async () => {
  const project = makeProject(CONFIG.replace("roles:\n", "workflow:\n  test_command: npm test\n  lease_hook: deny\nroles:\n"));
  const stateDir = tempDir("maestro-daemon-state-");
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test", hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
    loadCtx: () => project.ctx() });
  try {
    const token = liveWorker(project, "worker-314-e2e");
    const hook = async () => {
      const response = await daemon.handle(new Request("http://127.0.0.1/hooks/lease", { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-maestro-checkout": project.root },
        body: JSON.stringify({ cwd: project.root, tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "tu-1" }) }));
      assert.equal(response.status, 200);
      return (await response.json()) as { hookSpecificOutput: { permissionDecision: string; updatedInput?: { command: string } } };
    };
    assert.equal((await hook()).hookSpecificOutput.permissionDecision, "deny", "no lease yet");
    const sid = await session(daemon, project.root, token);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await post(daemon, project.root, token, "tools/call", { name, arguments: args }, sid);
      assert.equal(response.status, 200);
      const result = ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
      assert.ok(!result.isError, result.content[0]?.text);
      return JSON.parse(result.content[0]!.text) as { lease_id: number; state: string };
    };
    const acquired = await call("lease_acquire", { command: "npm test" });
    assert.equal(acquired.state, "granted");
    const allowed = (await hook()).hookSpecificOutput;
    assert.equal(allowed.permissionDecision, "allow");
    assert.match(allowed.updatedInput?.command ?? "", new RegExp(`--attach' '${acquired.lease_id}'|--attach ${acquired.lease_id} `));
    assert.equal((await call("lease_release", { lease_id: acquired.lease_id })).state, "released");
    assert.equal((await hook()).hookSpecificOutput.permissionDecision, "deny", "released lease no longer covers the command");
  } finally { await daemon.close(); }
});

test("#418 a live same-build daemon whose health probe times out is reused, never signalled", async () => {
  const f = await lifecycle();
  const first = await ensureMcpDaemon(f.options);
  const before = readFileSync(recordPath(f.stateDir), "utf8");
  f.options.fetchHealth = (_url, signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  const second = await ensureMcpDaemon(f.options);
  assert.deepEqual(second, { ...first, started: false, replaced: false });
  assert.deepEqual(f.signals, []);
  assert.equal(f.spawned.length, 1);
  assert.equal(readFileSync(recordPath(f.stateDir), "utf8"), before);
});

test("#418 busy reuse does not hand out a pid while another ensure holds the lock", { timeout: 10_000 }, async () => {
  const f = await lifecycle();
  const first = await ensureMcpDaemon(f.options);
  const before = readFileSync(recordPath(f.stateDir), "utf8");
  f.options.fetchHealth = (_url, signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  const other = 9103;
  f.alive.add(other);
  const lock = `${recordPath(f.stateDir)}.lock`;
  writeFileSync(lock, String(other));
  const pending = ensureMcpDaemon(f.options);
  await assert.rejects(bounded(pending), /did not settle/);
  assert.deepEqual(f.signals, []);
  assert.equal(f.spawned.length, 1);
  f.alive.delete(other);
  rmSync(lock, { force: true });
  const second = await pending;
  assert.deepEqual(second, { ...first, started: false, replaced: false });
  assert.deepEqual(f.signals, []);
  assert.equal(f.spawned.length, 1);
  assert.equal(readFileSync(recordPath(f.stateDir), "utf8"), before);
});

test("#418 a live same-build record whose port answers with another identity is still replaced", async () => {
  const f = await lifecycle();
  const first = await ensureMcpDaemon(f.options);
  f.health.set(first.pid, { build: "build-one", pid: first.pid + 100, kind: "maestro-mcp-daemon" });
  const second = await ensureMcpDaemon(f.options);
  assert.deepEqual(f.signals, [{ pid: first.pid, sig: "SIGTERM" }]);
  assert.equal(second.replaced, true);
  assert.notEqual(second.pid, first.pid);
});

test("#418 a live same-build record whose port refuses the probe is still replaced", async () => {
  const f = await lifecycle();
  const first = await ensureMcpDaemon(f.options);
  f.health.delete(first.pid);
  const second = await ensureMcpDaemon(f.options);
  assert.deepEqual(f.signals, [{ pid: first.pid, sig: "SIGTERM" }]);
  assert.equal(second.replaced, true);
});

test("#419 a live record whose pid belongs to another process is replaced without killing it", async () => {
  const f = await lifecycle();
  const foreign = 9101;
  f.alive.add(foreign);
  f.options.ownsProcess = () => false;
  mkdirSync(join(f.stateDir, "maestro"), { recursive: true });
  writeFileSync(recordPath(f.stateDir), JSON.stringify({ port: f.port, pid: foreign, started_at: 1, build: f.options.build }));
  const started = await ensureMcpDaemon(f.options);
  assert.equal(started.started, true);
  assert.notEqual(started.pid, foreign);
  assert.equal(f.alive.has(foreign), true, "the foreign pid must not be killed");
  assert.deepEqual(f.signals, []);
  assert.equal(f.spawned.length, 1);
  assert.equal(JSON.parse(readFileSync(recordPath(f.stateDir), "utf8")).pid, started.pid);
});

test("#419 a stale record and a foreign listener still refuse startup without killing the recorded pid", async () => {
  const f = await lifecycle();
  const foreign = 9102;
  f.alive.add(foreign);
  f.options.ownsProcess = () => false;
  mkdirSync(join(f.stateDir, "maestro"), { recursive: true });
  const listener = createServer((_req, res) => { res.writeHead(200); res.end("{}"); });
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  try {
    const address = listener.address();
    assert.ok(address && typeof address !== "string");
    f.options.port = address.port;
    f.options.fetchHealth = async () => null;
    writeFileSync(recordPath(f.stateDir), JSON.stringify({ port: address.port, pid: foreign, started_at: 1, build: f.options.build }));
    await assert.rejects(ensureMcpDaemon(f.options), /occupied by another process/);
    assert.equal(f.alive.has(foreign), true, "the foreign pid must not be killed");
    assert.deepEqual(f.signals, []);
    assert.equal(f.spawned.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  }
});
