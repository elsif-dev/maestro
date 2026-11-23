import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { MAIN_FILE } from '../../src/cli/context.ts';
import { UsageError } from '../../src/dispatch/launch.ts';
import type { ServeHostClient, ServeHostContext, ServeHostRegistration } from '../../src/serve/host.ts';
import { netProbe } from '../../src/ports/probe.ts';
import { findProxy, matchesPsServe, proxyRecordPath, recordPath, serve, serveProxy, stopServe, type ServeRecord } from '../../src/serve/lifecycle.ts';
import { createDocsServer } from '../../src/serve/server.ts';
import { readBuildStamp } from '../../src/build-stamp.ts';
import { retireLegacyServeState } from '../../src/serve/host-lifecycle.ts';
import { CONFIG, commitInit, makeProject } from '../helpers/project.ts';
import { tempDir } from '../helpers/tmp.ts';

function fixture(branch: string, config = CONFIG) {
  const project = makeProject(config);
  commitInit(project.root);
  const root = join(project.root, 'linked');
  execFileSync('git', ['-C', project.root, 'worktree', 'add', '-qb', branch, root]);
  const ctx = project.ctx({ self: [process.execPath, MAIN_FILE], ports: netProbe });
  return { project, root, ctx, record: recordPath(project.root, branch) };
}

test('serve starts once, reuses its live record, and stop removes it', async (t) => {
  const f = fixture('feat/serve-once');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const first = await serve(f.ctx, { cwd: f.root });
  assert.equal(first.started, true);
  assert.equal(first.url, `http://127.0.0.1:${first.port}`);
  const second = await serve(f.ctx, { cwd: f.root });
  assert.deepEqual(second, { ...first, started: false });
  const record = JSON.parse(readFileSync(f.record, 'utf8')) as ServeRecord;
  assert.equal(record.port, first.port);
  assert.equal(record.pid, first.pid);
  assert.equal(typeof record.started_at, 'number');
  assert.equal(record.root, f.root);
  assert.deepEqual(await stopServe(f.ctx, { cwd: f.root }), { stopped: true, proxyStopped: false });
  assert.equal(existsSync(f.record), false);
});

test('serve replaces a healthy daemon from a different build', async (t) => {
  const f = fixture('feat/serve-build-stale');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const first = await serve(f.ctx, { cwd: f.root, build: 'build-one' });
  const second = await serve(f.ctx, { cwd: f.root, build: 'build-two' });
  assert.equal(second.started, true);
  assert.notEqual(second.pid, first.pid);
  assert.equal((JSON.parse(readFileSync(f.record, 'utf8')) as ServeRecord).build, 'build-two');
});

