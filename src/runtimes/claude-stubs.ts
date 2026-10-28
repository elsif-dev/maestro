import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Mirrors Claude's sandbox mountpoints, verified on 2.1.310. */
export const CLAUDE_STUB_PATHS = [
  ".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile",
  ".gitconfig", ".gitmodules", ".ripgreprc", ".mcp.json",
  ".idea", ".vscode",
  ".claude/agents", ".claude/commands", ".claude/hooks", ".claude/launch.json",
  ".claude/loop.md", ".claude/output-styles", ".claude/routines", ".claude/scheduled_tasks.json",
  ".claude/settings.json", ".claude/settings.local.json", ".claude/skills", ".claude/workflows",
];

/** Where the runner records, per queue worktree, the stub paths absent before a Claude attempt spawned. */
export function queueStubsPath(logPath: string): string {
  return logPath.replace(/\.jsonl$/, "") + ".queue-stubs.json";
}

/** Reject paths that would traverse a symlink or non-directory before reaching the final component. */
function hasRealParents(cwd: string, rel: string, allowMissing: boolean): boolean {
  const parents = rel.split("/").slice(0, -1);
  let current = cwd;
  for (const parent of parents) {
    current = join(current, parent);
    try { if (!lstatSync(current).isDirectory()) return false; }
    catch (error) { return allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT"; }
  }
  return true;
}

/** True when `rel` under `root` holds only an empty file or an empty directory, reached without a symlink. */
export function isEmptyStub(root: string, rel: string): boolean {
  if (!hasRealParents(root, rel, false)) return false;
  const p = join(root, rel);
  try {
    const st = lstatSync(p);
    return (st.isFile() && st.size === 0) || (st.isDirectory() && readdirSync(p).length === 0);
  } catch { return false; }
}

/** Stub paths absent before spawn, plus empty mountpoints from another active Claude attempt. */
export function missingClaudeStubs(cwd: string, includeEmpty: boolean): string[] {
  return CLAUDE_STUB_PATHS.filter((rel) => {
    if (!hasRealParents(cwd, rel, true)) return false;
    try { lstatSync(join(cwd, rel)); } catch { return true; }
    return includeEmpty && isEmptyStub(cwd, rel);
  });
}

/** Removes any of `missing` that now exist as an empty file or an empty directory; never anything with content. */
export function removeEmptyClaudeStubs(cwd: string, missing: string[]): void {
  for (const rel of missing) {
    if (!isEmptyStub(cwd, rel)) continue;
    try { rmSync(join(cwd, rel), { recursive: true }); }
    catch { /* best-effort cleanup */ }
  }
}
