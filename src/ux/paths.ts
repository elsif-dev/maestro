import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";

export class UxError extends Error {}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+){0,4}$/;

export function validSlug(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new UxError(`bad slug ${slug}; use kebab-case, at most five words`);
  return slug;
}

export function uxDir(root: string, slug: string): string {
  return join(root, ".maestro", "docs", "ux", validSlug(slug));
}

/**
 * Throws before anything under the review dir is read or written if a symlink
 * anywhere between `root` and the review dir (or the review dir itself) would
 * redirect that access outside `root` — e.g. `.maestro`, `.maestro/docs` or
 * `.maestro/docs/ux` replaced with a symlink to an unrelated directory.
 */
export function assertSafeUxDir(root: string, slug: string): void {
  validSlug(slug);
  let current = root;
  for (const part of [".maestro", "docs", "ux", slug]) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new UxError(`refusing to use symlinked path component ${current}`);
    }
  }
  if (!existsSync(current)) return; // the review dir doesn't exist yet; init() will create it for real.
  const rootReal = realpathSync(root);
  const dirReal = realpathSync(current);
  const rel = relative(rootReal, dirReal);
  if (rel === "" || rel.startsWith("..") || rel.split(sep).includes("..")) {
    throw new UxError(`review dir resolves outside root: ${current}`);
  }
}

export type UxPaths = {
  dir: string;
  ux: string;
  mockups: string;
  versions: string;
  reference: string;
  feedback: string;
  rounds: string;
};

export function uxPaths(root: string, slug: string): UxPaths {
  const dir = uxDir(root, slug);
  return {
    dir,
    ux: join(dir, "ux.md"),
    mockups: join(dir, "mockups"),
    versions: join(dir, "versions"),
    reference: join(dir, "reference"),
    feedback: join(dir, "feedback.jsonl"),
    rounds: join(dir, "rounds.jsonl"),
  };
}
