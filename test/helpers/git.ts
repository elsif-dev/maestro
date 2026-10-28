import { execFileSync } from "node:child_process";

export function initRepo(root: string, opts?: { bare?: boolean }): void {
  execFileSync("git", ["init", "-q", ...(opts?.bare ? ["--bare"] : []), root]);
  // The detached auto-maintenance daemon outlives the command and races temp-dir cleanup (#75).
  execFileSync("git", ["-C", root, "config", "maintenance.auto", "false"]);
}
