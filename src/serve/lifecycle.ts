import { execFileSync, spawn, type SpawnOptions } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { findMainCheckout } from '../config/checkout.ts';
import { loadConfig } from '../config/load.ts';
import { UsageError, type Ctx } from '../dispatch/launch.ts';
import { assignPorts } from '../ports/assign.ts';
import { git } from '../worktree/worktree.ts';
import { createDocsServer } from './server.ts';
import { createProxyServer } from './proxy.ts';
import { createLocalHandler } from './proxy-routes.ts';
import { openStore } from '../store/sqlite.ts';
import { validSlug } from '../ux/paths.ts';
import { readBuildStamp } from '../build-stamp.ts';
import { expandEnvFile } from './expand.ts';

export type ServeRecord = { port: number; pid: number; started_at: number; root: string; build?: string };

export function recordPath(main: string, branch: string): string {
  return join(main, '.maestro', 'runs', 'serve', branch.replaceAll('/', '-') + '.json');
}

export function proxyRecordPath(main: string, branch: string): string {
  return join(main, '.maestro', 'runs', 'serve', branch.replaceAll('/', '-') + '.proxy.json');
}

/** How long a detached server may take to answer its health check. A cold `maestro` process spends over a second importing its modules on an idle machine and several times that on a loaded one; a crash is still reported as soon as the child exits. */
const STARTUP_WAIT_MS = 20_000;
/** How long a recorded server may take to answer before it is treated as stalled and replaced. A server this process just spawned instead gets the rest of its startup wait per probe, since a live child can answer slowly under load (#172). */
const REUSE_PROBE_MS = 500;
/** A lock older than this is abandoned: a live holder keeps it at most until its startup deadline. */
const STALE_LOCK_MS = STARTUP_WAIT_MS + 10_000;

/** True when a startup lock can be taken over: its owner process has exited, or it is older than any live holder keeps it. */
function lockAbandoned(lock: string): boolean {
  const owner = Number(readFileSync(lock, 'utf8'));
  if (Number.isInteger(owner) && owner > 0) {
    try { process.kill(owner, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true; }
  }
  return Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const url = (port: number) => 'http://127.0.0.1:' + port;
const currentBranch = (root: string, env: Record<string, string>) => git(root, env, 'branch', '--show-current') || git(root, env, 'rev-parse', '--short', 'HEAD');

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP port');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

function readRecord(path: string): ServeRecord | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (value && typeof value === 'object' && 'port' in value && 'pid' in value && 'root' in value &&
      Number.isInteger(value.port) && (value.port as number) >= 1 && (value.port as number) <= 65535 &&
      Number.isInteger(value.pid) && (value.pid as number) > 0 && typeof value.root === 'string') return value as ServeRecord;
  } catch { /* A missing or incomplete record is replaced. */ }
  return undefined;
}

function failureReason(error: unknown): string {
  const cause = (error as { cause?: { code?: string } } | undefined)?.cause;
  if (cause?.code) return cause.code;
  return (error as { name?: string } | undefined)?.name ?? 'unknown error';
}

