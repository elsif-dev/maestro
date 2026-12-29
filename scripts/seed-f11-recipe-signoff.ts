#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeWorkspaceFixture } from "../test/helpers/workspace-fixture.ts";

const MARKER = ".seeded-by-seed-f11-recipe-signoff";

/** Rebuilds the F11 sign-off workspace from the shared fixture. */
export function seed(destination: string): { workspace: string; cloneUrl: string } {
  if (existsSync(destination)) {
    const isEmpty = readdirSync(destination).length === 0;
    const isOwnOutput = existsSync(join(destination, MARKER));
    if (!isEmpty && !isOwnOutput) {
      throw new Error(`seed-f11-recipe-signoff: refusing to replace ${destination}: it exists, is non-empty, and has no ${MARKER} marker`);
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
  console.log(JSON.stringify(seed(resolve(".maestro/runs/f11-recipe-signoff")), null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
