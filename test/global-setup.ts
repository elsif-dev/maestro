import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const systemTmpdir = tmpdir();
let runDir: string | undefined;
let portSlot: PortSlot | undefined;

/**
 * Ports for test fixtures, kept apart from the default 20000-29999 range that live worktree
 * servers on the same machine use (#142), and below the Linux ephemeral range (32768+) that
 * outgoing connections and `listen(0)` draw from. Each run takes one of PORT_SLOTS slices of it.
 */
export const TEST_PORT_RANGE = "10000-19999";

/**
 * TEST_PORT_RANGE is split into this many slots, and each test run claims one for its fixtures.
 * Every run has its own temporary store, so concurrent runs (the merge queue's QA beside a
 * worktree's) cannot see each other's port rows; sharing one range, they hash a fixture branch to
 * the same block, both probe it free, and the slower run fails to bind (#160).
 */
export const PORT_SLOTS = 10;

/**
 * Ports a fixture picks itself (`reservePort` in test/helpers/ports.ts), split into the same
 * PORT_SLOTS slots. It sits below the Linux ephemeral range (32768+) so no `listen(0)` or outgoing
 * connection can take a reserved port while a test has it unbound (#340), and apart from
 * TEST_PORT_RANGE so it never meets a port the store assigns.
 */
export const TEST_FIXTURE_PORT_RANGE = "30000-32759";

/** Slot n is held by listening on 127.0.0.1:(PORT_SLOT_LOCK_BASE + n), just below TEST_PORT_RANGE. */
export const PORT_SLOT_LOCK_BASE = 9990;

export type PortSlot = { range: string; fixtures: string; lock: Server };

/**
 * Claims the first free port slot by listening on its lock port. The kernel lets one socket listen
 * on a port and frees it when the process exits however it exits, so two live runs never hold the
 * same slot and a crashed run leaves nothing to reclaim. Release with `releasePortSlot`.
 */
export async function claimPortSlot(lockPort: (n: number) => number = (n) => PORT_SLOT_LOCK_BASE + n): Promise<PortSlot> {
  const [lo, hi] = TEST_PORT_RANGE.split("-").map(Number) as [number, number];
  const size = (hi - lo + 1) / PORT_SLOTS;
  for (let n = 0; n < PORT_SLOTS; n++) {
    const lock = createServer();
    const held = await new Promise<boolean>((resolve, reject) => {
      lock.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
      lock.listen({ port: lockPort(n), host: "127.0.0.1", exclusive: true }, () => resolve(true));
    });
    if (!held) continue;
    lock.unref();
    const [fixtureLo, fixtureHi] = TEST_FIXTURE_PORT_RANGE.split("-").map(Number) as [number, number];
    const fixtureSize = (fixtureHi - fixtureLo + 1) / PORT_SLOTS;
    return { range: `${lo + n * size}-${lo + (n + 1) * size - 1}`,
      fixtures: `${fixtureLo + n * fixtureSize}-${fixtureLo + (n + 1) * fixtureSize - 1}`, lock };
  }
  throw new Error(`all ${PORT_SLOTS} test port slots in ${TEST_PORT_RANGE} are held by live test runs (lock ports ${lockPort(0)}-${lockPort(PORT_SLOTS - 1)})`);
}

/** Frees `slot` for another run. */
export function releasePortSlot(slot: PortSlot): void {
  slot.lock.close();
}

/**
 * Sweep stale maestro-test-run-* directories in the system temp directory
 * that are owned by the current uid, whose mtime is over 1 hour old, and whose
 * owning test process (recorded in `owner.pid`) is no longer alive.
 * Returns the number of directories removed.
 */
export function sweepStaleRunDirs(dir: string, now: number, uid: number): number {
  let removed = 0;
  try {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      if (!/^maestro-test-run-/.test(entry)) continue;
      const fullPath = join(dir, entry);
      try {
        const stat = statSync(fullPath);
        if (!stat.isDirectory()) continue;
        if (stat.uid !== uid) continue;
        const ageMs = now - stat.mtimeMs;
        if (ageMs <= 60 * 60 * 1000) continue; // 1 hour
        if (ownerAlive(fullPath)) continue;
        rmSync(fullPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        removed++;
      } catch {
        // Ignore errors for individual directories
      }
    }
  } catch {
    // Ignore if can't read directory
  }
  return removed;
}

/** True when the run dir records a pid that is still running. */
function ownerAlive(runDir: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(runDir, "owner.pid"), "utf8"));
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function globalSetup(): Promise<void> {
  // Sweep stale test run directories before creating a new one
  reapStaleRunServeChildren(systemTmpdir);
  sweepStaleRunDirs(systemTmpdir, Date.now(), process.getuid?.() ?? 0);
  runDir = mkdtempSync(join(systemTmpdir, "maestro-test-run-"));
  writeFileSync(join(runDir, "owner.pid"), String(process.pid));
  portSlot = await claimPortSlot();
  process.env.TMPDIR = runDir;
  process.env.MAESTRO_HOME = runDir;
  process.env.MAESTRO_PORTS_RANGE = portSlot.range;
  process.env.MAESTRO_TEST_FIXTURE_PORTS = portSlot.fixtures;
  process.env.MAESTRO_SERVE_HOST_PORT = "disabled";
  // Serve host and MCP daemon state default to ~/.local/state; keep tests off the user's live hosts (#342).
  process.env.XDG_STATE_HOME = join(runDir, "state");
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      if (runDir) for (const pid of runServeChildren(runDir)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
      }
      if (portSlot) releasePortSlot(portSlot);
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    });
  }
}

