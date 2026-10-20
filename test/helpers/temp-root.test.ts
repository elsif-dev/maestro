import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("./run-tests.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./temp-root-fixture.ts", import.meta.url));

for (const fails of [false, true]) {
  test(`temp roots are removed after a ${fails ? "failing" : "passing"} test run`, () => {
    const env = { ...process.env, MAESTRO_TEMP_FIXTURE_FAIL: fails ? "1" : "0" };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [runner, "--test", fixture], {
      encoding: "utf8",
      env,
    });

    assert.equal(run.status, fails ? 1 : 0, run.stderr || run.stdout);
    const match = run.stdout.match(/TMP_PATHS (\{[^\n]+\})/);
    assert.ok(match, run.stdout);
    const paths = JSON.parse(match[1]!) as { root: string; leaf: string };
    assert.match(basename(paths.root), /^maestro-test-\d+-[\w-]+$/);
    assert.equal(dirname(paths.leaf), paths.root);
    assert.equal(existsSync(paths.leaf), false);
    assert.equal(existsSync(paths.root), false);
    assert.equal(existsSync(dirname(paths.root)), false);
  });
}
