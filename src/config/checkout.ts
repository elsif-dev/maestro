import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { ConfigError } from "./schema.ts";

/** The main checkout's root, even when `cwd` is inside a linked worktree. */
export function findMainCheckout(cwd: string): string {
  let common: string;
  try {
    common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new ConfigError([`${cwd}: not inside a git checkout`]);
  }
  return dirname(common);
}
