import { createServer as createHttpServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findCheckouts, findMainCheckout } from "../config/checkout.ts";
import { buildCtx } from "../cli/context.ts";
import { configStale, loadConfig } from "../config/load.ts";
import { runsDir, type Ctx } from "../dispatch/launch.ts";
import { resolveToken } from "../inbox/tokens.ts";
import { controllerCheckout } from "../inbox/controller.ts";
import type { CallerIdentityResolver } from "../lease/controller-owner.ts";
import { controllerSizeReader, productionLeaseDeps } from "../lease/controller-deps.ts";
import type { HostProbe } from "../routing/probe.ts";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createServer as createControllerServer, type ControllerLeaseDeps } from "./tools.ts";
import { createWorkerServer, DEFAULT_ASK_WAIT_MS, type WorkerLeaseDeps } from "./worker.ts";
import { hasDisplay, systemOpener } from "../serve/opener.ts";
import { handleHookRequest } from "./hook-routes.ts";

// These queue tools validate cwd against the run's frozen worktree allowlist and claimed entry.
const WORKER_QUEUE_CWD_TOOLS = new Set(["dispatch", "pr_watch", "pr_fetch", "pr_push", "worktree_status", "pr_merge"]);
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const SESSION_IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 512;
const UNAUTHENTICATED_HOOKS_DENIED = "unauthenticated hooks need a same-user peer check; launch the session with maestro start or set MAESTRO_MCP_CALLER";

function procAddressMatches(address: string, socketAddress: string): boolean {
  const normalized = socketAddress.toLowerCase();
  if (address === "0100007F" || address === "0000000000000000FFFF00000100007F") {
    return normalized === "127.0.0.1" || normalized === "::ffff:127.0.0.1";
  }
  return address === "00000000000000000000000001000000" && normalized === "::1";
}

/** The peer (client) side of a loopback TCP connection to the daemon: its owner's uid and its socket inode. */
export function parseProcNetTcpPeer(contents: string, remotePort: number, localPort: number,
  remoteAddress: string, localAddress: string): { uid: number; inode: string } | undefined {
  for (const line of contents.split("\n").slice(1)) {
    const columns = line.trim().split(/\s+/);
    const [address, port] = (columns[1] ?? "").split(":");
    const [destination, destinationPort] = (columns[2] ?? "").split(":");
    if (!procAddressMatches(address ?? "", remoteAddress) || !procAddressMatches(destination ?? "", localAddress)) continue;
    if (Number.parseInt(port ?? "", 16) !== remotePort || Number.parseInt(destinationPort ?? "", 16) !== localPort) continue;
    if (columns[3] !== "01") continue;
    const uid = Number(columns[7]);
    if (Number.isSafeInteger(uid) && uid >= 0) return { uid, inode: /^[1-9]\d*$/.test(columns[9] ?? "") ? columns[9]! : "" };
  }
  return undefined;
}

export function parseProcNetTcpUid(contents: string, remotePort: number, localPort: number,
  remoteAddress: string, localAddress: string): number | undefined {
  return parseProcNetTcpPeer(contents, remotePort, localPort, remoteAddress, localAddress)?.uid;
}

function procPeer(remotePort: number, localPort: number, remoteAddress: string, localAddress: string): { uid: number; inode: string } | undefined {
  for (const path of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      const peer = parseProcNetTcpPeer(readFileSync(path, "utf8"), remotePort, localPort, remoteAddress, localAddress);
      if (peer !== undefined) return peer;
    } catch { /* Missing or unreadable proc tables deny unauthenticated hooks. */ }
  }
  return undefined;
}

const MAX_HOLDER_FDS = 4096;

