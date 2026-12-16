import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { seed } from "../../scripts/seed-workspace-signoff.ts";
import { tempDir } from "../helpers/tmp.ts";

/** Relative paths of every file and directory under `root`. A `.git` directory (a repo's own,
 * or a bare remote such as `remotes/billing.git`) is listed but never descended into: its
 * internal contents (commit timestamps, object hashes) are non-deterministic across runs. */
function listing(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    if (entry.name === ".git-home") continue;
    const rel = prefix ? join(prefix, entry.name) : entry.name;
    out.push(rel);
    if (entry.isDirectory() && !entry.name.endsWith(".git")) out.push(...listing(root, rel));
  }
  return out.sort();
}

test("seed() produces a fresh workspace copy with every expected service and the clone remote", () => {
  const destination = join(tempDir("maestro-seed-workspace-signoff-"), "signoff");
  const result = seed(destination);

  assert.equal(existsSync(result.workspace), true);
  assert.equal(existsSync(result.cloneUrl), true);
  assert.match(result.workspace, /acme-workspace$/);

  for (const service of ["api", "web", "shared", "worker", "notes"]) {
    assert.equal(existsSync(join(result.workspace, "services", service)), true, `services/${service} missing`);
  }
});

test("seed() called twice does not accumulate leftovers from the first run", () => {
  const destination = join(tempDir("maestro-seed-workspace-signoff-"), "signoff");

  const first = seed(destination);
  const firstListing = listing(destination);
  assert.equal(existsSync(first.workspace), true);
  assert.equal(existsSync(first.cloneUrl), true);

  const second = seed(destination);
  const secondListing = listing(destination);
  assert.equal(existsSync(second.workspace), true);
  assert.equal(existsSync(second.cloneUrl), true);

  assert.deepEqual(secondListing, firstListing);
});