test('concurrent serve calls start one server', async (t) => {
  const f = fixture('feat/serve-race');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const results = await Promise.all([serve(f.ctx, { cwd: f.root }), serve(f.ctx, { cwd: f.root })]);
  assert.equal(results.filter((r) => r.started).length, 1);
  assert.equal(results[0]!.pid, results[1]!.pid);
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const LIFECYCLE_WAIT_MS = 60_000;

test('S8 detached serve and proxy registration/lookup must go through the shared host instead of spawning _serve/_proxy children', async (t) => {
  const f = proxyFixture('feat/s8-serve');
  const registrations = new Map<string, ServeHostRegistration>();
  const calls: string[] = [];
  const host: ServeHostClient = {
    register: async (item) => {
      calls.push('register');
      const started = !registrations.has(item.root);
      registrations.set(item.root, item);
      return { url: `http://127.0.0.1:${item.docsPort}`, port: item.docsPort, pid: 53, started, ...(item.proxy ? { target: item.proxy.target } : {}) };
    },
    unregister: async (root) => { calls.push('unregister'); const item = registrations.get(root); registrations.delete(root); return { stopped: !!item, proxyStopped: !!item?.proxy }; },
    registrations: async () => [...registrations.values()],
  };
  // The missing executable makes any accidental legacy child spawn fail fast.
  const ctx: typeof f.ctx & ServeHostContext = { ...f.ctx, self: ['/maestro-test-no-serve-child'], serveHost: host };
  t.after(async () => { await stopServe(ctx, { cwd: f.root }); f.project.store.close(); });
  const docs = await serve(ctx, { cwd: f.root, waitMs: 250 }).catch((error: unknown) =>
    assert.fail(`expected docs registration through injected host: ${String(error)}`));
  assert.deepEqual(docs, { url: `http://127.0.0.1:${docs.port}`, port: docs.port, pid: 53, started: true });
  const proxy = await serveProxy(ctx, { cwd: f.root, target: 'app', slug: 'checkout', waitMs: 250 });
  assert.deepEqual(proxy, { url: `http://127.0.0.1:${proxy.port}`, port: proxy.port, pid: 53, started: true, target: proxy.target });
  assert.deepEqual(await findProxy(ctx, { cwd: f.root, slug: 'checkout' }), { url: proxy.url, port: proxy.port });
  assert.deepEqual(await stopServe(ctx, { cwd: f.root }), { stopped: true, proxyStopped: true });
  assert.deepEqual(calls, ['register', 'register', 'unregister']);
  assert.equal(existsSync(f.record), false);
  assert.equal(existsSync(proxyRecordPath(f.project.root, 'feat/s8-serve')), false);
});

test('S13 legacy retirement kills only owned serve processes, removes their records, and closes just the matching serve tab', async (t) => {
  const f = fixture('feat/s13-legacy');
  t.after(() => f.project.store.close());
  const ownedPid = 43_210;
  const foreignPid = 999_999; // never confirmed by `ownsProcess`; must never be signalled
  mkdirSync(join(f.project.root, '.maestro', 'runs', 'serve'), { recursive: true });
  writeFileSync(f.record, JSON.stringify({ port: 1, pid: ownedPid, started_at: Date.now(), root: f.root }));
  writeFileSync(proxyRecordPath(f.project.root, 'feat/s13-legacy'), JSON.stringify({ port: 2, pid: foreignPid, started_at: Date.now(), root: f.root, target: 'http://127.0.0.1:5173', slug: 'demo' }));

  const killed: number[] = [];
  const closed: string[] = [];
  const result = await retireLegacyServeState({
    stateDir: tempDir('maestro-serve-host-legacy-'), entry: '/repo/src/cli/main.ts',
    spawn: async () => ({ pid: ownedPid }), kill: async (pid) => { killed.push(pid); }, isAlive: () => true,
    ownsProcess: (pid: number) => pid === ownedPid, fetchHealth: async () => ({ pid: ownedPid }),
    clock: { now: () => 1, sleep: async () => undefined }, root: f.root,
    processes: [{ pid: ownedPid, kind: '_serve' }, { pid: foreignPid, kind: '_proxy' }],
    closeServeTab: async (root) => { closed.push(root); },
  });
  assert.deepEqual(killed, [ownedPid]);
  assert.deepEqual(result, { retired: 1, tabClosed: true });
  assert.deepEqual(closed, [f.root]);
  assert.equal(existsSync(f.record), false);
  assert.equal(existsSync(proxyRecordPath(f.project.root, 'feat/s13-legacy')), false);
});

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return alive(pid); }
}

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, lifecycle: Promise<unknown>, message: () => string): Promise<T> {
  let settled = false;
  const deadline = Date.now() + LIFECYCLE_WAIT_MS;
  lifecycle.then(() => { settled = true; }, () => { settled = true; });
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (settled) {
      const afterSettle = await fn();
      if (afterSettle) return afterSettle;
      assert.fail(message());
    }
    if (Date.now() > deadline) assert.fail(`condition not met within ${LIFECYCLE_WAIT_MS}ms: ${message()}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

type ChildResult = { code: number | null; signal: NodeJS.Signals | null };
type ForegroundChild = { child: ChildProcess; exit: Promise<ChildResult>; stdout: () => string; stderr: () => string };

async function boundedExit(child: ChildProcess, timeoutMs = LIFECYCLE_WAIT_MS): Promise<number | null> {
  const exit = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const timedOut = Symbol('timed out');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    exit,
    new Promise<typeof timedOut>((resolve) => { timer = setTimeout(() => resolve(timedOut), timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
  if (result === timedOut) {
    child.kill('SIGKILL');
    await exit;
    assert.fail(`CLI child did not exit within ${timeoutMs}ms; SIGKILL sent`);
  }
  return result;
}

function foregroundChild(f: ReturnType<typeof fixture>, cwd = f.root, args = ['serve', '--foreground']): ForegroundChild {
  const child = spawn(process.execPath, [MAIN_FILE, ...args, ...(args.at(-1) === '--foreground' ? [f.root] : [])], {
    cwd, env: f.ctx.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const exit = new Promise<ChildResult>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, exit, stdout: () => stdout, stderr: () => stderr };
}

async function foregroundRecord(f: ReturnType<typeof fixture>, child: ForegroundChild): Promise<ServeRecord> {
  return until(async () => {
    if (existsSync(f.record)) {
      const record = JSON.parse(readFileSync(f.record, 'utf8')) as ServeRecord;
      try {
        const response = await fetch(`http://127.0.0.1:${record.port}/__maestro`);
        if (response.ok) return record;
      } catch { /* The record may be written before the listener is ready. */ }
    }
    return false;
  }, child.exit, () => `foreground CLI exited before writing a healthy record: ${child.stderr()}`);
}

async function terminateChild(child: ForegroundChild, signal: NodeJS.Signals = 'SIGTERM'): Promise<ChildResult> {
  if (child.child.exitCode === null && child.child.signalCode === null) child.child.kill(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([child.exit, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), LIFECYCLE_WAIT_MS); })]);
  if (timer) clearTimeout(timer);
  if (!result) {
    child.child.kill('SIGKILL');
    return await child.exit;
  }
  return result;
}

async function waitForText(child: ForegroundChild, text: string): Promise<void> {
  await until(() => child.stdout().includes(text) ? true : false, child.exit,
    () => `foreground CLI exited before writing ${text}: ${child.stderr()}`);
}

