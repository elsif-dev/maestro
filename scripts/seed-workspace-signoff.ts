#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeWorkspaceFixture } from "../test/helpers/workspace-fixture.ts";

const MARKER = ".seeded-by-seed-workspace-signoff";

/**
 * Idempotently rebuilds `destination` as a fresh copy of `makeWorkspaceFixture()`'s planted
 * workspace, for the manual sign-off scenarios (S20-S24) to run against. Only replaces a
 * `destination` that is absent, empty, or already carries this script's own marker file —
 * anything else is left untouched and reported as an error.
 */
export function seed(destination: string): { workspace: string; cloneUrl: string } {
  if (existsSync(destination)) {
    const isEmpty = readdirSync(destination).length === 0;
    const isOwnOutput = existsSync(join(destination, MARKER));
    if (!isEmpty && !isOwnOutput) {
      throw new Error(`seed-workspace-signoff: refusing to replace ${destination}: it exists, is non-empty, and has no ${MARKER} marker`);
    }
    rmSync(destination, { recursive: true, force: true });
  }
  mkdirSync(destination, { recursive: true });

  const fixture = makeWorkspaceFixture();
  cpSync(fixture.root, destination, { recursive: true });
  writeFileSync(join(destination, MARKER), "");

  return {
    workspace: resolve(destination, relative(fixture.root, fixture.workspace)),
    cloneUrl: resolve(destination, relative(fixture.root, fixture.cloneUrl)),
  };
}

function main(): void {
  const result = seed(resolve(".maestro/runs/signoff-486"));
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
