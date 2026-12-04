import type { ServeHostClient, ServeHostClock, ServeHostRegistration } from './host.ts';
import { readServeHostRegistry } from './host.ts';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { spawn as spawnChild } from 'node:child_process';
import { createConnection } from 'node:net';
import { resolveDaemonMainEntry } from '../mcp/daemon-lifecycle.ts';
import { readBuildStamp } from '../build-stamp.ts';
import { ownsServeHostProcess } from './process-owner.ts';
import { findMainCheckout } from '../config/checkout.ts';
import { serveHostControlPort } from '../config/load.ts';
import type { ServeRecord } from './process-owner.ts';

export type ServeHostLifecycleOptions = {
  stateDir: string;
  entry: string;
  build?: string;
  port?: number;
  spawn: (entry: string, args: string[]) => Promise<{ pid: number }>;
  kill: (pid: number) => Promise<void>;
  /** SIGKILL for a host that ignores `kill` past the stop grace period. Without it, a stuck host fails the call. */
  forceKill?: (pid: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
  ownsProcess: (pid: number, kind: '_serve-host' | '_serve' | '_proxy' | 'foreground') => boolean;
  fetchHealth: (port: number) => Promise<{ kind?: string; pid: number; build?: string; ready?: boolean }>;
  clock: ServeHostClock;
  restart?: boolean;
  client?: ServeHostClient;
};

export function serveHostDefaults(env: Record<string, string>): ServeHostLifecycleOptions {
  const stateDir = join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), '.local', 'state'), 'maestro');
  const port = serveHostControlPort(env);
  return {
    stateDir, port, entry: resolveDaemonMainEntry(import.meta.url), build: readBuildStamp(),
    spawn: async (entry, args) => {
      if (port === 0) throw new Error('serve host is disabled; inject an in-process serveHost client');
      const log = openSync(join(stateDir, 'serve-host.log'), 'a');
      try {
        const child = spawnChild(process.execPath, [entry, ...args], { detached: true, stdio: ['ignore', log, log], env });
        child.unref();
        if (!child.pid) throw new Error('serve host did not spawn');
        return { pid: child.pid };
      } finally { closeSync(log); }
    },
    kill: async (pid) => { process.kill(pid, 'SIGTERM'); },
    forceKill: async (pid) => { process.kill(pid, 'SIGKILL'); },
    isAlive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
    ownsProcess: (pid) => ownsServeHostProcess(pid, stateDir, port),
    fetchHealth: async (checkPort) => {
      const response = await fetch(`http://127.0.0.1:${checkPort}/__maestro`, { signal: AbortSignal.timeout(500) });
      if (!response.ok) throw new Error('serve host health failed');
      const value = await response.json() as { kind?: string; pid: number; build?: string; ready?: boolean };
      if (value.kind !== 'maestro-serve-host') throw new Error('serve host identity mismatch');
      return value;
    },
    clock: { now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
  };
}

const STARTUP_WAIT_MS = 40_000;
const STALE_LOCK_MS = STARTUP_WAIT_MS + 10_000;
// The host bounds its own shutdown (SERVE_HOST_SHUTDOWN_MS in host.ts); past this grace it is stuck and gets SIGKILL (#362).
const STOP_GRACE_MS = 10_000;

