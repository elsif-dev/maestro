import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Ctx } from "../dispatch/launch.ts";
import { createServer, type ControllerLeaseDeps } from "./tools.ts";
import type { Opener } from "../serve/opener.ts";

export { createServer };

/** Serves the Maestro tools over stdio until the client closes the connection. */
export async function runStdio(getCtx: () => Ctx, cwd?: string, env?: Record<string, string>, openDeps?: { opener: Opener; hasDisplay: boolean }, stale?: () => string | undefined, lease?: ControllerLeaseDeps): Promise<void> {
  const server = createServer(getCtx, cwd, env, openDeps, stale, lease);
  const closed = new Promise<void>((resolve) => {
    const onclose = server.server.onclose;
    server.server.onclose = () => { try { onclose?.(); } finally { resolve(); } };
    process.stdin.once("end", () => resolve());
  });
  await server.connect(new StdioServerTransport());
  await closed;
}
