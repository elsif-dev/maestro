import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeUxDir, uxPaths } from "./paths.ts";

function template(slug: string, sourceSha: string): string {
  return `# ${slug}
**Status:** Draft
**Review:** ${slug}
**Source:** ${sourceSha}; reference screenshots: no

## Flows

## Screens and states

## Accessibility

## Changes from current app

none

## Revisions
`;
}

export function init(root: string, slug: string, o: { sourceSha: string }): { dir: string; created: boolean } {
  assertSafeUxDir(root, slug);
  const paths = uxPaths(root, slug);
  mkdirSync(join(paths.mockups, "assets"), { recursive: true });
  mkdirSync(paths.versions, { recursive: true });
  mkdirSync(paths.reference, { recursive: true });
  let created = true;
  try {
    writeFileSync(paths.ux, template(slug, o.sourceSha), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    created = false;
  }
  return { dir: paths.dir, created };
}