test('foreground serve writes its shared record and health endpoint reports its pid', async (t) => {
  const f = fixture('feat/foreground-record');
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const record = await foregroundRecord(f, child);
  assert.equal(record.pid, child.child.pid);
  assert.equal(record.root, f.root);
  assert.equal(record.build, readBuildStamp());
  const response = await fetch(`http://127.0.0.1:${record.port}/__maestro`);
  assert.deepEqual(await response.json(), { ok: true, root: f.root, pid: child.child.pid });
});

test('foreground serve exits promptly on SIGTERM with an open SSE connection', async (t) => {
  const f = fixture('feat/foreground-sse-stop');
  const child = foregroundChild(f);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  t.after(async () => {
    await reader?.cancel().catch(() => undefined);
    await terminateChild(child);
    await stopServe(f.ctx, { cwd: f.root });
    f.project.store.close();
  });

  const record = await foregroundRecord(f, child);
  const response = await fetch(`http://127.0.0.1:${record.port}/events`);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  reader = response.body!.getReader();
  await reader.read();

  child.child.kill('SIGTERM');
  assert.equal(await boundedExit(child.child), 0);
});

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
  test(`foreground serve removes its record and exits on ${signal}`, async (t) => {
    const f = fixture(`feat/foreground-${signal.toLowerCase()}`);
    const child = foregroundChild(f);
    t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
    await foregroundRecord(f, child);
    const result = await terminateChild(child, signal);
    assert.equal(result.code, 0, child.stderr());
    assert.equal(existsSync(f.record), false);
  });
}

test('foreground owner handles three back-to-back SIGHUPs', async (t) => {
  const f = fixture('feat/foreground-repeat-hup');
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await foregroundRecord(f, child);

  child.child.kill('SIGHUP');
  child.child.kill('SIGHUP');
  child.child.kill('SIGHUP');
  const code = await boundedExit(child.child);
  assert.equal(code, 0, child.stderr());
  assert.equal(existsSync(f.record), false);
  assert.match(child.stdout(), /stopped/);
});

test('foreground cleanup completes when stdout closes before the stopped line', async (t) => {
  const f = fixture('feat/foreground-closed-stdout');
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await foregroundRecord(f, child);

  child.child.stdout?.destroy();
  child.child.kill('SIGTERM');
  const code = await boundedExit(child.child);
  assert.equal(code, 0, child.stderr());
  assert.equal(existsSync(f.record), false);
});

test('foreground serve adopts a healthy recorded server without replacing its record or listener', async (t) => {
  const f = fixture('feat/foreground-adopt');
  const server = await serve(f.ctx, { cwd: f.root });
  const original = readFileSync(f.record, 'utf8');
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await waitForText(child, server.url);
  assert.equal(child.child.exitCode, null);
  assert.equal(readFileSync(f.record, 'utf8'), original);
  assert.deepEqual(await (await fetch(`${server.url}/__maestro`)).json(), { ok: true, root: f.root, pid: server.pid });
});

test('signal while adopted stops the adopted server and removes its record', async (t) => {
  const f = fixture('feat/foreground-adopt-stop');
  const server = await serve(f.ctx, { cwd: f.root });
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await waitForText(child, server.url);
  const result = await terminateChild(child, 'SIGHUP');
  assert.equal(result.code, 0, child.stderr());
  assert.equal(running(server.pid), false);
  assert.equal(existsSync(f.record), false);
});

test('adopted foreground handles SIGHUP delivered as soon as its URL appears', async (t) => {
  const f = fixture('feat/foreground-adopt-url-signal');
  const server = await serve(f.ctx, { cwd: f.root });
  const child = foregroundChild(f);
  let signalled = false;
  child.child.stdout!.on('data', (chunk: Buffer) => {
    if (!signalled && chunk.toString().includes(server.url)) {
      signalled = true;
      child.child.kill('SIGHUP');
    }
  });
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const result = await until(() => child.child.exitCode !== null || child.child.signalCode !== null ? child.exit : false,
    child.exit, () => 'adopter did not exit after SIGHUP');
  assert.equal(signalled, true, 'foreground CLI did not print its URL');
  assert.equal(result.code, 0, `foreground CLI exited from ${result.signal ?? 'unknown'}: ${child.stderr()}`);
  assert.equal(running(server.pid), false);
  assert.equal(existsSync(f.record), false);
});

test('adopted foreground waiter handles three back-to-back SIGHUPs', async (t) => {
  const f = fixture('feat/foreground-adopt-repeat-hup');
  const server = await serve(f.ctx, { cwd: f.root });
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await waitForText(child, server.url);

  child.child.kill('SIGHUP');
  child.child.kill('SIGHUP');
  child.child.kill('SIGHUP');
  const code = await boundedExit(child.child);
  assert.equal(code, 0, child.stderr());
  assert.equal(running(server.pid), false);
  assert.equal(existsSync(f.record), false);
  assert.match(child.stdout(), /stopped/);
});

