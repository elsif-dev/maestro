import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { UsageError } from '../../src/dispatch/launch.ts';
import { MuxUnavailable } from '../../src/mux/mux.ts';
import type { ServeHostClient, ServeHostContext, ServeHostRegistration } from '../../src/serve/host.ts';
import { createServeHost } from '../../src/serve/host.ts';
import { netProbe } from '../../src/ports/probe.ts';
import { findProxy, matchesPsServe, proxyRecordPath, recordPath, serve, serveForeground, serveProxy, stopServe } from '../../src/serve/lifecycle.ts';
import { ensureServeHost, retireLegacyServeState, serveHostDefaults } from '../../src/serve/host-lifecycle.ts';
import { CONFIG, commitInit, makeProject } from '../helpers/project.ts';
import { tempDir } from '../helpers/tmp.ts';
import { fakeBin } from '../helpers/fake-bin.ts';

test('fixture-only serve host setting refuses startup before spawning a child', async () => {
  const options = serveHostDefaults({ HOME: tempDir('maestro-no-detached-host-'), MAESTRO_SERVE_HOST_PORT: 'disabled' });
  assert.equal(options.port, 0);
  assert.equal(serveHostDefaults({ HOME: options.stateDir, MAESTRO_SERVE_HOST_PORT: '12345' }).port, 12345);
  await assert.rejects(options.spawn(options.entry, ['_serve-host', options.stateDir, '47991']), /serve host is disabled/);
  let spawned = false;
  await assert.rejects(ensureServeHost({ ...options,
    spawn: async () => { spawned = true; throw new Error('detached host spawned'); },
    fetchHealth: async () => { throw new Error('no host'); },
  }), /serve host is disabled/);
  assert.equal(spawned, false);
});

function fixture(branch: string, config = CONFIG) {
  const project = makeProject(config);
  commitInit(project.root);
  const root = join(project.root, 'linked');
  execFileSync('git', ['-C', project.root, 'worktree', 'add', '-qb', branch, root]);
  const ctx = project.ctx({ self: ['/maestro-test-no-serve-child'], ports: netProbe });
  return { project, root, ctx, branch, record: recordPath(project.root, branch) };
}

async function hosted(t: TestContext, f: ReturnType<typeof fixture>) {
  const host = await createServeHost({ stateDir: tempDir('maestro-lifecycle-host-'), port: 0,
    clock: { now: Date.now, sleep: async () => undefined } });
  t.after(async () => { await host.close(); f.project.store.close(); });
  return { ...f.ctx, serveHost: host };
}

test('serve registers once, reuses the route, and stop unregisters it', async (t) => {
  const f = fixture('feat/serve-once');
  const ctx = await hosted(t, f);
  const first = await serve(ctx, { cwd: f.root });
  assert.equal(first.started, true);
  assert.equal(first.url, `http://127.0.0.1:${first.port}`);
  assert.deepEqual(await serve(ctx, { cwd: f.root }), { ...first, started: false });
  assert.deepEqual((await ctx.serveHost.registrations()).map((item) => item.root), [f.root]);
  assert.equal(existsSync(f.record), false);
  assert.deepEqual(await stopServe(ctx, { cwd: f.root }), { stopped: true, proxyStopped: false });
  assert.deepEqual(await ctx.serveHost.registrations(), []);
});

test('main checkout asks the shared host to choose the docs port', async (t) => {
  const f = fixture('feat/serve-main-ephemeral');
  const mainPort = 43219;
  let requested: ServeHostRegistration | undefined;
  const host: ServeHostClient = {
    register: async (item) => {
      requested = item;
      return { url: `http://127.0.0.1:${mainPort}`, port: mainPort, pid: 73, started: true };
    },
    unregister: async () => ({ stopped: true, proxyStopped: false }),
    registrations: async () => [],
  };
  t.after(() => f.project.store.close());
  const result = await serve({ ...f.ctx, serveHost: host }, { cwd: f.project.root });
  assert.equal(requested?.docsPort, 0);
  assert.equal(result.port, mainPort);
  assert.equal(result.url, `http://127.0.0.1:${mainPort}`);
});

test('stop of an unregistered worktree leaves other registrations to the host and never starts it (#342)', async (t) => {
  const f = fixture('feat/serve-unregistered');
  t.after(() => f.project.store.close());
  const home = tempDir('maestro-stop-unregistered-');
  const env = { ...f.ctx.env, HOME: home, MAESTRO_SERVE_HOST_PORT: 'disabled' };
  delete (env as Record<string, string | undefined>).XDG_STATE_HOME;
  const stateDir = serveHostDefaults(env).stateDir;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'serve-host-registry.json'), JSON.stringify({ version: 1,
    registrations: [{ root: '/elsewhere/other-worktree', main: '/elsewhere', branch: 'feat/other', docsPort: 1 }] }));
  assert.deepEqual(await stopServe({ ...f.ctx, env, serveHost: undefined }, { cwd: f.root }), { stopped: false, proxyStopped: false });
});

