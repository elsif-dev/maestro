import { createServer as createHttpServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findMainCheckout } from "../config/checkout.ts";
import { buildCtx } from "../cli/context.ts";
import { runsDir, type Ctx } from "../dispatch/launch.ts";
import { resolveToken } from "../inbox/tokens.ts";
import { controllerCheckout } from "../inbox/controller.ts";
import type { CallerIdentityResolver } from "../lease/controller-owner.ts";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createServer as createControllerServer } from "./tools.ts";
import { createWorkerServer, DEFAULT_ASK_WAIT_MS } from "./worker.ts";
import { hasDisplay, systemOpener } from "../serve/opener.ts";
import { handleHookRequest } from "./hook-routes.ts";

// These queue tools validate cwd against the run's frozen worktree allowlist and claimed entry.
const WORKER_QUEUE_CWD_TOOLS = new Set(["dispatch", "pr_watch", "pr_fetch", "pr_push", "worktree_status", "pr_merge"]);
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const SESSION_IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 512;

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
  type McpSession = { transport: WebStandardStreamableHTTPServerTransport; server: { close(): Promise<void> };
    token: string; checkout: string; ctx: Ctx; lastUsed: number };
  const projects = new Map<string, ProjectCtx>();
  // These path caches deliberately bound stale checkout data to 10 seconds.
  const checkoutMains = new Map<string, { main: string; expires: number }>();
  const hookPaths = new Map<string, { main: string; toplevel: string; expires: number }>();
  const sessions = new Map<string, McpSession>();
  const inFlight = new Set<Promise<Response>>();
  let draining = false;
  let drainTimedOut = false;
  let drainPromise: Promise<void> | undefined;

  const oversized = async (req: Request): Promise<boolean> => {
    if (Number(req.headers.get("content-length")) > MAX_REQUEST_BODY_BYTES) return true;
    const reader = req.clone().body?.getReader();
    if (!reader) return false;
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      size += value.byteLength;
      if (size > MAX_REQUEST_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return true;
      }
    }
  };

  const inside = (path: string, root: string): boolean => {
    const rel = relative(root, path);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  const existingPath = (path: string): string => {
    try { return realpathSync(path); }
    catch {
      const parent = dirname(path);
      if (parent === path) throw new Error(`scope violation: ${path} cannot be resolved`);
      return existingPath(parent);
    }
  };
  const validatePath = (path: string, checkout: string, scope: string, key: string): void => {
    const candidate = resolve(checkout, path);
    const base = realpathSync(checkout);
    const existing = existingPath(candidate);
    let allowed = false;
    try {
      allowed = scope === "project"
        ? realpathSync(findMainCheckout(statSync(existing).isDirectory() ? existing : dirname(existing))) === realpathSync(findMainCheckout(base))
        : (key === "cwd" || key === "controllerCwd" || key === "worktree")
          ? candidate === base && existing === base
          : inside(candidate, base) && inside(existing, base);
    } catch { /* An outside path may have no git checkout at all. */ }
    if (!allowed) throw new Error(`scope violation: ${path} is outside the caller's checkout`);
  };

  const closeSession = async (id: string, session: McpSession): Promise<void> => {
    sessions.delete(id);
    try { await session.transport.close(); }
    finally { await session.server.close(); }
  };
  const reapIdleSessions = async (): Promise<void> => {
    const now = (_o.clock?.now ?? Date.now)();
    for (const [id, session] of sessions) {
      if (now - session.lastUsed >= SESSION_IDLE_MS) await closeSession(id, session);
    }
  };

  const closeCtxSessions = async (ctx: Ctx): Promise<void> => {
    const stale = [...sessions.entries()].filter(([, session]) => session.ctx === ctx);
    await Promise.all(stale.map(([id, session]) => closeSession(id, session)));
  };

  const getProject = async (checkout: string): Promise<ProjectCtx> => {
    const realCheckout = realpathSync(checkout);
    let cached = checkoutMains.get(realCheckout);
    if (!cached || cached.expires <= Date.now()) {
      const main = realpathSync(findMainCheckout(realCheckout));
      cached = { main, expires: Date.now() + 10_000 };
      checkoutMains.set(realCheckout, cached);
    }
    const main = cached.main;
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
      if (!identity.checkout || !identity.kind ||
        (identity.checkout !== checkout && !(identity.kind === "controller" && identity.scope === "project" &&
          realpathSync(findMainCheckout(identity.checkout)) === realpathSync(findMainCheckout(checkout))))) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      return { token: match[1]!, checkout, project, identity };
    } catch {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
  };

  const mcp = async (req: Request): Promise<Response> => {
    if (!["POST", "GET", "DELETE"].includes(req.method)) return new Response("Method not allowed", { status: 405 });
    const auth = await authenticate(req);
    if (auth instanceof Response) return auth;
    await reapIdleSessions();
    let message: { id?: string | number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } } | undefined;
    if (req.method === "POST") {
      let body: unknown;
      try { body = await req.clone().json(); }
      catch { return Response.json({ error: "invalid JSON request" }, { status: 400 }); }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return Response.json({ error: "JSON-RPC request must be an object; batches are unsupported" }, { status: 400 });
      }
      message = body as typeof message;
    }
    const sessionId = req.headers.get("mcp-session-id");
    const evictions: Promise<void>[] = [];
    let session = sessionId ? sessions.get(sessionId) : undefined;
    if (sessionId && (!session || session.token !== auth.token || session.checkout !== auth.checkout)) {
      return Response.json({ error: "invalid session" }, { status: 404 });
    }
    if (sessionId && session) {
      session.lastUsed = (_o.clock?.now ?? Date.now)();
      sessions.delete(sessionId);
      sessions.set(sessionId, session);
    }
    if (!session) {
      if (req.method !== "POST") return Response.json({ error: "session required" }, { status: 400 });
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.entries().next().value;
        if (oldest) await closeSession(oldest[0], oldest[1]);
      }
      const ctx = auth.project.ctx;
      const resolveCaller: CallerIdentityResolver = () => {
        const identity = resolveToken(ctx.store, auth.token);
        if (!identity.checkout || identity.kind !== auth.identity.kind) throw new Error("caller identity is unavailable");
        const run = identity.kind === "worker" ? ctx.store.getRun(identity.runId) : undefined;
        if (identity.kind === "worker" && (!run || run.checkout !== identity.checkout)) throw new Error("worker scope violation: run checkout changed");
        return { cwd: run?.cwd ?? identity.checkout, checkout: identity.checkout,
          ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
          ...(identity.holder ? { holder: identity.holder } : {}) };
      };
      const mcpServer = auth.identity.kind === "worker"
        ? createWorkerServer({
          store: ctx.store, token: auth.token, now: ctx.now, runsDir: runsDir(ctx.cfg),
          askWaitMs: _o.askWaitMs ?? DEFAULT_ASK_WAIT_MS, cfg: ctx.cfg, env: ctx.env, ctx, resolveCaller,
        })
        : createControllerServer(() => ctx, auth.identity.checkout!, _o.env,
          { opener: systemOpener(_o.env, process.platform), hasDisplay: hasDisplay(_o.env, process.platform) },
          undefined, undefined, resolveCaller);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true, keepAliveMs: 0,
        onsessioninitialized: id => {
          // Admission can overlap; enforce the cap when each ID is registered too.
          if (sessions.size >= MAX_SESSIONS) {
            const oldest = sessions.entries().next().value;
            if (oldest) evictions.push(closeSession(oldest[0], oldest[1]));
          }
          sessions.set(id, { transport, server: mcpServer, token: auth.token, checkout: auth.checkout,
            ctx, lastUsed: (_o.clock?.now ?? Date.now)() });
        },
        onsessionclosed: id => { sessions.delete(id); },
      });
      await mcpServer.connect(transport);
      session = { transport, server: mcpServer, token: auth.token, checkout: auth.checkout, ctx,
        lastUsed: (_o.clock?.now ?? Date.now)() };
    }
    if (message?.method === "tools/call") {
      try {
        const identity = resolveToken(session.ctx.store, session.token);
        if (!identity.checkout || !identity.kind) throw new Error("caller identity is unavailable");
        const run = identity.kind === "worker" ? session.ctx.store.getRun(identity.runId) : undefined;
        if (identity.kind === "worker" && (!run || run.checkout !== identity.checkout)) throw new Error("worker scope violation: run checkout changed");
        const args = message.params?.arguments ?? {};
        const scope = identity.kind === "worker"
          ? WORKER_QUEUE_CWD_TOOLS.has(message.params?.name ?? "") ? "project" : "worktree"
          : identity.scope ?? "worktree";
        for (const key of ["cwd", "controllerCwd", "path", "worktree"]) {
          const value = args[key];
          if (typeof value === "string") validatePath(value, identity.kind === "worker" ? run!.checkout : identity.checkout, scope, key);
        }
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 403 });
      }
    }
    if (_o.runMutation && message?.method === "tools/call") {
      const result = await _o.runMutation(message.params?.name ?? "", message.params?.arguments ?? {}, session.ctx);
      return Response.json({ jsonrpc: "2.0", id: message.id ?? null, result });
    }
    const response = await session.transport.handleRequest(req);
    await Promise.all(evictions);
    return response;
  };
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/__maestro") {
      return Response.json({ pid: process.pid, kind: "maestro-mcp-daemon", build: _o.build });
    }
    if (url.pathname === "/mcp") {
      if (req.method === "POST" && await oversized(req)) return new Response("Request body too large", { status: 413 });
      if (draining) return Response.json({ error: "daemon is draining" }, { status: 503, headers: { "retry-after": "1" } });
      const request = mcp(req);
      inFlight.add(request);
      try { return await request; }
      finally { inFlight.delete(request); }
    }
    if (url.pathname === "/hooks/lease" || url.pathname === "/hooks/inbox-pending") {
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
      if (await oversized(req)) return new Response("Request body too large", { status: 413 });
      if (draining) return Response.json({ error: "daemon is draining" }, { status: 503 });
      const authorization = (req.headers.get("authorization") ?? "").trim();
      const hasCredentials = (authorization !== "" && !/^Bearer$/i.test(authorization)) ||
        (req.headers.get("x-maestro-checkout")?.trim() ?? "") !== "";
      const auth = hasCredentials ? await authenticate(req) : undefined;
      if (auth instanceof Response) return auth;
      if (url.pathname === "/hooks/inbox-pending" &&
        !["PostToolUse", "UserPromptSubmit"].includes(url.searchParams.get("event") ?? "")) {
        return Response.json({ error: "invalid hook event" }, { status: 400 });
      }
      let payload: unknown;
      try { payload = await req.json(); }
      catch { return Response.json({ error: "invalid JSON request" }, { status: 400 }); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
        typeof (payload as Record<string, unknown>).cwd !== "string" ||
        !isAbsolute((payload as { cwd: string }).cwd)) {
        return Response.json({ error: "hook cwd must be an absolute path" }, { status: 400 });
      }
      let cwd: string;
      try { cwd = realpathSync((payload as { cwd: string }).cwd); }
      catch { return Response.json({ error: "hook cwd does not exist" }, { status: 400 }); }
      let project: ProjectCtx;
      try {
        project = auth?.project ?? await getProject(cwd);
        if (auth) {
          const scope = auth.identity.kind === "worker" ? "worktree" : auth.identity.scope ?? "worktree";
          validatePath(cwd, auth.identity.checkout!, scope, "cwd");
        }
      } catch {
        return Response.json({ error: "hook cwd is outside caller scope" }, { status: 403 });
      }
      const env = { ..._o.env, MAESTRO_RUN_ID: auth?.identity.kind === "worker" ? auth.identity.runId : "", MAESTRO_RUN_TOKEN: "" };
      let paths = hookPaths.get(cwd);
      if (!paths || paths.expires <= Date.now()) {
        paths = { main: dirname(project.ctx.cfg.dir), toplevel: controllerCheckout(cwd), expires: Date.now() + 10_000 };
        hookPaths.set(cwd, paths);
      }
      return handleHookRequest(req, { payload: payload as Record<string, unknown>, cwd,
        ctx: project.ctx, env, now: _o.clock?.now ?? Date.now, paths,
        ...(auth?.identity.kind === "worker" ? { runId: auth.identity.runId } : {}) });
    }
    return new Response("Not found", { status: 404 });
  };
  return {
    handle,
    listen(port, host = "127.0.0.1") {
      server = createHttpServer(async (req, res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_REQUEST_BODY_BYTES && (req.url?.startsWith("/mcp") || req.url?.startsWith("/hooks/"))) {
            res.writeHead(413);
            res.end("Request body too large");
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        const headers = new Headers();
        for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
        const response = await handle(new Request(`http://${host}:${port}${req.url ?? "/"}`, {
          method: req.method,
          headers,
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
    drain: () => {
      if (drainPromise) return drainPromise;
      draining = true;
      drainPromise = (async () => {
        const pending = Promise.allSettled([...inFlight]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([pending, new Promise<void>(resolve => {
            timer = setTimeout(() => { drainTimedOut = true; resolve(); }, _o.drainMs ?? 5_000);
          })]);
        } finally { if (timer) clearTimeout(timer); }
      })();
      return drainPromise;
    },
    close: async () => {
      if (drainTimedOut) server?.closeAllConnections();
      await Promise.all([...sessions.entries()].map(([id, session]) => closeSession(id, session)));
      sessions.clear();
      for (const store of new Set([...projects.values()].map(project => project.ctx.store))) store.close();
      projects.clear();
      checkoutMains.clear();
      hookPaths.clear();
      if (!server?.listening) return;
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    },
  };
}
