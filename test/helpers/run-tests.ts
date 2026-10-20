import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "maestro-test-run-"));

try {
  const args = process.argv.slice(2);
  const result = spawnSync(process.execPath, [
    "--import", "./test/helpers/temp-root.ts",
    ...(args.length ? args : ["--test", "--test-concurrency=4", "test/**/*.test.ts"]),
  ], {
    env: { ...process.env, TMPDIR: root },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