test('stop resolves an empty git toplevel to the given cwd, never the process cwd (#373)', async (t) => {
  const f = fixture('feat/serve-empty-toplevel');
  t.after(() => f.project.store.close());
  const bin = tempDir('maestro-empty-toplevel-bin-');
  fakeBin(bin, 'git');
  const stateHome = tempDir('maestro-empty-toplevel-state-');
  const env = { ...f.ctx.env, PATH: `${bin}:${process.env.PATH ?? ''}`, XDG_STATE_HOME: stateHome, MAESTRO_SERVE_HOST_PORT: 'disabled' };
  const stateDir = serveHostDefaults(env).stateDir;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'serve-host-registry.json'), JSON.stringify({ version: 1,
    registrations: [{ root: realpathSync(process.cwd()), main: '/elsewhere', branch: 'feat/live', docsPort: 1 }] }));
  assert.deepEqual(await stopServe({ ...f.ctx, env, serveHost: undefined }, { cwd: f.root }), { stopped: false, proxyStopped: false });
});

test('concurrent serve calls converge on one registration', async (t) => {
  const f = fixture('feat/serve-race');
  const ctx = await hosted(t, f);
  const results = await Promise.all([serve(ctx, { cwd: f.root }), serve(ctx, { cwd: f.root })]);
  assert.equal(results.filter((result) => result.started).length, 1);
  assert.equal(results[0]!.pid, results[1]!.pid);
  assert.equal((await ctx.serveHost.registrations()).length, 1);
});

test('S8 detached serve and proxy registration/lookup go through the shared host without child processes', async (t) => {
  const f = fixture('feat/s8-serve');
  const registrations = new Map<string, ServeHostRegistration>();
  const calls: string[] = [];
  const host: ServeHostClient = {
    register: async (item) => {
      calls.push('register');
      const started = JSON.stringify(registrations.get(item.root)) !== JSON.stringify(item);
      registrations.set(item.root, item);
      return { url: `http://127.0.0.1:${item.docsPort}`, port: item.docsPort, pid: 53, started,
        ...(item.proxy ? { target: item.proxy.target } : {}) };
    },
    unregister: async (root) => {
      calls.push('unregister'); const item = registrations.get(root); registrations.delete(root);
      return { stopped: !!item, proxyStopped: !!item?.proxy };
    },
    registrations: async () => [...registrations.values()],
  };
  const ctx: typeof f.ctx & ServeHostContext = { ...f.ctx, serveHost: host };
  t.after(() => f.project.store.close());
  const docs = await serve(ctx, { cwd: f.root });
  assert.deepEqual(docs, { url: `http://127.0.0.1:${docs.port}`, port: docs.port, pid: 53, started: true });
  const proxy = await serveProxy(ctx, { cwd: f.root, target: 'http://127.0.0.1:5173/', slug: 'checkout' });
  assert.deepEqual(proxy, { url: `http://127.0.0.1:${proxy.port}`, port: proxy.port, pid: 53, started: true, target: proxy.target });
  assert.deepEqual(await findProxy(ctx, { cwd: f.root, slug: 'checkout' }), { url: proxy.url, port: proxy.port });
  assert.equal(await findProxy(ctx, { cwd: f.root, slug: 'other' }), undefined);
  assert.deepEqual(await stopServe(ctx, { cwd: f.root }), { stopped: true, proxyStopped: true });
  assert.deepEqual(calls, ['register', 'register', 'unregister']);
  assert.equal(existsSync(f.record), false);
  assert.equal(existsSync(proxyRecordPath(f.project.root, f.branch)), false);
});

