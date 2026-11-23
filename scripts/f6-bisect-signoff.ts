#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The only directory this setup may remove. Any other path is refused before deletion. */
const SIGN_OFF_DIR = "/tmp/maestro-f6-bisect-signoff";
/** Child temp root, inside the throwaway directory, so sqlite stores stay under it. */
const SIGN_OFF_TMP = join(SIGN_OFF_DIR, "tmp");
const REPO = realpathSync(dirname(dirname(fileURLToPath(import.meta.url))));

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

/** lstat, not existsSync: a dangling symlink still exists, and existsSync reports it missing. */
function linkStat(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function resolvedPath(path: string): string {
  const stat = linkStat(path);
  if (stat?.isSymbolicLink()) throw new Error(`Refusing to delete symlinked path ${path}`);
  if (stat) return realpathSync(path);
  const parent = dirname(path);
  const name = path.slice(parent.length + 1);
  const parentStat = linkStat(parent);
  if (parentStat?.isSymbolicLink()) throw new Error(`Refusing to delete symlinked path ${parent}`);
  const parentReal = parentStat ? realpathSync(parent) : resolve(parent);
  return resolve(parentReal, name);
}

function assertRealSignoffDir(path: string): void {
  if (resolve(path) !== SIGN_OFF_DIR) {
    throw new Error(`Refusing to delete ${path}: only ${SIGN_OFF_DIR} may be removed`);
  }
  let cursor = path;
  for (;;) {
    if (linkStat(cursor)?.isSymbolicLink()) {
      throw new Error(`Refusing to delete symlinked path ${cursor}`);
    }
    if (cursor === "/tmp") break;
    const parent = dirname(cursor);
    if (parent === cursor) throw new Error(`Refusing to delete ${path}`);
    cursor = parent;
  }
  const stat = linkStat(path);
  if (stat && !stat.isDirectory()) {
    throw new Error(`Refusing to delete ${path}: not a directory`);
  }
  const actual = resolvedPath(path);
  if (actual !== SIGN_OFF_DIR) {
    throw new Error(`Refusing to delete ${path}: real path is ${actual}`);
  }
  const homeMaestro = join(homedir(), ".maestro");
  const protectedRoots = [REPO, existsSync(homeMaestro) ? realpathSync(homeMaestro) : resolve(homeMaestro)];
  for (const root of protectedRoots) {
    if (within(actual, root) || within(root, actual)) {
      throw new Error(`Refusing to delete ${actual}: overlaps ${root}`);
    }
  }
}

function assertAcceptedDirectory(): void {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    throw new Error(`Refusing directory argument ${args.join(" ")}: this script accepts only ${SIGN_OFF_DIR}`);
  }
  const requested = process.env.F6_SIGNOFF_DIR;
  if (requested !== undefined && resolve(requested) !== SIGN_OFF_DIR) {
    throw new Error(`Refusing directory other than ${SIGN_OFF_DIR}: F6_SIGNOFF_DIR=${requested}`);
  }
  assertRealSignoffDir(SIGN_OFF_DIR);
}

function removeSignoffDir(): void {
  assertRealSignoffDir(SIGN_OFF_DIR);
  const stat = linkStat(SIGN_OFF_DIR);
  if (stat?.isSymbolicLink() || (stat !== undefined && !stat.isDirectory())) {
    throw new Error(`Refusing to delete ${SIGN_OFF_DIR}: not a real directory`);
  }
  if (stat) rmSync(SIGN_OFF_DIR, { recursive: true, force: true, maxRetries: 10 });
}

function prepareSignoffDir(): void {
  removeSignoffDir();
  mkdirSync(SIGN_OFF_DIR, { mode: 0o700 });
  mkdirSync(SIGN_OFF_TMP, { mode: 0o700 });
  assertRealSignoffDir(SIGN_OFF_DIR);
}

function runFrames(): number {
  const child = spawnSync("npm", [
    "run", "test:file", "--",
    "--test-name-pattern", "F6 sign-off frame",
    "test/queue/status.test.ts",
  ], {
    cwd: REPO,
    env: { ...process.env, F6_SIGNOFF_DIR: SIGN_OFF_DIR, TMPDIR: SIGN_OFF_TMP },
    stdio: "inherit",
  });
  if (child.error) throw child.error;
  if (child.status === null) {
    throw new Error(child.signal ? `sign-off tests killed by ${child.signal}` : "sign-off tests did not exit");
  }
  return child.status;
}

function main(): void {
  assertAcceptedDirectory();
  prepareSignoffDir();
  process.exit(runFrames());
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
