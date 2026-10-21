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

export function globalTeardown(): void {
  if (!runDir) return;
  try {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    console.warn(`Could not remove test temp directory ${runDir}:`, error);
  }
}
