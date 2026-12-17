import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** True for a repository .git directory or a worktree .git file. */
export function isValidGitMarker(gitPath: string): boolean {
  if (!existsSync(gitPath)) return false;
  const stat = statSync(gitPath);
  if (stat.isDirectory()) {
    return existsSync(join(gitPath, "HEAD")) && existsSync(join(gitPath, "objects")) && existsSync(join(gitPath, "refs"));
  }
  if (stat.isFile()) return readFileSync(gitPath, "utf8").trimStart().startsWith("gitdir:");
  return false;
}
