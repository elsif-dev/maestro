import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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

export type PortSlot = { range: string; link: string; runDir: string };

/**
 * Claims a free port slot for `runDir` by creating the symlink `maestro-test-ports-<n>` in `dir`
 * that points at it; symlink creation is atomic, so two runs never hold the same slot. A slot
 * whose run dir is gone or whose owner (`owner.pid`) has exited is reclaimed, but only after
 * every unclaimed slot is taken.
 */
export function claimPortSlot(dir: string, runDir: string): PortSlot {
  const [lo, hi] = TEST_PORT_RANGE.split("-").map(Number) as [number, number];
  const size = (hi - lo + 1) / PORT_SLOTS;
  const slot = (n: number): PortSlot => ({ range: `${lo + n * size}-${lo + (n + 1) * size - 1}`, link: join(dir, `maestro-test-ports-${n}`), runDir });
  const tryLink = (n: number): boolean => {
    try {
      symlinkSync(runDir, slot(n).link);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  for (let n = 0; n < PORT_SLOTS; n++) if (tryLink(n)) return slot(n);
  for (let n = 0; n < PORT_SLOTS; n++) {
    let owner: string;
    try { owner = readlinkSync(slot(n).link); } catch { owner = ""; }
    if (owner && ownerAlive(owner)) continue;
    try { if (!owner || readlinkSync(slot(n).link) === owner) unlinkSync(slot(n).link); } catch { /* Another run reclaimed it first. */ }
    if (tryLink(n)) return slot(n);
  }
  throw new Error(`all ${PORT_SLOTS} test port slots in ${TEST_PORT_RANGE} are held by live test runs (${dir}/maestro-test-ports-*)`);
}

/** Frees `slot` if this run still holds it. */
export function releasePortSlot(slot: PortSlot): void {
  try {
    if (readlinkSync(slot.link) === slot.runDir) unlinkSync(slot.link);
  } catch { /* Already gone. */ }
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

export function globalSetup(): void {
  // Sweep stale test run directories before creating a new one
  reapStaleRunServeChildren(systemTmpdir);
  sweepStaleRunDirs(systemTmpdir, Date.now(), process.getuid?.() ?? 0);
  runDir = mkdtempSync(join(systemTmpdir, "maestro-test-run-"));
  writeFileSync(join(runDir, "owner.pid"), String(process.pid));
  portSlot = claimPortSlot(systemTmpdir, runDir);
  process.env.TMPDIR = runDir;
  process.env.MAESTRO_PORTS_RANGE = portSlot.range;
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