test('signal while adopted preserves a replacement record but stops the adopted pid', async (t) => {
  const f = fixture('feat/foreground-adopt-replacement');
  const server = await serve(f.ctx, { cwd: f.root });
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await waitForText(child, server.url);
  const replacement = { ...JSON.parse(readFileSync(f.record, 'utf8')), pid: process.pid, started_at: Date.now() };
  writeFileSync(f.record, JSON.stringify(replacement));
  const result = await terminateChild(child, 'SIGTERM');
  assert.equal(result.code, 0, child.stderr());
  assert.equal(running(server.pid), false);
  assert.deepEqual(JSON.parse(readFileSync(f.record, 'utf8')), replacement);
});

test('adopted server exit leaves a replacement record and reports the exit', async (t) => {
  const f = fixture('feat/foreground-adopt-exited');
  const server = await serve(f.ctx, { cwd: f.root });
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await waitForText(child, server.url);
  const replacement = { ...JSON.parse(readFileSync(f.record, 'utf8')), pid: process.pid, started_at: Date.now() };
  process.kill(server.pid, 'SIGTERM');
  writeFileSync(f.record, JSON.stringify(replacement));
  const result = await until(() => child.child.exitCode !== null || child.child.signalCode !== null ? child.exit : false,
    child.exit, () => 'adopter did not exit after its server died');
  assert.equal(result.code, 0);
  assert.match(child.stdout(), /adopted server exited/);
  assert.deepEqual(JSON.parse(readFileSync(f.record, 'utf8')), replacement);
});

test('foreground serve is rejected in the main checkout', async (t) => {
  const f = fixture('feat/foreground-usage');
  const run = async (cwd: string, args: string[]): Promise<{ code: number | null; stderr: string }> => {
    const child = spawn(process.execPath, [MAIN_FILE, 'serve', ...args], { cwd, env: f.ctx.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    return { code: await boundedExit(child), stderr };
  };
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const main = await run(f.project.root, ['--foreground']);
  assert.equal(main.code, 2);
  assert.match(main.stderr, /maestro serve runs in a worktree, not the main checkout/);
});

test('foreground serve rejects incompatible flags and extra positional arguments', async (t) => {
  const f = fixture('feat/foreground-usage-combinations');
  const cases: Array<[string, string[]]> = [
    ['--stop', ['--foreground', '--stop']],
    ['--proxy', ['--foreground', '--proxy']],
    ['--json', ['--foreground', '--json']],
    ['an extra positional', ['--foreground', f.root, 'extra']],
  ];
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  for (const [name, args] of cases) {
    await t.test(name, async () => {
      const child = spawn(process.execPath, [MAIN_FILE, 'serve', ...args], { cwd: f.root, env: f.ctx.env, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      const result = await boundedExit(child);
      assert.equal(result, 2);
      assert.doesNotMatch(stderr, /unknown|unrecognized/i);
    });
  }
});

test('serve reuses a healthy foreground child', async (t) => {
  const f = fixture('feat/foreground-reuse');
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const record = await foregroundRecord(f, child);
  assert.deepEqual(await serve(f.ctx, { cwd: f.root }), { url: `http://127.0.0.1:${record.port}`, port: record.port, pid: record.pid, started: false });
});

test('stopServe signals and removes a foreground child', async (t) => {
  const f = fixture('feat/foreground-stop');
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const record = await foregroundRecord(f, child);
  assert.deepEqual(await stopServe(f.ctx, { cwd: f.root }), { stopped: true, proxyStopped: false });
  assert.equal(existsSync(f.record), false);
  const exit = await child.exit;
  assert.equal(exit.code, 0);
  assert.equal(alive(record.pid), false);
});

test('stale build stops a foreground child and replaces its record on the same port', async (t) => {
  const f = fixture('feat/foreground-build-replace');
  const child = foregroundChild(f);
  t.after(async () => { await terminateChild(child); await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const old = await foregroundRecord(f, child);
  const replacement = await serve(f.ctx, { cwd: f.root, build: 'foreground-replacement-build' });
  await waitForText(child, 'stopped');
  assert.ok(child.stdout().indexOf(replacement.url) < child.stdout().indexOf('stopped'));
  assert.notEqual(replacement.pid, old.pid);
  assert.equal(replacement.port, old.port);
  assert.equal((JSON.parse(readFileSync(f.record, 'utf8')) as ServeRecord).build, 'foreground-replacement-build');
});

test('ps identity matching requires the command, kind, and exact root with spaces', () => {
  const root = '/tmp/project with spaces';
  const line = `/usr/local/bin/node /checkout/src/cli/main.ts _serve ${root} 28123`;
  assert.equal(matchesPsServe(line, root), true);
  assert.equal(matchesPsServe(line.replace('_serve', '_proxy'), root), true);
  assert.equal(matchesPsServe(line, '/tmp/project'), false);
  assert.equal(matchesPsServe(line.replace('main.ts', 'other.ts'), root), false);
  assert.equal(matchesPsServe(line.replace('_serve', 'serve'), root), false);
  assert.equal(matchesPsServe(line.replace('28123', 'suffix 28123'), root), false);
});

test('foreground serve process identity has no port argument', () => {
  const root = '/tmp/project with spaces';
  assert.equal(matchesPsServe(`/usr/local/bin/node /checkout/src/cli/main.ts serve --foreground ${root}`, root), true);
});

test('S30 daemon matcher stops its recorded process before a replacement binds and records', async (t) => {
  const lifecycle = await import('../../src/serve/lifecycle.ts') as any;
  assert.equal(typeof lifecycle.ownsProcess, 'function');
  assert.equal(typeof lifecycle.stopStale, 'function');
  const stateDir = tempDir('maestro-daemon-state-');
  const foreign = createServer();
  await new Promise<void>(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const address = foreign.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>(resolve => foreign.close(() => resolve()));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '_mcp-daemon', stateDir, String(port)], { stdio: 'ignore' });
  t.after(() => { if (child.pid) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* exited */ } } });
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  assert.ok(child.pid);
  const record = { pid: child.pid, root: stateDir, port, started_at: Date.now() };
  const matcher = (line: string) => line.includes(`_mcp-daemon ${stateDir} ${port}`);
  assert.equal(lifecycle.ownsProcess(record, matcher), true);
  await lifecycle.stopStale(record, Date.now() + 2_000, matcher);
  assert.equal(lifecycle.ownsProcess(record, matcher), false);
  const replacement = createServer();
  await new Promise<void>(resolve => replacement.listen(port, '127.0.0.1', resolve));
  t.after(() => replacement.close());
  const newRecord = { ...record, pid: process.pid };
  writeFileSync(join(stateDir, 'mcp-daemon.json'), JSON.stringify(newRecord));
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'mcp-daemon.json'), 'utf8')).pid, process.pid);
  assert.equal(matchesPsServe(`/usr/bin/node /checkout/src/cli/main.ts _serve /checkout ${port}`, '/checkout'), true);
  assert.equal(matchesPsServe(`/usr/bin/node /checkout/src/cli/main.ts _proxy /checkout ${port}`, '/checkout'), true);
  assert.equal(matchesPsServe(`/usr/bin/node /checkout/src/cli/main.ts _mcp-daemon ${stateDir} ${port}`, stateDir), false);
});

