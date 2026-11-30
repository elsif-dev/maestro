export type ServeHostClock = { now(): number; sleep(ms: number): Promise<void> };

export type ServeHostRegistration = {
  root: string;
  main: string;
  branch: string;
  docsPort: number;
  proxy?: { proxyPort: number; target: string; slug: string };
};

export type ServeHostOptions = {
  stateDir: string;
  port?: number;
  build?: string;
  env?: Record<string, string>;
  proxyTimeouts?: { connectTimeoutMs?: number; headersTimeoutMs?: number; bodyTimeoutMs?: number };
  clock: ServeHostClock;
  readRegistry?: () => Promise<unknown>;
  openProjectStore?: (main: string) => Promise<unknown>;
  closeProjectStore?: (main: string, store: unknown) => Promise<void>;
};

export type ServeHost = {
  register(registration: ServeHostRegistration): Promise<{ url: string; port: number; pid: number; started: boolean; target?: string }>;
  unregister(root: string): Promise<{ stopped: boolean; proxyStopped: boolean }>;
  registrations(): Promise<ServeHostRegistration[]>;
  control(request: Request): Promise<Response>;
  close(): Promise<void>;
};

/** Optional in-process client for callers and tests using the shared host. */
export type ServeHostClient = Pick<ServeHost, 'register' | 'unregister' | 'registrations'>;
export type ServeHostContext = { serveHost?: ServeHostClient };

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { loadConfig } from '../config/load.ts';
import { openStore } from '../store/sqlite.ts';
import type { Store } from '../store/store.ts';
import { validSlug } from '../ux/paths.ts';
import { createDocsServer } from './server.ts';
import { createProxyServer } from './proxy.ts';
import { createLocalHandler } from './proxy-routes.ts';

type Active = { value: ServeHostRegistration; docs: Server; proxy?: Server; local?: ReturnType<typeof createLocalHandler> };
const registryFile = 'serve-host-registry.json';
const validPort = (port: unknown) => Number.isInteger(port) && Number(port) > 0 && Number(port) < 65536;
// Every socket a host listener accepts, including ones upgraded away from HTTP, which
// closeAllConnections does not reach. close() destroys them so it can never wait on a client (#362).
const sockets = new WeakMap<Server, Set<Socket>>();
const listen = (server: Server, port: number) => new Promise<void>((ok, fail) => {
  if (!sockets.has(server)) {
    const open = new Set<Socket>();
    sockets.set(server, open);
    server.on('connection', (socket: Socket) => { open.add(socket); socket.once('close', () => open.delete(socket)); });
  }
  server.once('error', fail);
  server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(); });
});
const close = (server: Server) => new Promise<void>((ok) => {
  if (!server.listening) { ok(); return; }
  server.close(() => ok());
  server.closeAllConnections();
  for (const socket of sockets.get(server) ?? []) socket.destroy();
});

export function readServeHostRegistry(stateDir: string): ServeHostRegistration[] {
  const path = join(stateDir, registryFile);
  if (!existsSync(path)) return [];
  let data: unknown;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('invalid serve host registry JSON'); }
  if (!data || typeof data !== 'object' || !('version' in data) || !('registrations' in data) || !Array.isArray(data.registrations))
    throw new Error('invalid serve host registry');
  if (!Number.isInteger(data.version) || Number(data.version) < 0) throw new Error('invalid serve host registry version');
  if (Number(data.version) > 1) throw new Error('incompatible newer serve host registry version');
  if (Number(data.version) < 1) throw new Error('unsupported older serve host registry version');
  return data.registrations as ServeHostRegistration[];
}

