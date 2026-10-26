import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { MAIN_FILE } from '../../src/cli/context.ts';
import { UsageError } from '../../src/dispatch/launch.ts';
import { netProbe } from '../../src/ports/probe.ts';
import { matchesPsServe, proxyRecordPath, recordPath, serve, serveProxy, stopServe, type ServeRecord } from '../../src/serve/lifecycle.ts';
import { createDocsServer } from '../../src/serve/server.ts';
import { CONFIG, commitInit, makeProject } from '../helpers/project.ts';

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
  const second = await serve(f.ctx, { cwd: f.root, waitMs: 5000 });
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
