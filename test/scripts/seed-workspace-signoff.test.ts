import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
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

// Bounce 4: seed() must not rm -rf a destination it did not create. An empty destination or a
// prior seed() output (marked by its own marker file) can be safely replaced, but a destination
// with unrelated content must be left alone and reported as a clear error.
test("seed() refuses to replace a non-empty destination it did not create", () => {
  const destination = join(tempDir("maestro-seed-workspace-signoff-"), "signoff");
  mkdirSync(destination, { recursive: true });
  writeFileSync(join(destination, "important.txt"), "do not delete me\n");

  assert.throws(() => seed(destination), /seed-workspace-signoff/);
  assert.equal(existsSync(join(destination, "important.txt")), true, "unrelated content must survive the refused seed()");
});

test("seed() accepts an empty destination directory", () => {
  const destination = join(tempDir("maestro-seed-workspace-signoff-"), "signoff");
  mkdirSync(destination, { recursive: true });

  const result = seed(destination);
  assert.equal(existsSync(result.workspace), true);
});
