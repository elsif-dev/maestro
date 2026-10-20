import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("test processes use a temp root that is removed on exit", () => {
  const parentRoot = tmpdir();
  assert.match(basename(parentRoot), /^maestro-test-\d+-[\w-]+$/);

  const preload = fileURLToPath(new URL("./temp-root.ts", import.meta.url));
  const child = spawnSync(process.execPath, [
    "--import", preload,
    "--input-type=module", "-e",
    'import { tmpdir } from "node:os"; console.log(tmpdir());',
  ], { encoding: "utf8" });

  assert.equal(child.status, 0, child.stderr);
  const childRoot = child.stdout.trim();
  assert.equal(dirname(childRoot), parentRoot);
  assert.equal(existsSync(childRoot), false);

  const runner = fileURLToPath(new URL("./run-tests.ts", import.meta.url));
  const failedRun = spawnSync(process.execPath, [
    runner, "--input-type=module", "-e",
    'import { tmpdir } from "node:os"; console.log(tmpdir()); process.exit(7);',
  ], { encoding: "utf8" });

  assert.equal(failedRun.status, 7, failedRun.stderr);
  const failedRoot = failedRun.stdout.trim();
  assert.match(basename(failedRoot), /^maestro-test-\d+-[\w-]+$/);
  assert.equal(existsSync(dirname(failedRoot)), false);
});