test('replacing a stalled serve leaves no orphan', async (t) => {
  const f = fixture('feat/serve-stalled-replace');
  const pids: number[] = [];
  t.after(async () => {
    for (const pid of pids) { try { process.kill(pid, 'SIGCONT'); process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ } }
    await stopServe(f.ctx, { cwd: f.root });
    f.project.store.close();
  });
  const first = await serve(f.ctx, { cwd: f.root });
  pids.push(first.pid);
  process.kill(first.pid, 'SIGSTOP');
  const resume = setTimeout(() => { try { process.kill(first.pid, 'SIGCONT'); } catch { /* Already exited. */ } }, 1300);
  t.after(() => clearTimeout(resume));
  const second = await serve(f.ctx, { cwd: f.root });
  pids.push(second.pid);
  assert.notEqual(second.pid, first.pid);
  await stopServe(f.ctx, { cwd: f.root });
  for (let i = 0; i < 30 && pids.some(alive); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(pids.some(alive), false, `serve children remain: ${pids.filter(alive)}`);
});

test('a matching root on another pid does not validate a record', async (t) => {
  const f = fixture('feat/serve-wrong-pid');
  const first = await serve(f.ctx, { cwd: f.root });
  t.after(async () => {
    try { process.kill(first.pid, 'SIGKILL'); } catch { /* Already exited. */ }
    await stopServe(f.ctx, { cwd: f.root });
    f.project.store.close();
  });
  writeFileSync(f.record, JSON.stringify({ port: first.port, pid: process.pid, started_at: Date.now(), root: f.root }));
  await assert.rejects(serve({ ...f.ctx, self: [process.execPath, '-e', 'process.exit(1)'] }, { cwd: f.root, waitMs: 2000 }), UsageError);
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === process.pid && signal === 'SIGTERM') return true;
    return originalKill(pid, signal);
  }) as typeof process.kill;
  try { assert.deepEqual(await stopServe(f.ctx, { cwd: f.root }), { stopped: false, proxyStopped: false }); }
  finally { process.kill = originalKill; }
  assert.equal(alive(first.pid), true);
});

