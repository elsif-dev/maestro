import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { firstBlock } from "../../src/ports/assign.ts";
import { PORT_SLOTS, TEST_PORT_RANGE } from "../global-setup.ts";

const TEST_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
/** Blocks in the tests' `ports` config: one run's slot of TEST_PORT_RANGE (MAESTRO_PORTS_RANGE from global setup, block 10). */
const [lo, hi] = TEST_PORT_RANGE.split("-").map(Number) as [number, number];
const DEFAULT_BLOCKS = (hi - lo + 1) / PORT_SLOTS / 10;

/** A `git worktree add` call written as an argument list, in either quote style: `'worktree', 'add', ...` or `"worktree", "add", ...`. */
const WORKTREE_ADD = /["']worktree["'],\s*["']add["'],([^)\n]*)/g;
/** Its literal `-b`/`-qb` branch argument, wherever it falls in the list. Branches passed in a variable are not seen. */
const BRANCH_ARG = /["']-q?b["'],\s*["']([^"']+)["']/;

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(path);
    return entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

// Port blocks are hashed from the branch, and test files run in parallel, so two files that
// create a worktree on the same branch (or on branches hashing to the same block) collide on
// one port block and serve/proxy startup fails with EADDRINUSE (#127).
test("test files that create worktrees use branches with distinct port blocks", () => {
  const owners = new Map<string, string>();
  for (const file of testFiles(TEST_ROOT)) {
    const name = relative(TEST_ROOT, file);
    for (const call of readFileSync(file, "utf8").matchAll(WORKTREE_ADD)) {
      const branch = BRANCH_ARG.exec(call[1]!)?.[1];
      if (branch === undefined) continue;
      const owner = owners.get(branch);
      assert.ok(owner === undefined || owner === name, `${branch} is used by both ${owner} and ${name}`);
      owners.set(branch, name);
    }
  }
  // The scan sees every call shape in use: single quotes with -qb, double quotes with -qb, and -q ... -b.
  assert.equal(owners.get("feat/tasks-t66-demo-task"), "serve/open-page.test.ts");
  assert.equal(owners.get("feat/serve-cli"), "cli/cli.test.ts");
  assert.equal(owners.get("owner-32"), "cli/queue.test.ts");
  assert.equal(owners.get("worker-side"), "mcp/worker.test.ts");
  const blocks = new Map<number, string>();
  for (const [branch, file] of owners) {
    const block = firstBlock(branch, DEFAULT_BLOCKS);
    const other = blocks.get(block);
    assert.ok(other === undefined || owners.get(other) === file, `${branch} (${file}) and ${other} (${owners.get(other!)}) hash to port block ${block}`);
    blocks.set(block, branch);
  }
});
