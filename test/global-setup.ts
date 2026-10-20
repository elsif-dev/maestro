import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const systemTmpdir = tmpdir();
let runDir: string | undefined;

export function globalSetup(): void {
  runDir = mkdtempSync(join(systemTmpdir, "maestro-test-run-"));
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