test('stopServe stops a stalled recorded server', async (t) => {
  const f = fixture('feat/serve-stalled-stop');
  const first = await serve(f.ctx, { cwd: f.root });
  t.after(async () => {
    try { process.kill(first.pid, 'SIGCONT'); process.kill(first.pid, 'SIGKILL'); } catch { /* Already exited. */ }
    f.project.store.close();
  });
  process.kill(first.pid, 'SIGSTOP');
  assert.deepEqual(await stopServe(f.ctx, { cwd: f.root }), { stopped: true, proxyStopped: false });
  process.kill(first.pid, 'SIGCONT');
  for (let i = 0; i < 30 && alive(first.pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(first.pid), false);
});

test('an alive pid with no matching health response is replaced', async (t) => {
  const f = fixture('feat/serve-foreign');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const stale: ServeRecord = { port: 1, pid: process.pid, started_at: Date.now(), root: f.root };
  const { mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  mkdirSync(dirname(f.record), { recursive: true });
  writeFileSync(f.record, JSON.stringify(stale));
  const result = await serve(f.ctx, { cwd: f.root });
  assert.equal(result.started, true);
  assert.notEqual(result.pid, process.pid);
  assert.equal(JSON.parse(readFileSync(f.record, 'utf8')).pid, result.pid);
});

test('serve from main gets its own port, serves landing, reuses and stops its record', async (t) => {
  const f = fixture('feat/serve-main');
  const branch = execFileSync('git', ['-C', f.project.root, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  const path = recordPath(f.project.root, branch);
  t.after(async () => {
    try {
      try { await stopServe(f.ctx, { cwd: f.project.root }); }
      finally { await stopServe(f.ctx, { cwd: f.root }); }
    } finally { f.project.store.close(); }
  });
  const worktree = await serve(f.ctx, { cwd: f.root });
  const first = await serve(f.ctx, { cwd: f.project.root });
  assert.equal(first.started, true);
  assert.notEqual(first.port, worktree.port);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).root, f.project.root);
  const landing = await fetch(`${first.url}/`);
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /All docs/);
  assert.deepEqual(await serve(f.ctx, { cwd: f.project.root }), { ...first, started: false });
  assert.deepEqual(await stopServe(f.ctx, { cwd: f.project.root }), { stopped: true, proxyStopped: false });
  assert.equal(existsSync(path), false);
  assert.deepEqual(await stopServe(f.ctx, { cwd: f.root }), { stopped: true, proxyStopped: false });
});

test('serve from main uses configured maestro port', async (t) => {
  const f = fixture('feat/serve-main-configured', `${CONFIG}\nservices:\n  maestro: 47831\n`);
  t.after(async () => { await stopServe(f.ctx, { cwd: f.project.root }); f.project.store.close(); });
  const started = await serve(f.ctx, { cwd: f.project.root });
  assert.equal(started.port, 47831);
});

test('detached serve lists configured repo docs', async (t) => {
  const f = fixture('feat/serve-repo-docs', `${CONFIG}\ndocs_paths: ["docs/**"]\n`);
  mkdirSync(join(f.root, 'docs'));
  writeFileSync(join(f.root, 'docs', 'guide.md'), '# Guide\n');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const started = await serve(f.ctx, { cwd: f.root });
  const index = await fetch(`${started.url}/docs/`);
  assert.equal(index.status, 200);
  const body = await index.text();
  assert.match(body, /Repo docs/);
  assert.match(body, /docs-repo\/docs\/guide\.md/);
});

test('detached HEAD uses its short sha for the serve record', async (t) => {
  const f = fixture('feat/serve-detached');
  execFileSync('git', ['-C', f.root, 'checkout', '--detach', '-q']);
  const short = execFileSync('git', ['-C', f.root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const result = await serve(f.ctx, { cwd: f.root });
  assert.equal(result.started, true);
  assert.equal(existsSync(recordPath(f.project.root, short)), true);
});

test('a child that exits before health responds reports its log', async (t) => {
  const f = fixture('feat/serve-exits');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const ctx = { ...f.ctx, self: [process.execPath, '-e', 'console.error("deliberate startup failure"); process.exit(1)'] };
  await assert.rejects(serve(ctx, { cwd: f.root, waitMs: 2000 }),
    (error: unknown) => error instanceof UsageError && error.message.startsWith(`server did not start; see ${f.record.replace(/\.json$/, '.log')}`) && error.message.includes('deliberate startup failure'));
});

test('stop removes a foreign record without signalling its pid', async (t) => {
  const f = fixture('feat/serve-stop-foreign');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const { mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  mkdirSync(dirname(f.record), { recursive: true });
  writeFileSync(f.record, JSON.stringify({ port: 1, pid: process.pid, started_at: Date.now(), root: f.root }));
  assert.deepEqual(await stopServe(f.ctx, { cwd: f.root }), { stopped: false, proxyStopped: false });
  assert.equal(existsSync(f.record), false);
});

for (const mode of ['branch', 'cwd'] as const) {
  test(`stop by ${mode} terminates a confirmed server after its worktree is removed`, async (t) => {
    const branch = `feat/serve-removed-${mode}`;
    const f = fixture(branch);
    const started = await serve(f.ctx, { cwd: f.root });
    t.after(() => {
      try { process.kill(started.pid, 'SIGTERM'); } catch { /* Already stopped. */ }
      f.project.store.close();
    });
    execFileSync('git', ['-C', f.project.root, 'worktree', 'remove', '--force', f.root]);
    assert.equal(existsSync(f.root), false);
    assert.deepEqual(await stopServe(f.ctx, mode === 'branch' ? { branch } : { cwd: f.root }), { stopped: true, proxyStopped: false });
    assert.equal(existsSync(f.record), false);
  });
}

test('an invalid negative pid is never signalled even when health matches', async (t) => {
  const f = fixture('feat/serve-invalid-pid');
  t.after(() => f.project.store.close());
  const server = createDocsServer({ root: f.root, env: {} });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  const port = (server.address() as AddressInfo).port;
  mkdirSync(join(f.project.root, '.maestro', 'runs', 'serve'), { recursive: true });
  writeFileSync(f.record, JSON.stringify({ port, pid: -1, started_at: Date.now(), root: f.root }));
  const originalKill = process.kill;
  const signals: number[] = [];
  process.kill = ((pid: number) => { signals.push(pid); return true; }) as typeof process.kill;
  try {
    assert.deepEqual(await stopServe(f.ctx, { cwd: f.root }), { stopped: false, proxyStopped: false });
  } finally { process.kill = originalKill; }
  assert.deepEqual(signals, []);
  assert.equal(existsSync(f.record), false);
});

test('serve discards an invalid record before starting a replacement', async (t) => {
  const f = fixture('feat/serve-invalid-record');
  t.after(() => f.project.store.close());
  mkdirSync(join(f.project.root, '.maestro', 'runs', 'serve'), { recursive: true });
  writeFileSync(f.record, JSON.stringify({ port: 65536, pid: -1, started_at: Date.now(), root: f.root }));
  const ctx = { ...f.ctx, self: [process.execPath, '-e', 'process.exit(1)'] };
  await assert.rejects(serve(ctx, { cwd: f.root, waitMs: 2000 }), UsageError);
  assert.equal(existsSync(f.record), false);
});

function proxyFixture(branch: string) {
  const f = fixture(branch);
  const ctx = { ...f.ctx, cfg: { ...f.ctx.cfg, services: { app: 5173 } }, self: [process.execPath, MAIN_FILE] };
  return { ...f, ctx, proxyRecord: proxyRecordPath(f.project.root, branch) };
}

test('serveProxy spawns _proxy with resolved target and maestro-proxy port, writes proxy record', async (t) => {
  const f = proxyFixture('feat/proxy-start');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const result = await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'checkout' });
  assert.equal(result.started, true);
  const appPort = f.ctx.store.ports.list('feat/proxy-start').find((row) => row.service === 'app')!.port;
  assert.equal(result.target, `http://127.0.0.1:${appPort}/`);
  const record = JSON.parse(readFileSync(f.proxyRecord, 'utf8'));
  assert.equal(record.port, result.port);
  assert.equal(record.root, f.root);
  assert.equal(record.target, result.target);
  assert.equal(record.slug, 'checkout');
});

test('serveProxy reuses a healthy record with the same target', async (t) => {
  const f = proxyFixture('feat/proxy-reuse');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const first = await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'checkout' });
  assert.deepEqual(await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'checkout' }), { ...first, started: false });
});

