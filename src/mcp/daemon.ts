import { createServer as createHttpServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { findMainCheckout } from "../config/checkout.ts";
import { buildCtx } from "../cli/context.ts";
import { runsDir, type Ctx } from "../dispatch/launch.ts";
import { resolveToken } from "../inbox/tokens.ts";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createServer as createControllerServer } from "./tools.ts";
import { createWorkerServer, DEFAULT_ASK_WAIT_MS } from "./worker.ts";

export type DaemonOptions = {
  env: Record<string, string>;
  stateDir: string;
  build: string;
  clock?: { now(): number; sleep(ms: number): Promise<void> };
  loadCtx?: (mainCheckout: string) => Ctx;
  drainMs?: number;
  runMutation?: (name: string, args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>;
  /** Test seam for worker ask timeout; production uses DEFAULT_ASK_WAIT_MS. */
  askWaitMs?: number;
};
export type Daemon = {
  handle(req: Request): Promise<Response>;
  listen(port: number, host?: string): Promise<{ port: number }>;
  drain(): Promise<void>;
  close(): Promise<void>;
};

export function createDaemon(_o: DaemonOptions): Daemon {
  let server: Server | undefined;
  type ProjectCtx = { ctx: Ctx; mtime: number };
  type McpSession = { transport: WebStandardStreamableHTTPServerTransport; token: string; checkout: string; ctx: Ctx };
  const projects = new Map<string, ProjectCtx>();
  const sessions = new Map<string, McpSession>();

  const closeCtxSessions = async (ctx: Ctx): Promise<void> => {
    const stale = [...sessions.entries()].filter(([, session]) => session.ctx === ctx);
    for (const [id] of stale) sessions.delete(id);
    await Promise.all(stale.map(([, session]) => session.transport.close()));
  };

  const getProject = async (checkout: string): Promise<ProjectCtx> => {
    const realCheckout = realpathSync(checkout);
    const main = realpathSync(findMainCheckout(realCheckout));
    const config = join(main, ".maestro", "config.yml");
    const mtime = statSync(config).mtimeMs;
    let project = projects.get(main);
    if (project && project.mtime !== mtime) {
      await closeCtxSessions(project.ctx);
      project.ctx.store.close();
      projects.delete(main);
      project = undefined;
    }
    if (!project) {
      const ctx = _o.loadCtx?.(main) ?? buildCtx(main, _o.env);
      project = { ctx, mtime };
      projects.set(main, project);
    }
    return project;
  };

  const authenticate = async (req: Request): Promise<{ token: string; checkout: string; project: ProjectCtx; identity: ReturnType<typeof resolveToken> } | Response> => {
    const checkoutHeader = req.headers.get("x-maestro-checkout");
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
    if (!checkoutHeader || !match) return Response.json({ error: "unauthorized" }, { status: 401 });
    try {
      const checkout = realpathSync(checkoutHeader);
      const project = await getProject(checkout);
      const identity = resolveToken(project.ctx.store, match[1]);
      if (identity.checkout !== checkout) return Response.json({ error: "unauthorized" }, { status: 401 });
      return { token: match[1]!, checkout, project, identity };
    } catch {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
  };

  const mcp = async (req: Request): Promise<Response> => {
    if (!["POST", "GET", "DELETE"].includes(req.method)) return new Response("Method not allowed", { status: 405 });
    const auth = await authenticate(req);
    if (auth instanceof Response) return auth;
    const sessionId = req.headers.get("mcp-session-id");
    let session = sessionId ? sessions.get(sessionId) : undefined;
    if (sessionId && (!session || session.token !== auth.token || session.checkout !== auth.checkout)) {
      return Response.json({ error: "invalid session" }, { status: 404 });
    }
    if (!session) {
      if (req.method !== "POST") return Response.json({ error: "session required" }, { status: 400 });
      const ctx = auth.project.ctx;
      const mcpServer = auth.identity.kind === "worker"
        ? createWorkerServer({
          store: ctx.store, token: auth.token, now: ctx.now, runsDir: runsDir(ctx.cfg),
          askWaitMs: _o.askWaitMs ?? DEFAULT_ASK_WAIT_MS, cfg: ctx.cfg, env: ctx.env, ctx,
        })
        : createControllerServer(() => ctx, auth.checkout, _o.env);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true, keepAliveMs: 0,
        onsessioninitialized: id => { sessions.set(id, { transport, token: auth.token, checkout: auth.checkout, ctx }); },
        onsessionclosed: id => { sessions.delete(id); },
      });
      await mcpServer.connect(transport);
      session = { transport, token: auth.token, checkout: auth.checkout, ctx };
    }
    return session.transport.handleRequest(req);
  };
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/__maestro") {
      return Response.json({ pid: process.pid, kind: "maestro-mcp-daemon", build: _o.build });
    }
    if (url.pathname === "/mcp") return mcp(req);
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
      await Promise.all([...new Set([...sessions.values()].map(session => session.transport))].map(transport => transport.close()));
      sessions.clear();
      for (const store of new Set([...projects.values()].map(project => project.ctx.store))) store.close();
      projects.clear();
      if (!server?.listening) return;
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    },
  };
}
