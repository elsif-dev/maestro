import { createServer as createHttpServer, type Server } from "node:http";
import type { Ctx } from "../dispatch/launch.ts";

export type DaemonOptions = {
  env: Record<string, string>;
  stateDir: string;
  build: string;
  clock?: { now(): number; sleep(ms: number): Promise<void> };
  loadCtx?: (mainCheckout: string) => Ctx;
  drainMs?: number;
  runMutation?: (name: string, args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>;
};
export type Daemon = {
  handle(req: Request): Promise<Response>;
  listen(port: number, host?: string): Promise<{ port: number }>;
  drain(): Promise<void>;
  close(): Promise<void>;
};

export function createDaemon(_o: DaemonOptions): Daemon {
  let server: Server | undefined;
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/__maestro") {
      return Response.json({ pid: process.pid, kind: "maestro-mcp-daemon", build: _o.build });
    }
    return new Response("Not found", { status: 404 });
  };
  return {
    handle,
    listen(port, host = "127.0.0.1") {
      server = createHttpServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const response = await handle(new Request(`http://${host}:${port}${req.url ?? "/"}`, {
          method: req.method,
          headers: Object.fromEntries(Object.entries(req.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, Array.isArray(value) ? value.join(", ") : value]])),
          ...(chunks.length && req.method !== "GET" && req.method !== "HEAD" ? { body: Buffer.concat(chunks) } : {}),
        }));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      });
      return new Promise((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(port, host, () => {
          const address = server!.address();
          if (!address || typeof address === "string") return reject(new Error("expected TCP listener"));
          resolve({ port: address.port });
        });
      });
    },
    drain: async () => {},
    close: async () => {
      if (!server?.listening) return;
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    },
  };
}
