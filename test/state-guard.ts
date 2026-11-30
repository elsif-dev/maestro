// Preloaded into every test process (`--import ./test/state-guard.ts` in package.json).
// The serve host and MCP daemon keep their live registry, lock and token under the user's
// ~/.local/state/maestro. A test whose ctx.env lacks XDG_STATE_HOME falls back there and can
// unregister a live worktree from the real serve host, or fail with EROFS in a read-only sandbox
// (#342, #373). Any sync or promise fs access under that directory throws and fails the test file.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const realStateDir = resolve(join(homedir(), ".local", "state", "maestro"));

export function isRealStatePath(path: unknown, base: string = realStateDir): boolean {
  let text: string;
  if (typeof path === "string") text = path;
  else if (path instanceof URL) { if (path.protocol !== "file:") return false; text = fileURLToPath(path); }
  else if (Buffer.isBuffer(path)) text = path.toString();
  else return false;
  const full = resolve(text);
  return full === base || full.startsWith(base + sep);
}

const guarded = ["existsSync", "statSync", "lstatSync", "readFileSync", "readdirSync", "openSync", "writeFileSync",
  "appendFileSync", "mkdirSync", "rmSync", "unlinkSync", "renameSync", "accessSync"] as const;
const guardedPromises = ["access", "stat", "lstat", "readFile", "readdir", "open", "writeFile", "appendFile",
  "mkdir", "rm", "unlink", "rename"] as const;

function hitOf(name: string, args: unknown[]): unknown {
  return isRealStatePath(args[0]) ? args[0] : /^rename/.test(name) && isRealStatePath(args[1]) ? args[1] : undefined;
}

function refuse(name: string, hit: unknown): Error {
  process.exitCode = 1;
  const error = new Error(`test touched the real Maestro state dir: fs.${name}(${String(hit)}). ` +
    "Pass the run's XDG_STATE_HOME (and MAESTRO_SERVE_HOST_PORT) in the test's env (#373).");
  process.stderr.write(`${error.stack}\n`);
  return error;
}

if (process.env.MAESTRO_TEST_STATE_GUARD !== "off") {
  const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of guarded) {
    const original = target[name]!;
    target[name] = function guardedFs(this: unknown, ...args: unknown[]) {
      const hit = hitOf(name, args);
      if (hit !== undefined) throw refuse(name, hit);
      return original.apply(this, args);
    };
  }
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of guardedPromises) {
    const original = promises[name]!;
    promises[name] = async function guardedFsPromise(this: unknown, ...args: unknown[]) {
      const hit = hitOf(name, args);
      if (hit !== undefined) throw refuse(`promises.${name}`, hit);
      return original.apply(this, args);
    };
  }
  syncBuiltinESMExports();
}
