import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findMainCheckout } from '../config/checkout.ts';
import { UsageError, type Ctx } from '../dispatch/launch.ts';
import { assignPorts } from '../ports/assign.ts';
import { git } from '../worktree/worktree.ts';
import { createDocsServer } from './server.ts';

export type ServeRecord = { port: number; pid: number; started_at: number; root: string };

export function recordPath(main: string, branch: string): string {
  return join(main, '.maestro', 'runs', 'serve', branch.replaceAll('/', '-') + '.json');
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const url = (port: number) => 'http://127.0.0.1:' + port;
const currentBranch = (root: string, env: Record<string, string>) => git(root, env, 'branch', '--show-current') || git(root, env, 'rev-parse', '--short', 'HEAD');

function readRecord(path: string): ServeRecord | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (value && typeof value === 'object' && 'port' in value && 'pid' in value && 'root' in value &&
      Number.isInteger(value.port) && (value.port as number) >= 1 && (value.port as number) <= 65535 &&
      Number.isInteger(value.pid) && (value.pid as number) > 0 && typeof value.root === 'string') return value as ServeRecord;
  } catch { /* A missing or incomplete record is replaced. */ }
  return undefined;
}

async function healthy(record: ServeRecord, root: string): Promise<boolean> {
  if (record.root !== root) return false;
  try {
    const response = await fetch(url(record.port) + '/__maestro', { signal: AbortSignal.timeout(500) });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return !!body && typeof body === 'object' && 'root' in body && body.root === root;
  } catch { return false; }
}

function result(record: ServeRecord, started: boolean) {
  return { url: url(record.port), port: record.port, pid: record.pid, started };
}

export async function serve(ctx: Ctx, o: { cwd: string; waitMs?: number }): Promise<{ url: string; port: number; pid: number; started: boolean }> {
  const root = realpathSync(git(o.cwd, ctx.env, 'rev-parse', '--show-toplevel'));
  const main = realpathSync(findMainCheckout(root));
  if (root === main) throw new UsageError('maestro serve runs in a worktree, not the main checkout');
  const branch = currentBranch(root, ctx.env);
  const path = recordPath(main, branch);
  const log = path.replace(/\.json$/, '.log');
  const lock = path + '.lock';
  const waitMs = o.waitMs ?? 5000;
  const deadline = Date.now() + waitMs;
  mkdirSync(join(main, '.maestro', 'runs', 'serve'), { recursive: true });

  for (;;) {
    const old = readRecord(path);
    if (old && await healthy(old, root)) return result(old, false);
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true }); }
      catch { /* Another caller released the lock. */ }
      if (Date.now() >= deadline) throw new UsageError('server did not start; see ' + log);
      await pause(50);
    }
  }

  try {
    const old = readRecord(path);
    if (old && await healthy(old, root)) return result(old, false);
    if (!old) rmSync(path, { force: true });
    const assigned = await assignPorts(ctx, { path: root, branch, services: ['maestro'] });
    const port = assigned.ports.maestro!;
    const fd = openSync(log, 'a');
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(ctx.self[0]!, [...ctx.self.slice(1), '_serve', root, String(port)], {
        cwd: root, env: ctx.env, detached: true, stdio: ['ignore', fd, fd],
      });
    } finally { closeSync(fd); }
    child.unref();
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.once('error', () => { exited = true; });
    const record: ServeRecord = { port, pid: child.pid!, started_at: ctx.now(), root };
    while (Date.now() < deadline) {
      if (exited) throw new UsageError('server did not start; see ' + log);
      if (await healthy(record, root)) {
        const temp = path + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
        writeFileSync(temp, JSON.stringify(record));
        renameSync(temp, path);
        return result(record, true);
      }
      await pause(50);
    }
    try { process.kill(record.pid, 'SIGTERM'); } catch { /* The child already exited. */ }
    throw new UsageError('server did not start; see ' + log);
  } finally { rmSync(lock, { force: true }); }
}

export async function stopServe(ctx: Ctx, o: { cwd: string } | { branch: string }): Promise<{ stopped: boolean }> {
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
      if (!entry) return { stopped: false };
      branch = entry.slice(0, -'.json'.length);
    }
  }
  const path = recordPath(main, branch);
  const record = readRecord(path);
  let stopped = false;
  if (record && ('branch' in o || record.root === expectedRoot) && await healthy(record, record.root)) {
    try { process.kill(record.pid, 'SIGTERM'); stopped = true; } catch { /* The process exited. */ }
  }
  rmSync(path, { force: true });
  return { stopped };
}

export async function runServe(root: string, port: number, o: { env: Record<string, string>; signoffUrl?: string }): Promise<void> {
  const server = createDocsServer({ root, env: o.env, ...(o.signoffUrl ? { signoffUrl: o.signoffUrl } : {}) });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve) => {
    process.once('SIGTERM', () => server.close(() => resolve()));
  });
}
