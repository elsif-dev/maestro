import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../dispatch/launch.ts";
import { ENV_FILE } from "../ports/envfile.ts";

export function expandEnvFile(template: string, root: string): string {
  let content = "";
  try { content = readFileSync(join(root, ENV_FILE), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const vars = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) vars.set(match[1]!, match[2]!);
  }
  return template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_full, name: string) => {
    const value = vars.get(name);
    if (value === undefined) throw new UsageError(`signoff_url names \${${name}}, which .env.worktree does not set`);
    return value;
  });
}