export async function ensureServeHost(options: ServeHostLifecycleOptions): Promise<{ pid: number; port: number; build?: string }> {
  if (options.port === 0) throw new Error('serve host is disabled; inject an in-process serveHost client');
  const stateDir = resolve(options.stateDir), port = options.port ?? 47991;
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'serve-host.json'), lock = path + '.lock';
  const readRecord = (): { pid: number; port: number; build?: string } | undefined => {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
  };
  const writeRecord = (record: { pid: number; port: number; build?: string }) => {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(record)); renameSync(temp, path);
  };
  const occupied = () => new Promise<boolean>((done) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  });
  const releaseLock = () => {
    try {
      if (readFileSync(lock, 'utf8') === String(process.pid)) rmSync(lock, { force: true });
    } catch { /* already removed or replaced */ }
  };
  for (;;) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const owner = Number(readFileSync(lock, 'utf8'));
        const stale = options.clock.now() - statSync(lock).mtimeMs > STALE_LOCK_MS;
        if ((owner !== process.pid && !options.isAlive(owner)) || stale) rmSync(lock, { force: true });
      } catch { /* concurrent release */ }
      await options.clock.sleep(25);
      await new Promise<void>((done) => setImmediate(done));
    }
  }
  const deadline = options.clock.now() + STARTUP_WAIT_MS;
  const becomeReady = async (pid: number, killOnTimeout: boolean) => {
    while (options.clock.now() < deadline && options.isAlive(pid)) {
      try {
        const reported = await options.fetchHealth(port);
        if (reported.pid === pid && reported.ready !== false) return;
      } catch { /* still starting */ }
      await options.clock.sleep(50);
    }
    const timedOut = options.clock.now() >= deadline;
    if (killOnTimeout || (timedOut && options.ownsProcess(pid, '_serve-host'))) {
      try { await options.kill(pid); } catch { /* child exited */ }
    }
    throw new Error(killOnTimeout
      ? `serve host pid ${pid} did not become healthy`
      : `serve host pid ${pid} did not become ready`);
  };
  try {
    const old = readRecord();
    let health: { pid: number; build?: string } | undefined;
    let discovered = false;
    let ready = false;
    try {
      const reported = await options.fetchHealth(port);
      if (Number.isInteger(reported.pid) && reported.pid > 0 && options.isAlive(reported.pid)) {
        if (old?.port === port && old.pid === reported.pid || reported.kind === 'maestro-serve-host') {
          health = { pid: reported.pid, ...(typeof reported.build === 'string' ? { build: reported.build } : {}) };
          discovered = old?.pid !== reported.pid || old?.port !== port;
          ready = reported.ready !== false;
        }
      }
    } catch { /* Missing or unrelated listener. */ }
    const upgrade = options.build !== undefined && (health?.build === undefined || options.build > health.build);
    if (health && !options.restart && !upgrade) {
      if (!ready) await becomeReady(health.pid, false);
      if (discovered) { readServeHostRegistry(stateDir); writeRecord({ pid: health.pid, port, ...(health.build ? { build: health.build } : {}) }); }
      return { pid: health.pid, port, ...(health.build ? { build: health.build } : {}) };
    }
    readServeHostRegistry(stateDir);
    const recordedPid = health?.pid === undefined && old && options.isAlive(old.pid) ? old.pid : undefined;
    const recordedOwned = recordedPid !== undefined && options.ownsProcess(recordedPid, '_serve-host');
    // A live record pid that is not this state dir's host was reused after a reboot: drop the
    // stale record rather than stopping a foreign process. A host discovered on the port is
    // still refused below when this process does not own it.
    if (recordedPid !== undefined && !recordedOwned) rmSync(path, { force: true });
    const stopPid = health?.pid ?? (recordedOwned ? recordedPid : undefined);
    if (stopPid !== undefined) {
      if (!options.ownsProcess(stopPid, '_serve-host')) throw new Error(`serve host port ${port} belongs to another process`);
      await options.kill(stopPid);
      const grace = Math.min(deadline, options.clock.now() + STOP_GRACE_MS);
      while (options.isAlive(stopPid) && options.clock.now() < grace) await options.clock.sleep(25);
      if (options.isAlive(stopPid) && options.forceKill && options.ownsProcess(stopPid, '_serve-host')) {
        process.stderr.write(`serve host pid ${stopPid} ignored SIGTERM; sending SIGKILL\n`);
        try { await options.forceKill(stopPid); } catch { /* exited meanwhile */ }
      }
      while (options.isAlive(stopPid) && options.clock.now() < deadline) await options.clock.sleep(25);
      if (options.isAlive(stopPid)) throw new Error(`serve host pid ${stopPid} did not stop`);
    }
    if (!options.client && await occupied()) throw new Error(`serve host port ${port} is occupied by another process`);
    const spawned = await options.spawn(options.entry, ['_serve-host', stateDir, String(port)]);
    if (!options.client) await becomeReady(spawned.pid, true);
    const record = { pid: spawned.pid, port, ...(options.build ? { build: options.build } : {}) };
    writeRecord(record);
    return record;
  } finally { releaseLock(); }
}

export async function registerServeHost(options: ServeHostLifecycleOptions & { registration: ServeHostRegistration }): Promise<{ url: string; port: number; pid: number; started: boolean; target?: string }> {
  await ensureServeHost(options);
  if (options.client) return options.client.register(options.registration);
  return controlCall(options, 'PUT', options.registration);
}

export async function unregisterServeHost(options: ServeHostLifecycleOptions & { root: string }): Promise<{ stopped: boolean; proxyStopped: boolean }> {
  await ensureServeHost(options);
  if (options.client) return options.client.unregister(options.root);
  return controlCall(options, 'DELETE', { root: options.root });
}

export async function listServeHostRegistrations(options: ServeHostLifecycleOptions): Promise<ServeHostRegistration[]> {
  await ensureServeHost(options);
  if (options.client) return options.client.registrations();
  const result = await controlCall<{ registrations: ServeHostRegistration[] }>(options, 'GET');
  return result.registrations;
}

async function controlCall<T>(options: ServeHostLifecycleOptions, method: 'GET' | 'PUT' | 'DELETE', body?: unknown): Promise<T> {
  const port = options.port ?? 47991;
  const token = readFileSync(join(resolve(options.stateDir), 'serve-host.token'), 'utf8').trim();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/__maestro/registrations`, {
        method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) throw new Error(`serve host control ${response.status}: ${await response.text()}`);
      return await response.json() as T;
    } catch (error) { lastError = error; if (attempt < 2) await options.clock.sleep(50); }
  }
  throw lastError;
}

export async function retireLegacyServeState(options: ServeHostLifecycleOptions & {
  processes: Array<{ pid: number; kind: '_serve' | '_proxy' | 'foreground' }>;
  closeServeTab?: (root: string) => Promise<void>;
  root: string;
  main?: string;
}): Promise<{ retired: number; tabClosed: boolean; tabError?: string }> {
  const root = resolve(options.root);
  const main = options.main ?? findMainCheckout(root);
  const dir = join(main, '.maestro', 'runs', 'serve');
  const records: string[] = [];
  if (existsSync(dir)) for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const record = JSON.parse(readFileSync(path, 'utf8')) as ServeRecord;
      if (record.root !== root) continue;
      records.push(path);
    } catch { /* Ignore incomplete records owned by another worktree. */ }
  }
  let retired = 0;
  const seen = new Set<number>();
  for (const process of options.processes) {
    if (seen.has(process.pid) || !Number.isInteger(process.pid) || process.pid <= 0) continue;
    seen.add(process.pid);
    const owned = options.ownsProcess(process.pid, process.kind);
    if (!owned) continue;
    await options.kill(process.pid);
    retired++;
  }
  const matchingRecord = records.length > 0;
  let tabError: string | undefined;
  if (matchingRecord && options.closeServeTab) {
    try { await options.closeServeTab(root); }
    catch (error) { tabError = error instanceof Error ? error.message : String(error); }
  }
  for (const path of records) rmSync(path, { force: true });
  return { retired, tabClosed: matchingRecord && !!options.closeServeTab && tabError === undefined, ...(tabError === undefined ? {} : { tabError }) };
}
