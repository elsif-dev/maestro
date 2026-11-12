import { readFileSync } from "node:fs";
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

/**
 * The Claude session id of the Claude process `pid`, from its session record, else from `CLAUDE_CODE_SESSION_ID`.
 * `claude --resume` keeps the id, so it identifies a controller across MCP reconnects and `session restart`.
 */
export function claudeSessionIdFor(configDir: string | undefined, pid: number, env: Record<string, string | undefined>): string | undefined {
  if (configDir) {
    try {
      const value: unknown = JSON.parse(readFileSync(join(configDir, "sessions", `${pid}.json`), "utf8"));
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const record = value as ClaudeSession;
        if (record.pid === pid && typeof record.sessionId === "string" && record.sessionId) return record.sessionId;
      }
    } catch { /* fall back to the environment */ }
  }
  return env.CLAUDE_CODE_SESSION_ID || undefined;
}