test('serveProxy replaces a healthy record when only the annotation slug changes', async (t) => {
  const f = proxyFixture('feat/proxy-slug-change');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const first = await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'first-review' });
  assert.equal(first.started, true);
  assert.deepEqual(await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'first-review' }), { ...first, started: false });
  const second = await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'second-review' });
  assert.equal(second.started, true);
  assert.notEqual(second.pid, first.pid);
  assert.equal(JSON.parse(readFileSync(f.proxyRecord, 'utf8')).slug, 'second-review');
  assert.deepEqual(await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'second-review' }), { ...second, started: false });
});

test('findProxy returns only a healthy proxy record for this branch and slug', async (t) => {
  const { findProxy } = await import('../../src/serve/lifecycle.ts');
  const f = proxyFixture('feat/proxy-find');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  assert.equal(await findProxy(f.ctx, { cwd: f.root, slug: 'checkout' }), undefined);
  const live = await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'checkout' });
  assert.deepEqual(await findProxy(f.ctx, { cwd: f.root, slug: 'checkout' }), { url: live.url, port: live.port });
  assert.equal(await findProxy(f.ctx, { cwd: f.root, slug: 'other' }), undefined);
  const record = JSON.parse(readFileSync(f.proxyRecord, 'utf8'));
  writeFileSync(f.proxyRecord, JSON.stringify({ ...record, port: 1 }));
  try { assert.equal(await findProxy(f.ctx, { cwd: f.root, slug: 'checkout' }), undefined); }
  finally { writeFileSync(f.proxyRecord, JSON.stringify(record)); }
});

test('serveProxy restarts when the target differs', async (t) => {
  const f = proxyFixture('feat/proxy-target-change');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const first = await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'checkout' });
  const second = await serveProxy(f.ctx, { cwd: f.root, target: 'http://localhost:4321/', slug: 'checkout' });
  assert.equal(second.started, true);
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.target, 'http://localhost:4321/');
});

