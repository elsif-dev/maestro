import { existsSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { findMainCheckout } from '../config/checkout.ts';
import { loadConfig } from '../config/load.ts';
import { UsageError, resolveMux, type Ctx } from '../dispatch/launch.ts';
import { assignPorts } from '../ports/assign.ts';
import { git } from '../worktree/worktree.ts';
import { createDocsServer } from './server.ts';
import { createProxyServer } from './proxy.ts';
import { createLocalHandler } from './proxy-routes.ts';
import { validSlug } from '../ux/paths.ts';
import { readBuildStamp } from '../build-stamp.ts';
import { ownsProcess, type ServeRecord } from './process-owner.ts';
import { registerServeHost, unregisterServeHost, listServeHostRegistrations, retireLegacyServeState, serveHostDefaults } from './host-lifecycle.ts';
import { readServeHostRegistry, type ServeHostClient, type ServeHostRegistration } from './host.ts';
import { resolveTarget } from './target.ts';

export { matchesPsServe, ownsProcess } from './process-owner.ts';
export type { ServeRecord } from './process-owner.ts';

export function recordPath(main: string, branch: string): string {
  return join(main, '.maestro', 'runs', 'serve', branch.replaceAll('/', '-') + '.json');
}

export function proxyRecordPath(main: string, branch: string): string {
  return join(main, '.maestro', 'runs', 'serve', branch.replaceAll('/', '-') + '.proxy.json');
}

const url = (port: number) => 'http://127.0.0.1:' + port;
const currentBranch = (root: string, env: Record<string, string>) => git(root, env, 'branch', '--show-current') || git(root, env, 'rev-parse', '--short', 'HEAD');
type HostCtx = Ctx & { serveHost?: ServeHostClient };

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP port');
  await new Promise<void>((ok) => server.close(() => ok()));
  return address.port;
}

function hostOptions(ctx: Ctx, build?: string) {
  return { ...serveHostDefaults(ctx.env), ...(build === undefined ? {} : { build }) };
}

async function registrations(ctx: HostCtx): Promise<ServeHostRegistration[]> {
  return ctx.serveHost ? ctx.serveHost.registrations() : listServeHostRegistrations(hostOptions(ctx));
}

async function register(ctx: HostCtx, value: ServeHostRegistration, build?: string) {
  return ctx.serveHost ? ctx.serveHost.register(value) : registerServeHost({ ...hostOptions(ctx, build), registration: value });
}

async function unregister(ctx: HostCtx, root: string) {
  return ctx.serveHost ? ctx.serveHost.unregister(root) : unregisterServeHost({ ...hostOptions(ctx), root });
}

function legacyProcesses(main: string, root: string): Array<{ pid: number; kind: '_serve' | '_proxy' | 'foreground' }> {
  const dir = join(main, '.maestro', 'runs', 'serve');
  if (!existsSync(dir)) return [];
  const found: Array<{ pid: number; kind: '_serve' | '_proxy' | 'foreground' }> = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const value = JSON.parse(readFileSync(join(dir, name), 'utf8')) as ServeRecord;
      if (value.root !== root || !Number.isInteger(value.pid) || value.pid <= 0) continue;
      found.push({ pid: value.pid, kind: name.endsWith('.proxy.json') ? '_proxy' : '_serve' });
    } catch { /* Invalid records are removed by retirement. */ }
  }
  return found;
}

async function retire(ctx: Ctx, main: string, root: string): Promise<{ stopped: boolean; proxyStopped: boolean }> {
  const defaults = hostOptions(ctx);
  const processes = legacyProcesses(main, root);
  const owned = processes.filter((item) => ownsProcess({ pid: item.pid, root, port: 1, started_at: 0 }));
  await retireLegacyServeState({ ...defaults, root, main, processes,
    closeServeTab: async (matchingRoot) => {
      const raw = ctx.store.muxState.get('worktree', matchingRoot);
      if (!raw) return;
      let saved: { mux?: string; ref?: unknown };
      try { saved = JSON.parse(raw) as typeof saved; } catch { return; }
      if (!saved.mux || saved.ref == null) return;
      const mux = resolveMux(ctx, saved.mux);
      const tab = await mux.findTab?.({ cwd: matchingRoot, label: 'serve', workspace: saved.ref });
      if (tab) await mux.close(tab);
    },
    ownsProcess: (pid) => ownsProcess({ pid, root, port: 1, started_at: 0 }),
    kill: async (pid) => {
      process.kill(pid, 'SIGTERM'); process.kill(pid, 'SIGCONT');
      const deadline = Date.now() + 5000;
      while (ownsProcess({ pid, root, port: 1, started_at: 0 }) && Date.now() < deadline)
        await new Promise((ok) => setTimeout(ok, 50));
      if (ownsProcess({ pid, root, port: 1, started_at: 0 })) throw new UsageError(`legacy serve pid ${pid} did not stop`);
    },
  });
  return { stopped: owned.some((item) => item.kind !== '_proxy'), proxyStopped: owned.some((item) => item.kind === '_proxy') };
}

export async function stopStale(record: ServeRecord, deadline: number, matches?: (argv: string) => boolean): Promise<void> {
  if (!ownsProcess(record, matches)) return;
  try { process.kill(record.pid, 'SIGTERM'); process.kill(record.pid, 'SIGCONT'); } catch { /* exited */ }
  while (ownsProcess(record, matches) && Date.now() < deadline) await new Promise((ok) => setTimeout(ok, 50));
  if (ownsProcess(record, matches)) throw new UsageError('server did not stop');
}

