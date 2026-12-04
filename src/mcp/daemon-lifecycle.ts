import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "node:net";
import { ownsProcess } from "../serve/process-owner.ts";
import { readBuildStamp } from "../build-stamp.ts";

export function resolveDaemonMainEntry(moduleUrl: string): string {
  return fileURLToPath(new URL(`../cli/main${moduleUrl.endsWith(".ts") ? ".ts" : ".js"}`, moduleUrl));
}

export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export type Health = { build: string; pid: number; root?: string; kind: "maestro-mcp-daemon" };
export type EnsureMcpDaemonOptions = {
  env: Record<string, string>; stateDir: string; port: number; build: string; clock: Clock;
  restart?: boolean; startupWaitMs?: number; pollMs?: number;
  spawn: (argv: string[], logPath: string) => { pid: number };
  isAlive: (pid: number) => boolean;
  kill: (pid: number, sig: NodeJS.Signals) => void;
  ownsProcess?: (record: { port: number; pid: number; started_at: number; build: string; root: string }, matches: (argv: string) => boolean) => boolean;
  fetchHealth?: (url: string, signal: AbortSignal) => Promise<Health | null>;
  wallNow?: () => number;
};
export type EnsureResult = { url: string; port: number; pid: number; started: boolean; replaced: boolean };
export type DaemonHostDefaults = Pick<EnsureMcpDaemonOptions, "stateDir" | "port" | "build" | "clock" | "spawn" | "isAlive" | "kill">;

/** Production host dependencies shared by launcher, headers helper, and dispatch paths. */
export function daemonHostDefaults(env: Record<string, string>): DaemonHostDefaults {
  const parsedPort = env.MAESTRO_MCP_URL ? Number(new URL(env.MAESTRO_MCP_URL).port) : NaN;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 47990;
  const stateDir = env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local", "state");
  const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
  return {
    stateDir, port, build: readBuildStamp() ?? "development", clock,
    spawn: (argv, logPath) => {
      const fd = openSync(logPath, "a");
      try {
        const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", fd, fd], env });
        child.unref();
        return { pid: child.pid! };
      } finally { closeSync(fd); }
    },
    isAlive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
    kill: (pid, signal) => { process.kill(pid, signal); },
  };
}

type DaemonRecord = { port: number; pid: number; started_at: number; build: string };
const STARTUP_WAIT_MS = 20_000;
const REUSE_PROBE_MS = 500;
const baseUrl = (port: number) => `http://127.0.0.1:${port}`;
const pause = (clock: Clock, ms: number) => clock.sleep(ms);
async function portOccupied(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}
async function defaultFetchHealth(url: string, signal: AbortSignal): Promise<Health | null> {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    const health: unknown = await response.json();
    if (!health || typeof health !== "object" || !("pid" in health) || !Number.isInteger(health.pid) ||
      !("kind" in health) || health.kind !== "maestro-mcp-daemon" || !("build" in health) || typeof health.build !== "string") return null;
    return health as Health;
  } catch { return null; }
}

/** Busy reuse is safe only when this process holds the lock, or nobody does. */
function busyLockAllowsReuse(lockPath: string): boolean {
  try {
    return Number(readFileSync(lockPath, "utf8")) === process.pid;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function readRecord(path: string): DaemonRecord | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && "pid" in value && "port" in value && "build" in value &&
      Number.isInteger(value.pid) && Number.isInteger(value.port)) return value as DaemonRecord;
  } catch { /* missing or partial record */ }
  return undefined;
}
function matching(stateDir: string) {
  return (line: string) => line.includes(`_mcp-daemon ${stateDir} `) && /\d+\s*$/.test(line);
}

