import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type ClaudeSession = {
  pid?: number;
  sessionId?: string;
  cwd?: string;
  procStart?: string;
  kind?: string;
  status?: string;
};

/** Read the session record belonging to a specific Claude process. */
export async function readClaudeSession(configDir: string, pid: number): Promise<ClaudeSession | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(join(configDir, "sessions", `${pid}.json`), "utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return value as ClaudeSession;
  } catch {
    return undefined;
  }
}