test('serveProxy refuses main checkout and non-localhost targets before spawning', async (t) => {
  const f = proxyFixture('feat/proxy-refuse');
  t.after(() => f.project.store.close());
  const ctx = { ...f.ctx, self: [process.execPath, '-e', 'process.exit(1)'] };
  await assert.rejects(serveProxy(ctx, { cwd: f.project.root, target: 'app', slug: 'checkout' }), UsageError);
  await assert.rejects(serveProxy(ctx, { cwd: f.root, target: 'https://example.com', slug: 'checkout' }), UsageError);
  assert.equal(existsSync(f.proxyRecord), false);
});

test('stopServe stops both docs server and proxy', async (t) => {
  const f = proxyFixture('feat/proxy-stop-both');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  await serve(f.ctx, { cwd: f.root });
  await serveProxy(f.ctx, { cwd: f.root, target: 'app', slug: 'checkout' });
  const stopped = await stopServe(f.ctx, { cwd: f.root });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.proxyStopped, true);
  assert.equal(existsSync(f.record), false);
  assert.equal(existsSync(f.proxyRecord), false);
});

/** A CLI entry that starts like a cold `maestro` on a loaded machine: it waits before running the real `main`. Its path ends in `src/cli/main.ts` so `stopServe` still owns the process. */
function slowEntry(dir: string, delayMs: number): string {
  const entry = join(dir, 'slow-cli', 'src', 'cli', 'main.ts');
  mkdirSync(join(entry, '..'), { recursive: true });
  writeFileSync(entry, [
    `await new Promise((resolve) => setTimeout(resolve, ${delayMs}));`,
    `const { main } = await import(${JSON.stringify(new URL('../../src/cli/main.ts', import.meta.url).href)});`,
    `const env = Object.fromEntries(Object.entries(process.env).filter((e) => e[1] !== undefined));`,
    `process.exitCode = await main(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, env, cwd: process.cwd() });`,
  ].join('\n'));
  return entry;
}

test('serve and serveProxy wait past five seconds by default for a server that starts slowly under load', async (t) => {
  const f = proxyFixture('feat/serve-slow-start');
  const ctx = { ...f.ctx, self: [process.execPath, slowEntry(f.project.root, 6000)] };
  t.after(async () => { await stopServe(ctx, { cwd: f.root }); f.project.store.close(); });
  const [docs, proxy] = await Promise.all([serve(ctx, { cwd: f.root }), serveProxy(ctx, { cwd: f.root, target: 'app', slug: 'checkout' })]);
  assert.equal(docs.started, true);
  assert.equal(proxy.started, true);
});

test('serve reclaims a fresh startup lock whose owner process has exited', async (t) => {
  const f = fixture('feat/serve-dead-lock');
  t.after(async () => { await stopServe(f.ctx, { cwd: f.root }); f.project.store.close(); });
  const dead = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => dead.once('exit', resolve));
  mkdirSync(join(f.record, '..'), { recursive: true });
  writeFileSync(f.record + '.lock', String(dead.pid));
  // The default startup wait gives the cold CLI child room under load and is shorter than the stale-lock age, so a start proves the dead owner's lock was reclaimed.
  const started = await serve(f.ctx, { cwd: f.root });
  assert.equal(started.started, true);
  assert.equal(existsSync(f.record + '.lock'), false);
});

/** A `_serve` stand-in whose health check answers only after `delayMs`, or never when `delayMs` is undefined. */
function slowHealthEntry(dir: string, delayMs: number | undefined): string {
  const entry = join(dir, 'slow-health', 'src', 'cli', 'main.ts');
  mkdirSync(join(entry, '..'), { recursive: true });
  writeFileSync(entry, [
    `import { createServer } from 'node:http';`,
    `const [, root, port] = process.argv.slice(2);`,
    `createServer((req, res) => {`,
    delayMs === undefined ? `  req.resume();` : `  setTimeout(() => res.end(JSON.stringify({ ok: true, root, pid: process.pid })), ${delayMs});`,
    `}).listen(Number(port), '127.0.0.1');`,
  ].join('\n'));
  return entry;
}

test('serve accepts its own child when the health check answers slower than a reuse probe allows', async (t) => {
  const f = fixture('feat/serve-slow-health');
  const ctx = { ...f.ctx, self: [process.execPath, slowHealthEntry(f.project.root, 1500)] };
  t.after(async () => { await stopServe(ctx, { cwd: f.root }); f.project.store.close(); });
  const started = await serve(ctx, { cwd: f.root, waitMs: 10_000 });
  assert.equal(started.started, true);
});

test('a child that never answers its health check times out naming its running pid and the last failure', async (t) => {
  const f = fixture('feat/serve-silent');
  const ctx = { ...f.ctx, self: [process.execPath, slowHealthEntry(f.project.root, undefined)] };
  t.after(async () => { await stopServe(ctx, { cwd: f.root }); f.project.store.close(); });
  await assert.rejects(serve(ctx, { cwd: f.root, waitMs: 2000 }), (error: unknown) => error instanceof UsageError &&
    error.message.startsWith(`server did not start; see ${f.record.replace(/\.json$/, '.log')}`) &&
    /no healthy answer within 2000ms from pid \d+, still running; last check: TimeoutError/.test(error.message));
});