/** True when process `pid` has the socket with this inode open: it is the process that sent the request. */
export function processOwnsSocket(pid: number, inode: string): boolean {
  if (!inode || !Number.isInteger(pid) || pid <= 0) return false;
  const target = `socket:[${inode}]`;
  let fds: string[];
  try { fds = readdirSync(`/proc/${pid}/fd`); } catch { return false; }
  // Bounded: a Claude process has a few hundred descriptors; never stall the daemon's event loop on a huge table.
  if (fds.length > MAX_HOLDER_FDS) return false;
  for (const fd of fds) {
    try { if (readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return true; } catch { /* closed while scanning */ }
  }
  return false;
}

type PeerConnection = { remotePort: number; localPort: number; remoteAddress: string; localAddress: string };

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
  peerUid?: (remotePort: number, localPort: number, remoteAddress: string, localAddress: string) => number | undefined;
  ownUid?: number;
  /** Test seam for lease admission; production reads the real host load. */
  hostProbe?: HostProbe;
};
export type Daemon = {
  handle(req: Request, peer?: PeerConnection): Promise<Response>;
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
  // A worktree's own committed config.yml (and its prompt files) applies to calls from that
  // worktree, as loadConfig(cwd) does for the CLI (#378). Keyed by checkout; `base` is the project
  // ctx the store and other project-wide state come from.
  const checkoutCtxs = new Map<string, { base: Ctx; ctx: Ctx }>();
  const sessions = new Map<string, McpSession>();
  const inFlight = new Set<Promise<Response>>();
  let draining = false;
  let drainTimedOut = false;
  let drainPromise: Promise<void> | undefined;

  // Controllers own leases per call through resolveCaller, so no parentPid or sessionId is bound here (#307).
  // Workers resolve their owner per call from the run token and its latest attempt (#314).
  const projectLease = (ctx: Ctx): ControllerLeaseDeps & WorkerLeaseDeps => {
    const { dbPath, leaseDeps } = productionLeaseDeps(_o.env, ctx.now, _o.hostProbe);
    return { dbPath, leaseDeps, cap: ctx.cfg.leaseCapacity, maxWaitS: ctx.cfg.lease_max_wait_s,
      sizeReader: controllerSizeReader(dbPath, leaseDeps, () => ctx.store) };
  };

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

  /**
   * `base` (the main checkout's ctx) with the config `checkout` itself would load. Reloaded when any
   * file that config came from changes, role prompt files included (#387).
   */
  const checkoutCtx = (base: Ctx, checkout: string): Ctx => {
    const cached = checkoutCtxs.get(checkout);
    if (cached && cached.base === base && !configStale(cached.ctx.cfg)) return cached.ctx;
    if (!configStale(base.cfg) && (checkout === realpathSync(base.cfg.mainCheckout) || !existsSync(join(checkout, ".maestro", "config.yml")))) return base;
    const ctx: Ctx = { ...base, cfg: loadConfig(checkout, _o.env) };
    checkoutCtxs.set(checkout, { base, ctx });
    return ctx;
  };
  /** The checkout holding a call's `cwd`, resolved against the caller's checkout; the caller's if none. */
  const cwdCheckout = (checkout: string, cwd: string | undefined): string => {
    if (cwd === undefined) return checkout;
    try { return realpathSync(findCheckouts(resolve(checkout, cwd)).toplevel); }
    catch { return checkout; }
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
      let workerCtx: Ctx | undefined;
      if (auth.identity.kind === "worker") {
        try { workerCtx = checkoutCtx(ctx, auth.checkout); }
        catch (error) { return Response.json({ error: `config for ${auth.checkout}: ${error instanceof Error ? error.message : String(error)}` }, { status: 500 }); }
      }
      const mcpServer = auth.identity.kind === "worker"
        ? createWorkerServer({
          store: ctx.store, token: auth.token, now: ctx.now, runsDir: runsDir(ctx.cfg),
          askWaitMs: _o.askWaitMs ?? DEFAULT_ASK_WAIT_MS, cfg: workerCtx!.cfg, env: ctx.env, ctx: workerCtx!, resolveCaller, lease: projectLease(ctx),
        })
        : createControllerServer(cwd => checkoutCtx(ctx, cwdCheckout(auth.checkout, cwd)), auth.identity.checkout!, _o.env,
          { opener: systemOpener(_o.env, process.platform), hasDisplay: hasDisplay(_o.env, process.platform) },
          undefined, projectLease(ctx), resolveCaller);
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
  const handle = async (req: Request, peer?: PeerConnection): Promise<Response> => {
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
      // Claude loads the plugin in worker sessions too, but a worker's lease and inbox hooks are the
      // command hooks its adapter installs. Judged here, a worker without controller credentials would
      // be treated as a controller and denied the lease it holds (#351), so leave the decision to them.
      if ((req.headers.get("x-maestro-run-id")?.trim() ?? "") !== "") return new Response("", { status: 200 });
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
      // The client side of this connection: Claude sends HTTP hooks from its own process (#383).
      let peerSocket: { uid: number; inode: string } | undefined;
      if (process.platform === "linux" && peer && (!auth || url.pathname === "/hooks/lease")) {
        try { peerSocket = procPeer(peer.remotePort, peer.localPort, peer.remoteAddress, peer.localAddress); }
        catch { /* No peer socket: only the token's recorded holder can match a grant. */ }
      }
      if (!auth) {
        const ownUid = _o.ownUid ?? process.getuid?.();
        let uid: number | undefined;
        if (process.platform === "linux" && peer && ownUid !== undefined) {
          try { uid = _o.peerUid ? _o.peerUid(peer.remotePort, peer.localPort, peer.remoteAddress, peer.localAddress) : peerSocket?.uid; }
          catch { /* A failed peer lookup denies the hook. */ }
        }
        if (uid === undefined || uid !== ownUid) return new Response(UNAUTHENTICATED_HOOKS_DENIED, { status: 403 });
      }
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
        ...(auth?.identity.kind === "worker" ? { runId: auth.identity.runId } : {}),
        // The hook runs in the daemon, so its own ancestors are never the Claude process holding the
        // controller's lease (#307). A controller's grant covers the hook when its holder is the token's
        // recorded holder, or is the process that sent this request (#383): the hook token is the
        // launcher's env token, which the headers helper may never have refreshed, or there is none.
        ...(auth?.identity.kind !== "worker" ? {
          ancestors: auth?.identity.holder ? [{ pid: auth.identity.holder.pid, start: auth.identity.holder.start }] : [],
          ...(peerSocket?.inode ? { callerHolds: (pid: number) => processOwnsSocket(pid, peerSocket!.inode) } : {}),
        } : {}) });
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
        }), req.socket.remotePort !== undefined && req.socket.localPort !== undefined &&
          req.socket.remoteAddress !== undefined && req.socket.localAddress !== undefined
          ? { remotePort: req.socket.remotePort, localPort: req.socket.localPort,
            remoteAddress: req.socket.remoteAddress, localAddress: req.socket.localAddress } : undefined);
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