async function checkHealth(record: ServeRecord, root: string, build: string | undefined, timeoutMs: number): Promise<string | undefined> {
  if (record.root !== root) return 'root mismatch';
  if (build !== undefined && record.build !== build) return 'build mismatch';
  try {
    const response = await fetch(url(record.port) + '/__maestro', { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return 'HTTP ' + response.status;
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || !('root' in body) || body.root !== root || !('pid' in body) || body.pid !== record.pid) return 'identity mismatch';
    return undefined;
  } catch (error) { return failureReason(error); }
}

async function checkHealthProxy(record: ProxyRecord, root: string, target: string, slug: string, build: string | undefined, timeoutMs: number): Promise<string | undefined> {
  if (record.root !== root) return 'root mismatch';
  if (record.target !== target) return 'target mismatch';
  if (record.slug !== slug) return 'slug mismatch';
  if (build !== undefined && record.build !== build) return 'build mismatch';
  try {
    const response = await fetch(url(record.port) + '/__maestro/health', { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return 'HTTP ' + response.status;
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || !('root' in body) || body.root !== root || !('target' in body) || body.target !== target || !('pid' in body) || body.pid !== record.pid) return 'identity mismatch';
    return undefined;
  } catch (error) { return failureReason(error); }
}

async function healthy(record: ServeRecord, root: string, build = readBuildStamp()): Promise<boolean> {
  return await checkHealth(record, root, build, REUSE_PROBE_MS) === undefined;
}

async function healthyProxy(record: ProxyRecord, root: string, target: string, slug: string, build = readBuildStamp()): Promise<boolean> {
  return await checkHealthProxy(record, root, target, slug, build, REUSE_PROBE_MS) === undefined;
}

type ProxyRecord = ServeRecord & { target: string; slug: string };

export function matchesPsServe(line: string, root: string): boolean {
  const foreground = /\/cli\/main\.(?:ts|js) serve --foreground /.exec(line);
  if (foreground) return line.slice(foreground.index + foreground[0].length) === root;
  const match = /\/cli\/main\.(?:ts|js) _(?:serve|proxy) /.exec(line);
  if (!match) return false;
  const rest = line.slice(match.index + match[0].length);
  return rest.startsWith(root + ' ') && /^\d+(?:\s|$)/.test(rest.slice(root.length + 1));
}

export function ownsProcess(record: ServeRecord, matches?: (argv: string) => boolean): boolean {
  if (!existsSync('/proc')) {
    try {
      const line = execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(record.pid)], { encoding: 'utf8' }).trim();
      return matches ? matches(line) : matchesPsServe(line, record.root);
    } catch { return false; }
  }
  try {
    const argv = readFileSync(`/proc/${record.pid}/cmdline`, 'utf8').split('\0');
    if (matches) return matches(argv.slice(1).join(' '));
    return /\/(?:src|dist)\/cli\/main\.(?:ts|js)$/.test(argv[1] ?? '') &&
      ((argv[2] === '_serve' || argv[2] === '_proxy') && argv[3] === record.root ||
        argv[2] === 'serve' && argv[3] === '--foreground' && argv[4] === record.root);
  } catch { return false; }
}

function stopRecorded(record: ServeRecord): boolean {
  if (!ownsProcess(record)) return false;
  try {
    process.kill(record.pid, 'SIGTERM');
    process.kill(record.pid, 'SIGCONT');
    return true;
  } catch { return false; }
}

export async function stopStale(record: ServeRecord, deadline: number, matches?: (argv: string) => boolean): Promise<void> {
  if (!ownsProcess(record, matches)) return;
  try { process.kill(record.pid, 'SIGTERM'); process.kill(record.pid, 'SIGCONT'); } catch { /* already exited */ }
  while (ownsProcess(record, matches) && Date.now() < deadline) await pause(50);
  if (ownsProcess(record, matches)) throw new UsageError('server did not stop');
}

function result(record: ServeRecord, started: boolean) {
  return { url: url(record.port), port: record.port, pid: record.pid, started };
}

function startupError(log: string, extra?: string): UsageError {
  let detail = '';
  try {
    const size = statSync(log).size;
    const buffer = Buffer.alloc(Math.min(size, 4096));
    const fd = openSync(log, 'r');
    try { readSync(fd, buffer, 0, buffer.length, size - buffer.length); }
    finally { closeSync(fd); }
    detail = buffer.toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-5).join('\n').slice(-500);
  } catch { /* The log may not exist if spawning failed. */ }
  return new UsageError('server did not start; see ' + log + (extra ? '\n' + extra : '') + (detail ? '\n' + detail : ''));
}

