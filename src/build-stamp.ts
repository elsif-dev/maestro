import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const STAMP_PATH = fileURLToPath(new URL("./build-stamp.json", import.meta.url));
export const STALE_MCP_MESSAGE = "Maestro was rebuilt since this MCP server started; reconnect the maestro MCP server (/mcp) to load the new build.";
export const STALE_WATCH_MESSAGE = "Maestro was rebuilt during this watch; run pr_watch again.";

export function readBuildStamp(read: (path: string) => string = (path) => readFileSync(path, "utf8"), path = STAMP_PATH): string | undefined {
  try {
    const value: unknown = JSON.parse(read(path));
    return value && typeof value === "object" && "id" in value && typeof value.id === "string" ? value.id : undefined;
  } catch { return undefined; }
}

export function staleBuildCheck(o: { read?: (path: string) => string; path?: string; message?: string }): () => string | undefined {
  const read = o.read ?? ((path: string) => readFileSync(path, "utf8"));
  const path = o.path ?? STAMP_PATH;
  const message = o.message ?? STALE_MCP_MESSAGE;
  const initial = readBuildStamp(read, path);
  return () => {
    if (initial === undefined) return undefined;
    return readBuildStamp(read, path) === initial ? undefined : message;
  };
}
