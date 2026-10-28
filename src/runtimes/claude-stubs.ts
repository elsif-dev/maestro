import { lstatSync, readdirSync } from "node:fs";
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

/** True when `rel` under `root` is a Claude stub path holding only an empty mountpoint: an empty file or an empty directory. */
export function isEmptyClaudeStub(root: string, rel: string): boolean {
  const path = rel.replace(/\/$/, "");
  if (!CLAUDE_STUB_PATHS.includes(path)) return false;
  const p = join(root, path);
  try {
    const st = lstatSync(p);
    return (st.isFile() && st.size === 0) || (st.isDirectory() && readdirSync(p).length === 0);
  } catch { return false; }
}