async function startDetached<T extends ServeRecord>(o: {
  path: string;
  lock: string;
  log: string;
  deadline: number;
  waitMs: number;
  readOld: () => T | undefined;
  /** Undefined when `record` answers as healthy within `timeoutMs`, otherwise why it did not. */
  checkHealth: (record: T, timeoutMs: number) => Promise<string | undefined>;
  spawnArgs: () => Promise<{ command: string; args: string[]; options: SpawnOptions; port: number }>;
  makeRecord: (port: number, pid: number) => T;
  stopStale?: (record: T, deadline: number) => Promise<void>;
}): Promise<{ record: T; started: boolean }> {
  for (;;) {
    const old = o.readOld();
    if (old && await o.checkHealth(old, REUSE_PROBE_MS) === undefined) return { record: old, started: false };
    try { writeFileSync(o.lock, String(process.pid), { flag: 'wx' }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try { if (lockAbandoned(o.lock)) rmSync(o.lock, { force: true }); }
      catch { /* Another caller released the lock. */ }
      if (Date.now() >= o.deadline) throw startupError(o.log);
      await pause(50);
    }
  }

  try {
    const old = o.readOld();
    if (old && await o.checkHealth(old, REUSE_PROBE_MS) === undefined) return { record: old, started: false };
    if (old) await o.stopStale?.(old, o.deadline);
    else rmSync(o.path, { force: true });

    const spec = await o.spawnArgs();
    const fd = openSync(o.log, 'a');
    let child: ReturnType<typeof spawn>;
    try { child = spawn(spec.command, spec.args, { ...spec.options, stdio: ['ignore', fd, fd] }); }
    finally { closeSync(fd); }
    child.unref();
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.once('error', () => { exited = true; });
    const record = o.makeRecord(spec.port, child.pid!);
    let lastReason: string | undefined;
    while (Date.now() < o.deadline) {
      if (exited) throw startupError(o.log);
      const reason = await o.checkHealth(record, Math.max(1, o.deadline - Date.now()));
      if (reason === undefined) {
        const temp = o.path + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
        writeFileSync(temp, JSON.stringify(record));
        renameSync(temp, o.path);
        return { record, started: true };
      }
      lastReason = reason;
      await pause(50);
    }
    if (exited) throw startupError(o.log);
    try { process.kill(record.pid, 'SIGTERM'); } catch { /* The child already exited. */ }
    throw startupError(o.log, `no healthy answer within ${o.waitMs}ms from pid ${record.pid}, still running; last check: ${lastReason}`);
  } finally { rmSync(o.lock, { force: true }); }
}

export async function serve(ctx: Ctx, o: { cwd: string; waitMs?: number; build?: string }): Promise<{ url: string; port: number; pid: number; started: boolean }> {
  const build = o.build ?? readBuildStamp();
  const root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const main = realpathSync(findMainCheckout(root));
  const branch = currentBranch(root, ctx.env);
  const path = recordPath(main, branch);
  const log = path.replace(/\.json$/, '.log');
  const lock = path + '.lock';
  const waitMs = o.waitMs ?? STARTUP_WAIT_MS;
  const deadline = Date.now() + waitMs;
  mkdirSync(join(main, '.maestro', 'runs', 'serve'), { recursive: true });

  const started = await startDetached<ServeRecord>({
    path, lock, log, deadline, waitMs,
    readOld: () => readRecord(path),
    checkHealth: (record, timeoutMs) => checkHealth(record, root, build, timeoutMs),
    stopStale,
    spawnArgs: async () => {
      const port = root === main && ctx.cfg.services.maestro === undefined
        ? await freePort()
        : (await assignPorts(ctx, { path: root, branch, services: ['maestro'] })).ports.maestro!;
      return { command: ctx.self[0]!, args: [...ctx.self.slice(1), '_serve', root, String(port)], options: { cwd: root, env: ctx.env, detached: true }, port };
    },
    makeRecord: (port, pid) => ({ port, pid, started_at: ctx.now(), root, ...(build !== undefined ? { build } : {}) }),
  });
  return result(started.record, started.started);
}

export async function serveProxy(ctx: Ctx, o: { cwd: string; target?: string; slug: string; waitMs?: number; build?: string }): Promise<{ url: string; port: number; pid: number; started: boolean; target: string }> {
  const build = o.build ?? readBuildStamp();
  validSlug(o.slug);
  const root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const main = realpathSync(findMainCheckout(root));
  if (root === main) throw new UsageError('maestro serve runs in a worktree, not the main checkout');
  const branch = currentBranch(root, ctx.env);
  const path = proxyRecordPath(main, branch);
  const log = path.replace(/\.json$/, '.log');
  const lock = path + '.lock';
  const waitMs = o.waitMs ?? STARTUP_WAIT_MS;
  const deadline = Date.now() + waitMs;
  mkdirSync(join(main, '.maestro', 'runs', 'serve'), { recursive: true });
  const assigned = await assignPorts(ctx, { path: root, branch, services: ['maestro-proxy', ...Object.keys(ctx.cfg.services)] });
  const { resolveTarget } = await import('./target.ts');
  const target = resolveTarget(o.target, { services: ctx.cfg.services, assigned: assigned.ports });
  const targetString = target.toString();

  const started = await startDetached<ProxyRecord>({
    path, lock, log, deadline, waitMs,
    readOld: () => readRecord(path) as ProxyRecord | undefined,
    checkHealth: (record, timeoutMs) => checkHealthProxy(record, root, targetString, o.slug, build, timeoutMs),
    stopStale,
    spawnArgs: async () => {
      const port = assigned.ports['maestro-proxy']!;
      return { command: ctx.self[0]!, args: [...ctx.self.slice(1), '_proxy', root, String(port), targetString, o.slug], options: { cwd: root, env: ctx.env, detached: true }, port };
    },
    makeRecord: (port, pid) => ({ port, pid, started_at: ctx.now(), root, target: targetString, slug: o.slug, ...(build !== undefined ? { build } : {}) }),
  });
  return { ...result(started.record, started.started), target: targetString };
}

export async function findProxy(ctx: Ctx, o: { cwd: string; slug: string }): Promise<{ url: string; port: number } | undefined> {
  const root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const main = realpathSync(findMainCheckout(root));
  const branch = currentBranch(root, ctx.env);
  const record = readRecord(proxyRecordPath(main, branch)) as ProxyRecord | undefined;
  if (!record || typeof record.target !== 'string' || record.slug !== o.slug ||
    !await healthyProxy(record, root, record.target, o.slug)) return undefined;
  return { url: url(record.port), port: record.port };
}

export async function stopServe(ctx: Ctx, o: { cwd: string } | { branch: string }): Promise<{ stopped: boolean; proxyStopped: boolean }> {
  const stopResult = (stopped: boolean, proxyStopped: boolean) => ({ stopped, proxyStopped });
  const main = ctx.cfg.mainCheckout;
  let branch: string;
  let expectedRoot: string | undefined;
  if ('branch' in o) branch = o.branch;
  else {
    try {
      expectedRoot = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
      branch = currentBranch(o.cwd, ctx.env);
    }
    catch {
      const dir = join(main, '.maestro', 'runs', 'serve');
      expectedRoot = resolve(o.cwd);
      const entry = (existsSync(dir) ? readdirSync(dir) : []).find((name) => name.endsWith('.json') && readRecord(join(dir, name))?.root === expectedRoot);
      if (!entry) return stopResult(false, false);
      branch = entry.replace(/\.proxy\.json$|\.json$/, '');
    }
  }
  const path = recordPath(main, branch);
  const record = readRecord(path);
  let stopped = false;
  if (record && ('branch' in o || record.root === expectedRoot)) stopped = stopRecorded(record);
  rmSync(path, { force: true });
  const proxyPath = proxyRecordPath(main, branch);
  const proxy = readRecord(proxyPath) as ProxyRecord | undefined;
  let proxyStopped = false;
  if (proxy && ('branch' in o || proxy.root === expectedRoot)) proxyStopped = stopRecorded(proxy);
  rmSync(proxyPath, { force: true });
  return stopResult(stopped, proxyStopped);
}

export async function runServe(root: string, port: number, o: { env: Record<string, string>; signoffUrl?: string }): Promise<void> {
  const server = createDocsServer({ root, env: o.env, docsPaths: loadConfig(root).docs_paths, ...(o.signoffUrl ? { signoffUrl: o.signoffUrl } : {}) });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve) => {
    process.once('SIGTERM', () => server.close(() => resolve()));
  });
}

