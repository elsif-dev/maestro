#!/usr/bin/env node
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeWorkspaceFixture } from "../test/helpers/workspace-fixture.ts";

/**
 * Idempotently rebuilds `destination` as a fresh copy of `makeWorkspaceFixture()`'s planted
 * workspace, for the manual sign-off scenarios (S20-S24) to run against.
 */
export function seed(destination: string): { workspace: string; cloneUrl: string } {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });

  const fixture = makeWorkspaceFixture();
  cpSync(fixture.root, destination, { recursive: true });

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
