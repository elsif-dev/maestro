import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";

/** Resolve the checkout that owns a controller, even when cwd is a linked worktree. */
export function controllerCheckout(cwd: string): string {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return realpathSync(top || cwd);
  } catch {
    try { return realpathSync(cwd); } catch { return cwd; }
  }
}