export async function ensureMcpDaemon(o: EnsureMcpDaemonOptions): Promise<EnsureResult> {
  const stateDir = resolve(o.stateDir);
  const dir = join(stateDir, "maestro");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "mcp-daemon.json"), lock = path + ".lock", log = path.replace(/\.json$/, ".log");
  const waitMs = o.startupWaitMs ?? STARTUP_WAIT_MS;
  const matcher = matching(stateDir);
  const fetchHealth = o.fetchHealth ?? defaultFetchHealth;
  /**
   * Probe a recorded daemon. A probe that runs out of time on a live process is "busy", not a
   * mismatch: a daemon whose event loop is blocked still owns its record, and replacing it drops
   * every connected client (#418). Only a positive answer that names another identity, or no
   * maestro answer at all before the deadline, counts as a mismatch.
   */
  const check = async (record: DaemonRecord, timeout: number): Promise<"ok" | "busy" | "mismatch"> => {
    const signal = AbortSignal.timeout(timeout);
    const health = await fetchHealth(`${baseUrl(record.port)}/__maestro`, signal);
    if (health && health.pid === record.pid && health.kind === "maestro-mcp-daemon" && health.build === record.build) return "ok";
    return !health && signal.aborted ? "busy" : "mismatch";
  };
  const owns = (record: DaemonRecord) => (o.ownsProcess ?? ownsProcess)({ ...record, root: stateDir }, matcher);
  const reusable = async (record: DaemonRecord | undefined): Promise<EnsureResult | undefined> => {
    if (o.restart || !record || record.port !== o.port || record.build !== o.build || !o.isAlive(record.pid)) return undefined;
    const probe = await check(record, REUSE_PROBE_MS);
    // A silent daemon is trusted only while its pid still runs this state dir's daemon, so a
    // recycled pid behind a hung foreign listener is not mistaken for it. A busy probe also
    // waits when another ensure holds the lock: that holder may be SIGTERMing this pid.
    if (probe === "ok" || (probe === "busy" && owns(record) && busyLockAllowsReuse(lock)))
      return { url: `${baseUrl(record.port)}/mcp`, port: record.port, pid: record.pid, started: false, replaced: false };
    return undefined;
  };
  for (;;) {
    const reused = await reusable(readRecord(path));
    if (reused) return reused;
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const owner = Number(readFileSync(lock, "utf8"));
        const wallNow = o.wallNow ?? Date.now;
        if ((owner !== process.pid && !o.isAlive(owner)) || wallNow() - statSync(lock).mtimeMs > waitMs + 10_000) rmSync(lock, { force: true });
      } catch { /* concurrent release */ }
      await pause(o.clock, 50);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  const deadline = o.clock.now() + waitMs;
  try {
    const old = readRecord(path);
    const reused = await reusable(old);
    if (reused) return reused;
    let replaced = false;
    const ownedLive = old !== undefined && o.isAlive(old.pid) && owns(old);
    // A record whose pid now runs some other process is stale (the pid was reused after a
    // reboot). Remove it and fall through: never kill the foreign pid, and let the port checks
    // decide whether an existing daemon can be adopted or a foreign listener blocks startup.
    if (old !== undefined && o.isAlive(old.pid) && !ownedLive) rmSync(path, { force: true });
    if (old !== undefined && ownedLive) {
      o.kill(old.pid, "SIGTERM");
      replaced = true;
      while (o.isAlive(old.pid) && o.clock.now() < deadline) await pause(o.clock, 50);
      if (o.isAlive(old.pid)) throw new Error(`MCP daemon pid ${old.pid} did not stop on port ${o.port}`);
    } else {
      const health = await fetchHealth(`${baseUrl(o.port)}/__maestro`, AbortSignal.timeout(REUSE_PROBE_MS));
      if (health?.kind === "maestro-mcp-daemon" && health.build === o.build && o.isAlive(health.pid)) {
        const record: DaemonRecord = { port: o.port, pid: health.pid, started_at: o.clock.now(), build: health.build };
        const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
        writeFileSync(temp, JSON.stringify(record)); renameSync(temp, path);
        return { url: `${baseUrl(o.port)}/mcp`, port: o.port, pid: health.pid, started: false, replaced: false };
      }
      if (await portOccupied(o.port)) throw new Error(`MCP daemon port ${o.port} is occupied by another process`);
    }
    const main = resolveDaemonMainEntry(import.meta.url);
    const argv = [process.execPath, main, "_mcp-daemon", stateDir, String(o.port)];
    const pid = o.spawn(argv, log).pid;
    const record: DaemonRecord = { port: o.port, pid, started_at: o.clock.now(), build: o.build };
    let lastReason = "no health response";
    while (o.clock.now() < deadline) {
      if (!o.isAlive(pid)) throw new Error(`MCP daemon pid ${pid} exited before becoming healthy`);
      const health = await fetchHealth(`${baseUrl(o.port)}/__maestro`, AbortSignal.timeout(Math.max(1, deadline - o.clock.now())));
      if (health?.pid === pid && health.kind === "maestro-mcp-daemon" && health.build === o.build) {
        const temp = `${path}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify(record)); renameSync(temp, path);
        return { url: `${baseUrl(o.port)}/mcp`, port: o.port, pid, started: true, replaced };
      }
      if (health) lastReason = "identity mismatch";
      await pause(o.clock, o.pollMs ?? 50);
    }
    try { o.kill(pid, "SIGTERM"); } catch { /* child exited */ }
    throw new Error(`MCP daemon failed to start on port ${o.port} within ${waitMs}ms (${lastReason})`);
  } finally { rmSync(lock, { force: true }); }
}
