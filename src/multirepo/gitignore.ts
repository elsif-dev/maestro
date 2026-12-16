import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Appends `line` to `<repoRoot>/.gitignore` iff no existing line, trimmed, equals it exactly. */
export function ensureGitignored(repoRoot: string, line: string): { added: boolean } {
  const path = join(repoRoot, ".gitignore");
  const content = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = content.split("\n").map((l) => l.trim());
  if (lines.includes(line.trim())) return { added: false };
  const prefix = content.length > 0 && !content.endsWith("\n") ? `${content}\n` : content;
  writeFileSync(path, `${prefix}${line}\n`);
  return { added: true };
}
