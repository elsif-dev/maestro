import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { seed } from "../../scripts/seed-f11-recipe-signoff.ts";
import { tempDir } from "../helpers/tmp.ts";

const MARKER = ".seeded-by-seed-f11-recipe-signoff";

/** Ignore git internals because object hashes and timestamps vary between fixture copies. */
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

test("seed() copies the complete F11 recipe fixture", () => {
  const destination = join(tempDir("maestro-seed-f11-recipe-signoff-"), "signoff");
  const result = seed(destination);
  const workspace = result.workspace;

  assert.equal(existsSync(workspace), true);
  assert.equal(existsSync(result.cloneUrl), true);
  assert.match(workspace, /acme-workspace$/);
  assert.equal(existsSync(join(destination, MARKER)), true);
  for (const service of ["api", "web", "shared", "worker", "notes"]) {
    assert.equal(existsSync(join(workspace, "services", service)), true, `services/${service} missing`);
  }
  assert.equal(existsSync(join(destination, "remotes", "billing.git")), true);

  const api = join(workspace, "services", "api");
  const compose = readFileSync(join(api, "docker-compose.yml"), "utf8");
  assert.match(compose, /sidecar/);
  assert.match(compose, /healthcheck:/);
  assert.match(readFileSync(join(api, "compose.yml"), "utf8"), /3999/);
  assert.equal(JSON.parse(readFileSync(join(api, "package.json"), "utf8")).scripts.stop, "node scripts/stop.js");
  assert.match(readFileSync(join(api, ".maestro", "config.yml"), "utf8"), /fixture-extra/);
  assert.match(readFileSync(join(workspace, "services", "worker", "Makefile"), "utf8"), /start:[\s\S]*stop:[\s\S]*health:/);
  const webScripts = JSON.parse(readFileSync(join(workspace, "services", "web", "package.json"), "utf8")).scripts;
  assert.equal(webScripts.stop, "node scripts/stop.js");
  assert.equal("health" in webScripts, false);
});

test("seed() called twice rebuilds the same fixture without accumulating files", () => {
  const destination = join(tempDir("maestro-seed-f11-recipe-signoff-"), "signoff");
  const first = seed(destination);
  const firstListing = listing(destination);
  assert.equal(existsSync(first.workspace), true);
  assert.equal(existsSync(first.cloneUrl), true);

  const second = seed(destination);
  assert.equal(existsSync(second.workspace), true);
  assert.equal(existsSync(second.cloneUrl), true);
  assert.deepEqual(listing(destination), firstListing);
});

test("seed() refuses a non-empty unmarked destination and preserves its contents", () => {
  const destination = join(tempDir("maestro-seed-f11-recipe-signoff-"), "signoff");
  mkdirSync(destination, { recursive: true });
  const precious = join(destination, "important.txt");
  writeFileSync(precious, "keep me\n");

  assert.throws(() => seed(destination), /seed-f11-recipe-signoff/);
  assert.equal(readFileSync(precious, "utf8"), "keep me\n");
});

test("seed() accepts an empty destination directory", () => {
  const destination = join(tempDir("maestro-seed-f11-recipe-signoff-"), "signoff");
  mkdirSync(destination, { recursive: true });

  const result = seed(destination);
  assert.equal(existsSync(result.workspace), true);
});
