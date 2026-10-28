import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { ConfigError } from "./schema.ts";

/** The main checkout's root, even when `cwd` is inside a linked worktree. */
export function findMainCheckout(cwd: string): string {
  return findCheckouts(cwd).main;
}

/** The main checkout's root and the root of the checkout (main or linked worktree) holding `cwd`. */
export function findCheckouts(cwd: string): { main: string; toplevel: string } {
  let out: string[];
  try {
    out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim().split("\n");
  } catch {
    throw new ConfigError([`${cwd}: not inside a git checkout`]);
  }
  return { main: dirname(out[0]!), toplevel: out[1] ?? dirname(out[0]!) };
}