export async function createServeHost(options: ServeHostOptions): Promise<ServeHost> {
  const stateDir = resolve(options.stateDir), port = options.port ?? 47991;
  mkdirSync(stateDir, { recursive: true });
  const tokenPath = join(stateDir, 'serve-host.token');
  if (!existsSync(tokenPath)) writeFileSync(tokenPath, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  const token = readFileSync(tokenPath, 'utf8').trim();
  const entries = new Map<string, Active>(), errors = new Map<string, string>();
  const failed = new Map<string, unknown>();
  const stores = new Map<string, { store: unknown; refs: number }>();
  let pending: Promise<unknown> = Promise.resolve();
  let ready = false;
  const ordered = <T>(fn: () => Promise<T>) => {
    const result = pending.then(fn); pending = result.catch(() => undefined); return result;
  };
  const persist = () => {
    const path = join(stateDir, registryFile), temp = path + '.' + randomBytes(6).toString('hex') + '.tmp';
    writeFileSync(temp, JSON.stringify({ version: 1, registrations: [...entries.values()].map((e) => e.value).concat([...failed.values()] as ServeHostRegistration[]) }));
    renameSync(temp, path);
  };
  const releaseStore = async (main: string) => {
    const entry = stores.get(main);
    if (!entry || --entry.refs > 0) return;
    stores.delete(main);
    if (options.closeProjectStore) await options.closeProjectStore(main, entry.store);
    else (entry.store as Store).close();
  };
  const stop = async (entry: Active) => {
    entry.local?.close();
    if (entry.proxy) await close(entry.proxy);
    await close(entry.docs);
    if (entry.value.proxy) await releaseStore(entry.value.main);
  };
  const check = (value: ServeHostRegistration) => {
    if (!value || typeof value.root !== 'string' || typeof value.main !== 'string' ||
      typeof value.branch !== 'string' || !(value.docsPort === 0 || validPort(value.docsPort))) throw new Error('invalid registration');
    if (realpathSync(value.root) !== value.root || realpathSync(value.main) !== value.main) throw new Error('noncanonical registration path');
    if (value.proxy) {
      if (!validPort(value.proxy.proxyPort) || typeof value.proxy.target !== 'string' || typeof value.proxy.slug !== 'string') throw new Error('invalid proxy');
      const target = new URL(value.proxy.target);
      if (target.protocol !== 'http:' || target.username || target.password) throw new Error('invalid proxy target');
      validSlug(value.proxy.slug);
    }
    const ports = [value.docsPort, value.proxy?.proxyPort].filter((n): n is number => n !== undefined && n !== 0);
    if (new Set(ports).size !== ports.length || ports.includes(port)) throw new Error('port conflict');
    for (const [root, entry] of entries) if (root !== value.root &&
      (ports.includes(entry.value.docsPort) || entry.value.proxy && ports.includes(entry.value.proxy.proxyPort))) throw new Error('port conflict');
  };
  const bind = async (value: ServeHostRegistration): Promise<Active> => {
    let paths: string[] | undefined;
    let configError: Error | undefined;
    try { paths = loadConfig(value.root, options.env ?? {}).docs_paths; }
    catch (error) {
      // Plain roots used by control-only registrations have no project config.
      if (existsSync(join(value.root, '.maestro', 'config.yml')) || existsSync(join(value.main, '.maestro', 'config.yml')))
        configError = error instanceof Error ? error : new Error(String(error));
    }
    const docs = createDocsServer({ root: value.root, env: options.env ?? {}, ...(paths ? { docsPaths: paths } : {}),
      ...(configError ? { configError } : {}) });
    let proxy: Server | undefined, local: ReturnType<typeof createLocalHandler> | undefined;
    try {
      await listen(docs, value.docsPort);
      const bound = docs.address();
      const registered = value.docsPort === 0 && bound && typeof bound === 'object'
        ? { ...value, docsPort: bound.port } : value;
      if (value.proxy) {
        const main = value.main;
        let shared = stores.get(main);
        if (!shared) {
          mkdirSync(join(main, '.maestro'), { recursive: true });
          shared = { store: options.openProjectStore ? await options.openProjectStore(main) : openStore(join(main, '.maestro', 'maestro.db')), refs: 0 };
          stores.set(main, shared);
        }
        shared.refs++;
        try {
          local = createLocalHandler({ store: shared.store as Store, root: value.root, checkout: value.root, slug: value.proxy.slug,
            target: new URL(value.proxy.target), now: options.clock.now, log: (line) => process.stderr.write(line + '\n') });
          proxy = createProxyServer({ target: new URL(value.proxy.target), slug: value.proxy.slug, local,
            ...options.proxyTimeouts,
            log: (line) => process.stderr.write(`[${value.root}] ${line}\n`) });
          await listen(proxy, value.proxy.proxyPort);
        } catch (error) {
          local?.close();
          if (proxy) await close(proxy);
          await releaseStore(main);
          throw error;
        }
      }
      return { value: registered, docs, ...(proxy ? { proxy } : {}), ...(local ? { local } : {}) };
    } catch (error) {
      await close(docs);
      throw error;
    }
  };
  // Unordered body of register. Replay calls this inside its own ordered step; calling register there would deadlock.
  const applyRegistration = async (value: ServeHostRegistration, write: boolean) => {
    const previous = value && typeof value.root === 'string' ? entries.get(value.root) : undefined;
    // A docsPort of 0 asks the host to choose, so a root already bound keeps its port; rebinding would
    // kill the listener a concurrent caller was just given. Resolve it before check() so conflicts are
    // judged against the port that is actually live.
    if (previous && value.docsPort === 0) value = { ...value, docsPort: previous.value.docsPort };
    check(value);
    if (previous && JSON.stringify(previous.value) === JSON.stringify(value))
      return { url: 'http://127.0.0.1:' + value.docsPort, port: value.docsPort, pid: process.pid, started: false,
        ...(value.proxy ? { target: value.proxy.target } : {}) };
    const restorePrevious = async () => {
      if (!previous) return;
      try { entries.set(value.root, await bind(previous.value)); }
      catch (restoreError) {
        errors.set(value.root, String(restoreError));
        failed.set(value.root, previous.value);
      }
    };
    if (previous) { await stop(previous); entries.delete(value.root); }
    let entry: Active;
    try { entry = await bind(value); }
    catch (error) {
      await restorePrevious();
      throw error;
    }
    entries.set(value.root, entry); errors.delete(value.root); failed.delete(value.root);
    if (write) {
      try { persist(); }
      catch (error) {
        entries.delete(value.root);
        await stop(entry);
        await restorePrevious();
        throw error;
      }
    }
    return { url: 'http://127.0.0.1:' + entry.value.docsPort, port: entry.value.docsPort, pid: process.pid, started: true,
      ...(entry.value.proxy ? { target: entry.value.proxy.target } : {}) };
  };
  const register: ServeHost['register'] = (value) => ordered(() => applyRegistration(value, true));
  const unregister: ServeHost['unregister'] = (root) => ordered(async () => {
    const entry = entries.get(root);
    if (!entry) {
      if (failed.delete(root)) { errors.delete(root); persist(); return { stopped: true, proxyStopped: false }; }
      return { stopped: false, proxyStopped: false };
    }
    entries.delete(root);
    try { persist(); } catch (error) { entries.set(root, entry); throw error; }
    await stop(entry);
    return { stopped: true, proxyStopped: !!entry.value.proxy };
  });
  const registrations: ServeHost['registrations'] = () => ordered(async () => [...entries.values()].map((e) => e.value));
  const control: ServeHost['control'] = async (request) => {
    const url = new URL(request.url), host = request.headers.get('host'), origin = request.headers.get('origin');
    if (host && !['127.0.0.1:' + port, 'localhost:' + port].includes(host) ||
      origin && !['http://127.0.0.1:' + port, 'http://localhost:' + port].includes(origin))
      return new Response('forbidden', { status: 403 });
    if (url.pathname === '/__maestro' && request.method === 'GET')
      return Response.json({ kind: 'maestro-serve-host', pid: process.pid, build: options.build ?? null, ready });
    if (url.pathname !== '/__maestro/registrations') return new Response('not found', { status: 404 });
    const authorization = request.headers.get('authorization');
    const supplied = authorization?.startsWith('Bearer ') ? Buffer.from(authorization.slice(7)) : undefined;
    const expected = Buffer.from(token);
    if (!supplied || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return new Response('unauthorized', { status: 401 });
    try {
      if (request.method === 'GET') return Response.json({ registrations: await registrations(), errors: Object.fromEntries(errors) });
      const reader = request.body?.getReader();
      const chunks: Uint8Array[] = []; let size = 0;
      if (reader) for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 65536) { await reader.cancel(); return new Response('too large', { status: 413 }); }
        chunks.push(chunk.value);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      const data: unknown = JSON.parse(body);
      if (request.method === 'PUT') return Response.json(await register(data as ServeHostRegistration));
      if (request.method === 'DELETE' && data && typeof data === 'object' && 'root' in data && typeof data.root === 'string')
        return Response.json(await unregister(data.root));
      return new Response('bad request', { status: 400 });
    } catch (error) { return new Response(String(error), { status: 400 }); }
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []; let size = 0, tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65536) { if (!tooLarge) res.writeHead(413).end(); tooLarge = true; }
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const request = new Request('http://127.0.0.1:' + port + (req.url ?? '/'), { method: req.method,
          headers: req.headers as HeadersInit,
          ...(['PUT', 'DELETE'].includes(req.method ?? '') ? { body: Buffer.concat(chunks) } : {}) });
        void control(request).then(async (answer) => { res.writeHead(answer.status, Object.fromEntries(answer.headers)); res.end(Buffer.from(await answer.arrayBuffer())); })
          .catch((error) => { process.stderr.write(`serve host control failed: ${String(error)}\n`); if (!res.headersSent) res.writeHead(500); res.end(); });
      } catch (error) { process.stderr.write(`serve host control failed: ${String(error)}\n`); res.writeHead(400).end(); }
    });
  });
  server.on('error', (error) => process.stderr.write(`serve host control listener failed: ${String(error)}\n`));
  server.on('clientError', (error, socket) => {
    process.stderr.write(`serve host control client error: ${String(error)}\n`);
    if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  await listen(server, port);
  try {
    // Queued in the same microtask that resumes after listen, so no control request can reach ordered first.
    await ordered(async () => {
      const saved = options.readRegistry ? await options.readRegistry() : readServeHostRegistry(stateDir);
      if (!Array.isArray(saved)) throw new Error('invalid registry');
      for (const item of saved) {
        try { await applyRegistration(item as ServeHostRegistration, false); }
        catch (error) {
          const root = typeof (item as ServeHostRegistration)?.root === 'string' ? (item as ServeHostRegistration).root : '<invalid>';
          errors.set(root, String(error)); failed.set(root, item);
        }
      }
      ready = true;
    });
  } catch (error) { await close(server); throw error; }
  let closed = false;
  return { register, unregister, registrations, control, close: async () => {
    if (closed) return; closed = true;
    await ordered(async () => { for (const entry of entries.values()) await stop(entry); entries.clear(); });
    await close(server);
  } };
}

/**
 * Closes the host, then exits. If close has not settled after `timeoutMs`, it exits anyway, so a
 * stuck socket can never keep a SIGTERM'd host alive (#362).
 */
/** How long a SIGTERM'd host may spend closing before it exits regardless. */
export const SERVE_HOST_SHUTDOWN_MS = 5_000;

export async function closeServeHostWithin(host: Pick<ServeHost, 'close'>, timeoutMs: number, exit: (code: number) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((done) => { timer = setTimeout(done, timeoutMs); });
  try { await Promise.race([host.close().catch((error) => { process.stderr.write(`serve host close failed: ${String(error)}\n`); }), expired]); }
  finally { clearTimeout(timer); }
  exit(0);
}