export async function serve(ctx: Ctx, o: { cwd: string; waitMs?: number; build?: string }): Promise<{ url: string; port: number; pid: number; started: boolean }> {
  const root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const main = realpathSync(findMainCheckout(root));
  const branch = currentBranch(root, ctx.env);
  const existing = (await registrations(ctx as HostCtx)).find((item) => item.root === root);
  const docsPort = existing?.docsPort ?? (root === main && ctx.cfg.services.maestro === undefined
    ? await freePort() : (await assignPorts(ctx, { path: root, branch, services: ['maestro'] })).ports.maestro!);
  await retire(ctx, main, root);
  const result = await register(ctx as HostCtx, { root, main, branch, docsPort, ...(existing?.proxy ? { proxy: existing.proxy } : {}) }, o.build);
  return { url: result.url, port: result.port, pid: result.pid, started: result.started };
}

export async function serveProxy(ctx: Ctx, o: { cwd: string; target?: string; slug: string; waitMs?: number; build?: string }): Promise<{ url: string; port: number; pid: number; started: boolean; target: string }> {
  validSlug(o.slug);
  const root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const main = realpathSync(findMainCheckout(root));
  if (root === main) throw new UsageError('maestro serve runs in a worktree, not the main checkout');
  const branch = currentBranch(root, ctx.env);
  const existing = (await registrations(ctx as HostCtx)).find((item) => item.root === root);
  const assigned = await assignPorts(ctx, { path: root, branch, services: ['maestro', 'maestro-proxy', ...Object.keys(ctx.cfg.services)] });
  const target = resolveTarget(o.target, { services: ctx.cfg.services, assigned: assigned.ports }).toString();
  await retire(ctx, main, root);
  const result = await register(ctx as HostCtx, { root, main, branch, docsPort: existing?.docsPort ?? assigned.ports.maestro!,
    proxy: { proxyPort: assigned.ports['maestro-proxy']!, target, slug: o.slug } }, o.build);
  return { url: url(assigned.ports['maestro-proxy']!), port: assigned.ports['maestro-proxy']!, pid: result.pid, started: result.started, target };
}

export async function findProxy(ctx: Ctx, o: { cwd: string; slug: string }): Promise<{ url: string; port: number } | undefined> {
  const root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const item = (await registrations(ctx as HostCtx)).find((entry) => entry.root === root && entry.proxy?.slug === o.slug);
  return item?.proxy ? { url: url(item.proxy.proxyPort), port: item.proxy.proxyPort } : undefined;
}

export async function stopServe(ctx: Ctx, o: { cwd: string } | { branch: string }): Promise<{ stopped: boolean; proxyStopped: boolean }> {
  const main = realpathSync(ctx.cfg.mainCheckout);
  // The host persists its registry before acknowledging a change, so without an injected client the
  // file says which roots it serves. Stopping a root it does not list is a no-op: never start the host
  // just to unregister nothing (#342).
  const client = (ctx as HostCtx).serveHost;
  const persisted = client ? undefined : readServeHostRegistry(hostOptions(ctx).stateDir);
  const listed = async () => client ? client.registrations() : persisted!;
  let root: string;
  if ('branch' in o) {
    const item = (await listed()).find((entry) => entry.main === main && entry.branch === o.branch);
    const legacyPath = recordPath(main, o.branch);
    const legacyProxyPath = proxyRecordPath(main, o.branch);
    let legacyRoot: string | undefined;
    for (const path of [legacyPath, legacyProxyPath]) {
      try {
        const value = JSON.parse(readFileSync(path, 'utf8')) as { root?: unknown };
        if (typeof value.root === 'string') { legacyRoot = value.root; break; }
      } catch { /* No matching legacy record. */ }
    }
    if (!item && !legacyRoot) return { stopped: false, proxyStopped: false };
    root = item?.root ?? legacyRoot!;
  } else {
    try { root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel')); }
    catch { root = resolve(o.cwd); }
  }
  const legacy = await retire(ctx, main, root);
  const registered = client !== undefined || persisted!.some((entry) => entry.root === root);
  const result = registered ? await unregister(ctx as HostCtx, root) : { stopped: false, proxyStopped: false };
  return { stopped: result.stopped || legacy.stopped, proxyStopped: result.proxyStopped || legacy.proxyStopped };
}

export async function runServe(root: string, port: number, o: { env: Record<string, string>; signoffUrl?: string }): Promise<void> {
  const server = createDocsServer({ root, env: o.env, docsPaths: loadConfig(root).docs_paths, ...(o.signoffUrl ? { signoffUrl: o.signoffUrl } : {}) });
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ok); });
  await new Promise<void>((ok) => process.once('SIGTERM', () => server.close(() => ok())));
}

export async function runProxy(root: string, port: number, o: { target: URL; slug: string; store: import('../store/store.ts').Store; checkout: string; now: () => number }): Promise<void> {
  const handler = createLocalHandler({ ...o, root, log: (line) => process.stderr.write(line + '\n') });
  const server = createProxyServer({ target: o.target, slug: o.slug, local: handler });
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ok); });
  await new Promise<void>((ok) => process.once('SIGTERM', () => { handler.close(); server.close(() => ok()); }));
}

export async function serveForeground(ctx: Ctx, o: { cwd: string; root?: string; out?: { write(chunk: string): unknown } }): Promise<void> {
  const cwdRoot = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const root = o.root ? realpathSync(o.root) : cwdRoot;
  if (root !== cwdRoot) throw new UsageError('foreground serve root must be the current worktree');
  if (root === realpathSync(findMainCheckout(root))) throw new UsageError('maestro serve runs in a worktree, not the main checkout');
  const served = await serve(ctx, { cwd: root });
  (o.out ?? process.stdout).write(served.url + '\n');
}