test('S13 legacy retirement kills only owned processes, removes matching records, and closes the matching tab', async (t) => {
  const f = fixture('feat/s13-legacy');
  t.after(() => f.project.store.close());
  const ownedPid = 43_210, foreignPid = 999_999;
  mkdirSync(join(f.project.root, '.maestro', 'runs', 'serve'), { recursive: true });
  writeFileSync(f.record, JSON.stringify({ port: 1, pid: ownedPid, started_at: Date.now(), root: f.root }));
  writeFileSync(proxyRecordPath(f.project.root, f.branch), JSON.stringify({ port: 2, pid: foreignPid, started_at: Date.now(), root: f.root }));
  const killed: number[] = [], closed: string[] = [];
  const result = await retireLegacyServeState({
    stateDir: tempDir('maestro-serve-host-legacy-'), entry: '/repo/src/cli/main.ts',
    spawn: async () => ({ pid: ownedPid }), kill: async (pid) => { killed.push(pid); }, isAlive: () => true,
    ownsProcess: (pid) => pid === ownedPid, fetchHealth: async () => ({ pid: ownedPid }),
    clock: { now: () => 1, sleep: async () => undefined }, root: f.root,
    processes: [{ pid: ownedPid, kind: '_serve' }, { pid: foreignPid, kind: '_proxy' }],
    closeServeTab: async (root) => { closed.push(root); },
  });
  assert.deepEqual(killed, [ownedPid]);
  assert.deepEqual(result, { retired: 1, tabClosed: true });
  assert.deepEqual(closed, [f.root]);
  assert.equal(existsSync(f.record), false);
  assert.equal(existsSync(proxyRecordPath(f.project.root, f.branch)), false);
});

test('a throwing closeServeTab still removes the matching legacy record', async (t) => {
  const f = fixture('feat/legacy-tab-throws');
  t.after(() => f.project.store.close());
  mkdirSync(join(f.project.root, '.maestro', 'runs', 'serve'), { recursive: true });
  writeFileSync(f.record, JSON.stringify({ port: 1, pid: 999_999, started_at: 1, root: f.root }));
  const result = await retireLegacyServeState({
    stateDir: tempDir('maestro-serve-host-tab-error-'), entry: '/repo/src/cli/main.ts',
    spawn: async () => ({ pid: 1 }), kill: async () => undefined, isAlive: () => false,
    ownsProcess: () => false, fetchHealth: async () => ({ pid: 1 }),
    clock: { now: () => 1, sleep: async () => undefined }, root: f.root,
    processes: [],
    closeServeTab: async () => { throw new Error('mux offline'); },
  });
  assert.equal(existsSync(f.record), false);
  assert.deepEqual(result, { retired: 0, tabClosed: false, tabError: 'mux offline' });
});

test('a failed kill of an owned legacy process aborts before removing its record', async (t) => {
  const f = fixture('feat/legacy-kill-fails');
  t.after(() => f.project.store.close());
  mkdirSync(join(f.project.root, '.maestro', 'runs', 'serve'), { recursive: true });
  writeFileSync(f.record, JSON.stringify({ port: 1, pid: 4242, started_at: 1, root: f.root }));
  let closed = false;
  await assert.rejects(retireLegacyServeState({
    stateDir: tempDir('maestro-serve-host-kill-fails-'), entry: '/repo/src/cli/main.ts',
    spawn: async () => ({ pid: 1 }), kill: async () => { throw new Error('legacy serve pid 4242 did not stop'); },
    isAlive: () => true, ownsProcess: () => true, fetchHealth: async () => ({ pid: 1 }),
    clock: { now: () => 1, sleep: async () => undefined }, root: f.root,
    processes: [{ pid: 4242, kind: '_serve' }],
    closeServeTab: async () => { closed = true; },
  }), /legacy serve pid 4242 did not stop/);
  assert.equal(closed, false);
  assert.equal(existsSync(f.record), true);
});

test('serve still registers when a legacy record\'s stored mux tab cannot be closed', async (t) => {
  const f = fixture('feat/legacy-mux-throws');
  const ctx = await hosted(t, f);
  const root = realpathSync(f.root);
  const main = realpathSync(f.project.root);
  const record = recordPath(main, f.branch);
  mkdirSync(join(main, '.maestro', 'runs', 'serve'), { recursive: true });
  writeFileSync(record, JSON.stringify({ port: 1, pid: 999_999, started_at: 1, root }));
  f.project.store.muxState.set('worktree', root, JSON.stringify({ mux: ctx.mux.name, ref: { workspace: 'w-legacy' } }));
  let lookups = 0;
  ctx.mux = { ...ctx.mux, findTab: async () => { lookups++; throw new MuxUnavailable('offline'); } };
  const result = await serve(ctx, { cwd: f.root });
  assert.equal(lookups, 1);
  assert.equal(result.started, true);
  assert.equal(existsSync(record), false);
  assert.ok((await ctx.serveHost.registrations()).some((item) => item.root === root));
});

