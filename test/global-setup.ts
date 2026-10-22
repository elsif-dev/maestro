import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const systemTmpdir = tmpdir();
let runDir: string | undefined;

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
  sweepStaleRunDirs(systemTmpdir, Date.now(), process.getuid?.() ?? 0);
  runDir = mkdtempSync(join(systemTmpdir, "maestro-test-run-"));
  writeFileSync(join(runDir, "owner.pid"), String(process.pid));
  process.env.TMPDIR = runDir;
}

export function isRunServeChild(argv: string[], dir: string): boolean {
  const command = argv[1] ?? "";
  return /\/(?:src|dist)\/cli\/main\.(?:ts|js)$/.test(command) &&
    (argv[2] === "_serve" || argv[2] === "_proxy") &&
    (argv[3] ?? "").startsWith(dir + "/");
}

function runServeChildren(dir: string): number[] {
  try {
    return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).flatMap((entry) => {
      try {
        const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean);
        return isRunServeChild(argv, dir) ? [Number(entry)] : [];
      } catch { return []; }
    });
  } catch {
    try {
      return execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n").flatMap((line) => {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        return match && isRunServeChild(match[2]!.split(/\s+/), dir) ? [Number(match[1])] : [];
      });
    } catch { return []; }
  }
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
  try {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    console.warn(`Could not remove test temp directory ${runDir}:`, error);
  }
}