export function isRunServeChild(argv: string[], dir: string): boolean {
  const command = argv[1] ?? "";
  if (!/\/(?:src|dist)\/cli\/main\.(?:ts|js)$/.test(command)) return false;
  const root = argv[2] === "serve" && argv[3] === "--foreground" ? argv[4] : argv[3];
  return (argv[2] === "_serve" || argv[2] === "_proxy" || argv[2] === "serve" && argv[3] === "--foreground") &&
    (root ?? "").startsWith(dir + "/");
}

export function isStaleRunServeChild(argv: string[], processUid: number, currentUid: number, systemDir: string, runDirExists: boolean, liveOwner: boolean): boolean {
  if (processUid !== currentUid) return false;
  const root = argv[2] === "serve" && argv[3] === "--foreground" ? argv[4] ?? "" : argv[3] ?? "";
  const prefix = resolve(systemDir) + "/maestro-test-run-";
  if (!root.startsWith(prefix)) return false;
  const suffix = root.slice(prefix.length);
  const slash = suffix.indexOf("/");
  if (slash <= 0) return false;
  const dir = prefix + suffix.slice(0, slash);
  return isRunServeChild(argv, dir) && (!runDirExists || !liveOwner);
}

export function parsePsServeLine(line: string): { pid: number; uid: number; argv: string[] } | undefined {
  const foreground = /^\s*(\d+)\s+(\d+)\s+(.+?\/(?:src|dist)\/cli\/main\.(?:ts|js))\s+serve --foreground (.+)$/.exec(line);
  if (foreground) return { pid: Number(foreground[1]), uid: Number(foreground[2]), argv: ["", foreground[3]!, "serve", "--foreground", foreground[4]!] };
  const row = /^\s*(\d+)\s+(\d+)\s+(.+?\/(?:src|dist)\/cli\/main\.(?:ts|js))\s+(_serve|_proxy)\s+(.+)$/.exec(line);
  if (!row) return undefined;
  const tail = row[4] === "_serve" ? /^(.*)\s+(\d+)$/.exec(row[5]!) : /^(.*)\s+(\d+)\s+\S+\s+\S+$/.exec(row[5]!);
  if (!tail) return undefined;
  return { pid: Number(row[1]), uid: Number(row[2]), argv: ["", row[3]!, row[4]!, tail[1]!, tail[2]!] };
}

type ServeChild = { pid: number; uid: number; argv: string[] };

function serveChildren(select: (child: ServeChild) => boolean): number[] {
  try {
    return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).flatMap((entry) => {
      const pid = Number(entry);
      try {
        const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean);
        const uid = statSync(`/proc/${entry}`).uid;
        return select({ pid, uid, argv }) ? [pid] : [];
      } catch { return []; }
    });
  } catch {
    try {
      return execFileSync("ps", ["-eo", "pid=,uid=,args="], { encoding: "utf8" }).split("\n").flatMap((line) => {
        const child = parsePsServeLine(line);
        return child && select(child) ? [child.pid] : [];
      });
    } catch { return []; }
  }
}

export function serveChildrenForRoot(root: string): number[] {
  return serveChildren(({ argv }) => {
    const childRoot = argv[2] === "serve" && argv[3] === "--foreground" ? argv[4] ?? "" : argv[3] ?? "";
    return (childRoot === root || childRoot.startsWith(root + "/")) &&
      isRunServeChild(argv, root === childRoot ? resolve(root, "..") : root);
  });
}

function reapStaleRunServeChildren(systemDir: string): void {
  const uid = process.getuid?.() ?? 0;
  for (const pid of serveChildren(({ argv, uid: processUid }) => {
    const root = argv[2] === "serve" && argv[3] === "--foreground" ? argv[4] ?? "" : argv[3] ?? "";
    const match = root.slice((resolve(systemDir) + "/").length).split("/")[0];
    const dir = join(systemDir, match ?? "");
    const exists = /^maestro-test-run-/.test(match ?? "") && statOrUndefined(dir)?.isDirectory() === true;
    return isStaleRunServeChild(argv, processUid, uid, systemDir, exists, exists && ownerAlive(dir));
  })) {
    try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
  }
}

function statOrUndefined(path: string): ReturnType<typeof statSync> | undefined {
  try { return statSync(path); } catch { return undefined; }
}

function runServeChildren(dir: string): number[] {
  return serveChildren(({ argv }) => isRunServeChild(argv, dir));
}

async function stopRunServeChildren(dir: string): Promise<void> {
  const children = runServeChildren(dir);
  for (const pid of children) {
    if (!runServeChildren(dir).includes(pid)) continue;
    try { process.kill(pid, "SIGTERM"); } catch { /* The child exited. */ }
  }
  for (let attempt = 0; attempt < 10 && children.some((pid) => runServeChildren(dir).includes(pid)); attempt++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  for (const pid of children) {
    if (!runServeChildren(dir).includes(pid)) continue;
    try { process.kill(pid, "SIGKILL"); } catch { /* The child exited. */ }
  }
}

export async function globalTeardown(): Promise<void> {
  if (!runDir) return;
  await stopRunServeChildren(runDir);
  if (portSlot) releasePortSlot(portSlot);
  try {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    console.warn(`Could not remove test temp directory ${runDir}:`, error);
  }
}