test('serve from main uses its own route and configured docs worktree stays isolated', async (t) => {
  const f = fixture('feat/serve-main', `${CONFIG}\ndocs_paths: ["docs/**"]\n`);
  mkdirSync(join(f.root, 'docs'));
  writeFileSync(join(f.root, 'docs', 'guide.md'), '# Guide\n');
  const ctx = await hosted(t, f);
  const worktree = await serve(ctx, { cwd: f.root });
  const main = await serve(ctx, { cwd: f.project.root });
  assert.notEqual(main.port, worktree.port);
  const index = await fetch(`${worktree.url}/docs/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /guide\.md/);
  assert.deepEqual(await serve(ctx, { cwd: f.project.root }), { ...main, started: false });
  assert.deepEqual(await stopServe(ctx, { cwd: f.project.root }), { stopped: true, proxyStopped: false });
  assert.equal((await ctx.serveHost.registrations()).length, 1);
});

for (const mode of ['branch', 'cwd'] as const) {
  test(`detached HEAD registers its short SHA and stop by ${mode} works after removal`, async (t) => {
    const f = fixture(`feat/serve-detached-${mode}`);
    const ctx = await hosted(t, f);
    execFileSync('git', ['-C', f.root, 'checkout', '--detach', '-q']);
    const short = execFileSync('git', ['-C', f.root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    await serve(ctx, { cwd: f.root });
    assert.equal((await ctx.serveHost.registrations())[0]?.branch, short);
    execFileSync('git', ['-C', f.project.root, 'worktree', 'remove', '--force', f.root]);
    assert.equal(existsSync(f.root), false);
    assert.deepEqual(await stopServe(ctx, mode === 'branch' ? { branch: short } : { cwd: f.root }),
      { stopped: true, proxyStopped: false });
    assert.deepEqual(await ctx.serveHost.registrations(), []);
  });
}

test('proxy upsert reuses one host pid and changes slug and target without records', async (t) => {
  const f = fixture('feat/proxy-update');
  const ctx = await hosted(t, f);
  const first = await serveProxy(ctx, { cwd: f.root, target: 'http://127.0.0.1:5173/', slug: 'first' });
  assert.deepEqual(await serveProxy(ctx, { cwd: f.root, target: 'http://127.0.0.1:5173/', slug: 'first' }), { ...first, started: false });
  const second = await serveProxy(ctx, { cwd: f.root, target: 'http://127.0.0.1:4321/', slug: 'second' });
  assert.equal(second.pid, first.pid);
  assert.equal(second.port, first.port);
  assert.equal(second.started, true);
  assert.equal((await ctx.serveHost.registrations())[0]?.proxy?.slug, 'second');
  assert.equal(await findProxy(ctx, { cwd: f.root, slug: 'first' }), undefined);
  assert.deepEqual(await stopServe(ctx, { cwd: f.root }), { stopped: true, proxyStopped: true });
  assert.equal(existsSync(proxyRecordPath(f.project.root, f.branch)), false);
});

test('proxy rejects main checkout and non-local targets before registration', async (t) => {
  const f = fixture('feat/proxy-refuse');
  const ctx = await hosted(t, f);
  await assert.rejects(serveProxy(ctx, { cwd: f.project.root, target: 'http://127.0.0.1:5173/', slug: 'demo' }), UsageError);
  await assert.rejects(serveProxy(ctx, { cwd: f.root, target: 'https://example.com', slug: 'demo' }), UsageError);
  assert.deepEqual(await ctx.serveHost.registrations(), []);
});

test('serve foreground registers, prints URL, and exits without owning a listener', async (t) => {
  const f = fixture('feat/serve-foreground');
  const ctx = await hosted(t, f);
  let output = '';
  await serveForeground(ctx, { cwd: f.root, out: { write: (chunk) => { output += chunk; } } });
  const registration = (await ctx.serveHost.registrations())[0]!;
  assert.equal(output, `http://127.0.0.1:${registration.docsPort}\n`);
  assert.equal(existsSync(f.record), false);
});

test('serve foreground rejects the main checkout', async (t) => {
  const f = fixture('feat/serve-foreground-main');
  const ctx = await hosted(t, f);
  await assert.rejects(serveForeground(ctx, { cwd: f.project.root }), UsageError);
  assert.deepEqual(await ctx.serveHost.registrations(), []);
});

test('legacy process identity requires the exact root and command kind', () => {
  assert.equal(matchesPsServe('/usr/bin/node /repo/src/cli/main.ts _serve /checkout 1234', '/checkout'), true);
  assert.equal(matchesPsServe('/usr/bin/node /repo/src/cli/main.ts _proxy /checkout 1234', '/checkout'), true);
  assert.equal(matchesPsServe('/usr/bin/node /repo/src/cli/main.ts serve --foreground /checkout', '/checkout'), true);
  assert.equal(matchesPsServe('/usr/bin/node /repo/src/cli/main.ts _serve /checkout-other 1234', '/checkout'), false);
  assert.equal(matchesPsServe('/usr/bin/node /repo/src/cli/main.ts _mcp-daemon /checkout 1234', '/checkout'), false);
});
