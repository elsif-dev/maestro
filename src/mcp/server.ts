import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Ctx } from "../dispatch/launch.ts";
import { createServer } from "./tools.ts";
import type { Opener } from "../serve/opener.ts";

export { createServer };

/** Serves the Maestro tools over stdio until the client closes the connection. */
export async function runStdio(getCtx: () => Ctx, cwd?: string, env?: Record<string, string>, openDeps?: { opener: Opener; hasDisplay: boolean }, stale?: () => string | undefined): Promise<void> {
  const server = createServer(getCtx, cwd, env, openDeps, stale);
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
    process.stdin.once("end", () => resolve());
  });
  await server.connect(new StdioServerTransport());
  await closed;
}