export async function serveForeground(ctx: Ctx, o: { cwd: string; root?: string; out?: { write(chunk: string): unknown } }): Promise<void> {
  const cwdRoot = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const root = o.root ? realpathSync(o.root) : cwdRoot;
  if (root !== cwdRoot) throw new UsageError('foreground serve root must be the current worktree');
  const main = realpathSync(findMainCheckout(root));
  if (root === main) throw new UsageError('maestro serve runs in a worktree, not the main checkout');
  const branch = currentBranch(root, ctx.env);
  const path = recordPath(main, branch);
  const lock = path + '.lock';
  const out = o.out ?? process.stdout;
  const errorEmitter = out as { on?: (event: 'error', listener: (error: Error) => void) => unknown };
  errorEmitter.on?.('error', () => {});
  const build = readBuildStamp();
  const assigned = await assignPorts(ctx, { path: root, branch, services: ['maestro'] });
  const port = assigned.ports.maestro!;
  const writeLine = (line: string) => {
    try { out.write(line + '\n'); } catch { /* A closed terminal must not interrupt cleanup. */ }
  };
  mkdirSync(join(main, '.maestro', 'runs', 'serve'), { recursive: true });

  const lockDeadline = Date.now() + STALE_LOCK_MS + 1_000;
  for (;;) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try { if (lockAbandoned(lock)) rmSync(lock, { force: true }); }
      catch { /* Another caller released the lock. */ }
      if (Date.now() >= lockDeadline) throw new UsageError(`timed out waiting for serve lock ${lock}`);
      await pause(50);
    }
  }

  let adopted: ServeRecord | undefined;
  let server: ReturnType<typeof createDocsServer> | undefined;
  const ownRecord: ServeRecord = { port, pid: process.pid, started_at: ctx.now(), root, ...(build !== undefined ? { build } : {}) };
  try {
    const old = readRecord(path);
    if (old && await healthy(old, root, build)) adopted = old;
    else {
      if (old) await stopStale(old, Date.now() + 5000);
      const cfg = loadConfig(root);
      server = createDocsServer({ root, env: ctx.env, docsPaths: cfg.docs_paths,
        ...(cfg.workflow.signoff_url ? { signoffUrl: expandEnvFile(cfg.workflow.signoff_url, root) } : {}) });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(port, '127.0.0.1', resolve);
      });
      const temp = path + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
      try {
        writeFileSync(temp, JSON.stringify(ownRecord));
        renameSync(temp, path);
      } finally { rmSync(temp, { force: true }); }
    }
  } finally { rmSync(lock, { force: true }); }

  await new Promise<void>((resolve, reject) => {
    let stopping = false;
    const cleanup = async () => {
      if (stopping) return;
      stopping = true;
      if (adopted) {
        stopRecorded(adopted!);
        const deadline = Date.now() + 5000;
        while (ownsProcess(adopted!) && Date.now() < deadline) await pause(50);
        if (ownsProcess(adopted!)) { reject(new UsageError('adopted server did not stop')); return; }
        if (readRecord(path)?.pid === adopted!.pid) rmSync(path, { force: true });
      } else {
        if (readRecord(path)?.pid === process.pid) rmSync(path, { force: true });
      }
      if (!adopted && server) {
        server.close(() => resolve());
        server.closeAllConnections();
        server.closeIdleConnections();
      }
      writeLine('stopped');
      if (adopted || !server) resolve();
    };
    const onSignal = () => cleanup();
    process.on('SIGTERM', onSignal);
    process.on('SIGHUP', onSignal);
    process.on('SIGINT', onSignal);
    if (adopted) {
      const poll = async () => {
        while (!stopping) {
          try { process.kill(adopted!.pid, 0); } catch {
            stopping = true;
            if (readRecord(path)?.pid === adopted!.pid) rmSync(path, { force: true });
            writeLine('adopted server exited');
            resolve();
            return;
          }
          await pause(50);
        }
      };
      void poll();
    }
    writeLine(url(port));
  });
}

export async function runProxy(root: string, port: number, o: { target: URL; slug: string; store: import('../store/store.ts').Store; checkout: string; now: () => number }): Promise<void> {
  const handler = createLocalHandler({ ...o, root, log: (line) => process.stderr.write(line + '\n') });
  const server = createProxyServer({ target: o.target, slug: o.slug, local: handler });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  await new Promise<void>((resolve) => process.once('SIGTERM', () => {
    handler.close();
    server.close(() => resolve());
  }));
}
