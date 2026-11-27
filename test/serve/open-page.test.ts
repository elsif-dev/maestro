import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { MAIN_FILE } from '../../src/cli/context.ts';
import { UsageError } from '../../src/dispatch/launch.ts';
import { netProbe } from '../../src/ports/probe.ts';
import { proxyRecordPath, serve, serveProxy, stopServe } from '../../src/serve/lifecycle.ts';
import { assignPorts } from '../../src/ports/assign.ts';
import { openPage } from '../../src/serve/open.ts';
import { createServeHost, type ServeHost, type ServeHostClient, type ServeHostContext } from '../../src/serve/host.ts';
import { CONFIG, commitInit, makeProject } from '../helpers/project.ts';
import { fakeGh } from '../helpers/fake-gh.ts';
import { tempDir } from '../helpers/tmp.ts';
import { initRepo } from '../helpers/git.ts';

test('S5 open_page reuses the existing UX tab for a route the shared host would serve', async (t) => {
  const f = fixture();
  const review = join(f.cwd, '.maestro', 'docs', 'ux', 'review-only');
  mkdirSync(join(review, 'mockups'), { recursive: true });
  writeFileSync(join(review, 'ux.md'), '# Review only\n\n- mockups/home.html\n');
  writeFileSync(join(review, 'mockups', 'home.html'), '<html><body>host UX route</body></html>');
  const portProbe = createServer();
  await new Promise<void>((resolve, reject) => { portProbe.once('error', reject); portProbe.listen(0, '127.0.0.1', resolve); });
  const docsPort = (portProbe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  const host = await createServeHost({
    stateDir: tempDir('maestro-serve-host-open-page-'), port: 0,
    clock: { now: () => 1, sleep: async () => undefined },
  });
  t.after(async () => { await host.close(); f.project.store.close(); });
  const started = await host.register({ root: f.cwd, main: f.project.root, branch: f.branch, docsPort });
  const ctx: typeof f.deps.ctx & ServeHostContext = { ...f.deps.ctx, serveHost: host, self: ['/maestro-test-no-serve-child'] };
  const deps = { ...f.deps, ctx };
  const tab = await watchNavigate(started.url, '/events', true);
  try {
    const result = await openPage(deps, { ref: 'review-only', kind: 'ux' });
    assert.deepEqual(result, { url: `${started.url}/ux/review-only/`, opened: true, via: 'tab' });
    assert.equal((await tab.event).url, result.url);
    assert.deepEqual(f.opened, []);
    const page = await fetch(result.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /home\.html/);
  } finally { await tab.close(); }
});

test('the F11 sign-off seed is repeatable, byte-correct, and confined to its throwaway worktree', () => {
  const root = tempDir('maestro-f11-seed-');
  const tmp = tempDir('maestro-f11-seed-tmp-');
  initRepo(root);
  const folder = '.maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page';
  const script = join(root, folder, 'signoff-seed.sh');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, readFileSync(join(process.cwd(), folder, 'signoff-seed.sh')));
  writeFileSync(join(root, 'README.md'), 'original checkout\n');
  const env = {
    PATH: process.env.PATH ?? '', HOME: root, TMPDIR: tmp,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  execFileSync('git', ['-C', root, 'add', '-A'], { env });
  execFileSync('git', ['-C', root, 'commit', '-qm', 'init'], { env });
  const gitCommon = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { env, encoding: 'utf8' }).trim();
  const stateFile = join(gitCommon, 'f11-signoff-seed-worktree');
  const other = join(root, '.maestro/docs/ux/another-review');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'keep.txt'), 'untouched');
  const run = (...args: string[]) => execFileSync('bash', [script, ...args], { env, encoding: 'utf8' });

  run('--settle-copy');
  const firstWorktree = readFileSync(stateFile, 'utf8').trim();
  const slug = join(firstWorktree, '.maestro/docs/ux/f11-rendered-review');
  const files = [
    'ux.md', 'mockups/checkout.html', 'mockups/output.txt',
    'mockups/errors/failure.ansi', 'mockups/nested/confirmation.htm', 'mockups/style.css',
  ];
  const first = files.map((file) => readFileSync(join(slug, file)));
  assert.match(first[0]!.toString(), /\*\*Status:\*\* Draft/);
  assert.equal(existsSync(join(slug, '.gitignore')), false);
  const inventory = (dir: string, prefix = ''): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? inventory(join(dir, entry.name), path) : [path];
  });
  assert.deepEqual(
    inventory(join(slug, 'mockups')).filter((file) => /\.(?:html|htm|txt|ansi)$/.test(file)).sort(),
    ['checkout.html', 'errors/failure.ansi', 'nested/confirmation.htm', 'output.txt'],
  );
  assert.deepEqual(readFileSync(join(slug, 'mockups/errors/failure.ansi')).subarray(0, 2), Buffer.from([0x1b, 0x5b]));
  run('--settle-copy');
  const secondWorktree = readFileSync(stateFile, 'utf8').trim();
  assert.notEqual(secondWorktree, firstWorktree);
  assert.equal(existsSync(firstWorktree), false);
  const second = join(secondWorktree, '.maestro/docs/ux/f11-rendered-review');
  assert.deepEqual(files.map((file) => readFileSync(join(second, file))), first);
  run('--reset');
  assert.equal(existsSync(secondWorktree), false);
  assert.equal(existsSync(join(root, '.maestro/docs/ux/f11-rendered-review')), false);
  assert.equal(readFileSync(join(other, 'keep.txt'), 'utf8'), 'untouched');
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'original checkout\n');
});

test('openPage returns the configured docs origin for a UX review', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const started = await serve(f.deps.ctx, { cwd: f.cwd });
  const result = await openPage(f.deps, { ref: 'review-only', kind: 'ux' });
  assert.deepEqual(result, { url: `${started.url}/ux/review-only/`, opened: true, via: 'browser' });
  assert.deepEqual(f.opened, [result.url]);
});

function fixture() {
  const project = makeProject(CONFIG + '\ndocs_paths: ["docs/**"]\n');
  const docs = join(project.root, '.maestro/docs');
  const feature = join(docs, 'features/shop/F1-cart');
  const ux = join(docs, 'ux/review-only');
  for (const dir of [join(docs, 'prd'), feature, join(feature, 'mockups'), join(ux, 'mockups'), join(project.root, 'docs'), join(project.root, '.maestro/runs/ideas'), join(project.root, '.maestro/runs/issues')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(docs, 'prd/2026-01-01-shop.md'), '# Shop\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | Cart | 2 |\n');
  for (const name of ['architecture.md', 'qa-plan.md', 'plan.md']) writeFileSync(join(feature, name), `# ${name}`);
  writeFileSync(join(feature, 'mockups/cart.html'), '<h1>Cart</h1>');
  writeFileSync(join(ux, 'ux.md'), '# Review');
  writeFileSync(join(ux, 'mockups/screen.html'), '<h1>Screen</h1>');
  writeFileSync(join(project.root, 'docs/setup.md'), '# Setup');
  writeFileSync(join(project.root, '.maestro/runs/ideas/concept.md'), '# Concept');
  writeFileSync(join(project.root, '.maestro/runs/issues/batch.md'), '# Batch');
  commitInit(project.root);
  const cwd = join(project.root, 'linked');
  const branch = `feat/open-page-test-${++fixtureNumber}`;
  execFileSync('git', ['-C', project.root, 'worktree', 'add', '-qb', branch, cwd]);
  const ctx = { ...project.ctx({ self: ['/maestro-test-no-serve-child'], ports: netProbe }), serveHost: testHostClient() };
  const opened: string[] = [];
  const deps = { ctx, cwd, hasDisplay: true, opener: async (url: string) => { opened.push(url); return true; } };
  return { project, cwd, deps, opened, branch };
}

let fixtureNumber = 0;

/** A standalone task (no PRD, resolved through the tracker) — the folder/branch/ticket shapes `refFor` must still handle. */
function taskFixture() {
  const project = makeProject(CONFIG + '\nissue_tracker: {kind: github, repo: o/r}\n');
  const folder = join(project.root, '.maestro/docs/features/tasks/T66-demo-task');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'qa-plan.md'), '# QA plan\n**Status:** Approved\n| Id | Scenario | AC | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Works | AC1 | automated | n | t |\n');
  writeFileSync(join(folder, 'plan.md'), '# Plan\n**Status:** Approved\n');
  writeFileSync(join(folder, 'signoff.md'), '# Sign-off\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Works | automated | n | Pass | | |\n');
  commitInit(project.root);
  const gh = fakeGh(join(project.root, 'ghbin'), { issues: [{ id: 1066, number: 66, title: 'Demo task', body: 'Spec', state: 'open', labels: [], type: 'task', html_url: 'https://github.com/o/r/issues/66' }] });
  const cwd = join(project.root, 'linked');
  execFileSync('git', ['-C', project.root, 'worktree', 'add', '-qb', 'feat/tasks-t66-demo-task', cwd]);
  const ctx = { ...project.ctx({ self: ['/maestro-test-no-serve-child'], ports: netProbe }), serveHost: testHostClient() };
  ctx.env.PATH = `${dirname(gh.bin)}:${ctx.env.PATH}`;
  const opened: string[] = [];
  const deps = { ctx, cwd, hasDisplay: true, opener: async (url: string) => { opened.push(url); return true; } };
  return { project, cwd, deps, opened };
}

function testHostClient(): ServeHostClient {
  let host: Promise<ServeHost> | undefined;
  const get = () => host ??= createServeHost({ stateDir: tempDir('maestro-open-host-'), port: 0,
    clock: { now: Date.now, sleep: async () => undefined } });
  return {
    register: async (item) => (await get()).register(item),
    registrations: async () => host ? (await host).registrations() : [],
    unregister: async (root) => {
      if (!host) return { stopped: false, proxyStopped: false };
      const active = await host;
      const result = await active.unregister(root);
      if ((await active.registrations()).length === 0) { await active.close(); host = undefined; }
      return result;
    },
  };
}

async function watchNavigate(base: string, eventsPath: string, ack: boolean) {
  const response = await fetch(base + eventsPath);
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const readEvent = (async () => {
    let data = '';
    while (true) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      data += new TextDecoder().decode(chunk.value);
      const match = data.match(/event: navigate\ndata: (\{[^\n]+\})/);
      if (!match) continue;
      const payload = JSON.parse(match[1]!) as { id: string; url: string };
      if (ack) {
        const result = await fetch(`${base}/__maestro/navigated`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: payload.id }) });
        assert.equal(result.status, 204);
      }
      return payload;
    }
  })();
  let timer: ReturnType<typeof setTimeout>;
  const event = Promise.race([readEvent, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('navigate event timed out')), 4000); })]).finally(() => clearTimeout(timer));
  void event.catch(() => {});
  return { event, close: () => reader.cancel() };
}

test('openPage resolves document kinds, repo docs, run files, and raw URLs', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const first = await openPage(f.deps, { path: '.maestro/docs/prd/2026-01-01-shop.md' });
  const base = new URL(first.url).origin;
  assert.deepEqual(first, { url: `${base}/docs/prd/2026-01-01-shop.md`, opened: true, via: 'browser' });
  for (const [target, path] of [
    [{ ref: 'shop', kind: 'prd' }, '/docs/prd/2026-01-01-shop.md'],
    [{ ref: 'shop F1', kind: 'architecture' }, '/docs/features/shop/F1-cart/architecture.md'],
    [{ ref: 'shop F1', kind: 'qa-plan' }, '/docs/features/shop/F1-cart/qa-plan.md'],
    [{ ref: 'shop F1', kind: 'plan' }, '/docs/features/shop/F1-cart/plan.md'],
    [{ ref: 'shop F1', kind: 'ux' }, '/mockups/shop/F1-cart/'],
    [{ ref: 'review-only', kind: 'ux' }, '/ux/review-only/'],
    [{ ref: 'review-only', kind: 'mockup', file: 'screen.html' }, '/ux/review-only/screen.html'],
    [{ ref: 'shop F1', kind: 'mockup', file: 'cart.html' }, '/mockups/shop/F1-cart/cart.html'],
    [{ ref: 'shop F1', kind: 'signoff' }, '/signoff/shop/F1-cart'],
    [{ path: 'docs/setup.md' }, '/docs-repo/docs/setup.md'],
    [{ path: join(f.project.root, '.maestro/runs/ideas/concept.md') }, '/runs/ideas/concept.md'],
    [{ path: join(f.project.root, '.maestro/runs/issues/batch.md') }, '/runs/issues/batch.md'],
  ] as const) {
    const result = await openPage(f.deps, target);
    assert.equal(result.url, base + path, JSON.stringify(target));
  }
  const raw = `${base}/docs/prd/2026-01-01-shop.md?view=1#heading`;
  assert.equal((await openPage(f.deps, { url: raw })).url, raw);
  const served = await serve(f.deps.ctx, { cwd: f.cwd });
  assert.equal(served.started, false);
  assert.equal(served.url, base);
});

test('openPage falls through to injected opener, handles no display and opener failure', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const target = { url: 'http://127.0.0.1:65530/doc?x=1#top' };
  assert.deepEqual(await openPage(f.deps, target), { url: target.url, opened: true, via: 'browser' });
  assert.deepEqual(f.opened, [target.url]);
  const noDisplay = await openPage({ ...f.deps, hasDisplay: false }, target);
  assert.equal(noDisplay.opened, false); assert.equal(noDisplay.url, target.url); assert.match(noDisplay.reason ?? '', /display/);
  assert.deepEqual(f.opened, [target.url]);
  for (const opener of [async () => false, async () => { throw new Error('failed'); }]) {
    const result = await openPage({ ...f.deps, opener }, target);
    assert.equal(result.opened, false); assert.equal(result.url, target.url); assert.match(result.reason ?? '', /opener/);
  }
});

test('openPage rejects unsafe targets and disabled auto-open has no opener side effect', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  for (const target of [{ path: '../secret.md' }, { ref: 'missing', kind: 'prd' }, { url: 'javascript:alert(1)' }] as const) await assert.rejects(openPage(f.deps, target), UsageError);
  const disabled = { ...f.deps, ctx: { ...f.deps.ctx, cfg: { ...f.deps.ctx.cfg, open: false } } };
  const result = await openPage(disabled, { url: 'http://127.0.0.1:65530/doc' });
  assert.equal(result.url, 'http://127.0.0.1:65530/doc'); assert.equal(result.opened, false);
  const served = await serve(f.deps.ctx, { cwd: f.cwd });
  const original = globalThis.fetch;
  const navigations: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/__maestro/navigate')) navigations.push(String(input));
    return original(input, init);
  }) as typeof fetch;
  try {
    const local = await openPage(disabled, { url: `${served.url}/docs/prd/2026-01-01-shop.md` });
    assert.equal(local.opened, false);
    assert.deepEqual(navigations, []);
  } finally { globalThis.fetch = original; }
  assert.deepEqual(f.opened, []);
});

test('an external raw URL never posts navigate to a non-Maestro origin', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const original = globalThis.fetch;
  const navigations: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/__maestro/navigate')) navigations.push(url);
    return original(input, init);
  }) as typeof fetch;
  try {
    const result = await openPage(f.deps, { url: 'http://127.0.0.1:65530/doc' });
    assert.equal(result.via, 'browser');
    assert.deepEqual(navigations, []);
  } finally { globalThis.fetch = original; }
});

test('openPage navigates an acknowledging docs tab and does not call the opener', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const started = await serve(f.deps.ctx, { cwd: f.cwd });
  const stream = await fetch(`${started.url}/events`);
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const seen = (async () => {
    let data = '';
    while (true) {
      const next = await reader.read(); if (next.done) return;
      data += new TextDecoder().decode(next.value);
      const match = data.match(/event: navigate\ndata: (\{[^\n]+\})/);
      if (match) {
        const event = JSON.parse(match[1]!) as { id: string; url: string };
        assert.equal(event.url, `${started.url}/docs/prd/2026-01-01-shop.md`);
        const ack = await fetch(`${started.url}/__maestro/navigated`, { method: 'POST', headers: { Origin: started.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: event.id }) });
        assert.equal(ack.status, 204); return;
      }
    }
  })();
  try {
    const original = globalThis.fetch;
    const origins: string[] = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/__maestro/navigate')) origins.push(new Headers(init?.headers).get('origin') ?? '');
      return original(input, init);
    }) as typeof fetch;
    let result;
    try { result = await openPage(f.deps, { ref: 'shop', kind: 'prd' }); }
    finally { globalThis.fetch = original; }
    assert.deepEqual(result, { url: `${started.url}/docs/prd/2026-01-01-shop.md`, opened: true, via: 'tab' });
    assert.deepEqual(origins, [started.url]);
    await seen;
    assert.deepEqual(f.opened, []);
  } finally { await reader.cancel(); }
});

test('openPage waits for an ack, falls back when none arrives, and accepts one ack from two tabs', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const started = await serve(f.deps.ctx, { cwd: f.cwd });
  const silent = await watchNavigate(started.url, '/events', false);
  try {
    const fallback = await openPage(f.deps, { ref: 'shop', kind: 'prd' });
    assert.equal(fallback.via, 'browser');
    assert.equal((await silent.event).url, fallback.url);
    assert.deepEqual(f.opened, [fallback.url]);
    const second = await watchNavigate(started.url, '/events', true);
    try {
      const navigated = await openPage(f.deps, { ref: 'shop', kind: 'prd' });
      assert.equal(navigated.via, 'tab');
      assert.equal((await second.event).url, navigated.url);
      assert.deepEqual(f.opened, [fallback.url]);
    } finally { await second.close(); }
  } finally { await silent.close(); }
});

test('openPage navigates a connected UX proxy tab and uses docs server without a proxy', async (t) => {
  const f = fixture();
  const ctx = { ...f.deps.ctx, cfg: { ...f.deps.ctx.cfg, services: { app: 5173 } } };
  t.after(async () => { await stopServe(ctx, { cwd: f.cwd }); f.project.store.close(); });
  const proxy = await serveProxy(ctx, { cwd: f.cwd, target: 'app', slug: 'review-only' });
  const tab = await watchNavigate(proxy.url, '/__maestro/events', true);
  try {
    const result = await openPage({ ...f.deps, ctx }, { ref: 'review-only', kind: 'mockup', file: 'screen.html' });
    assert.deepEqual(result, { url: `${proxy.url}/ux/review-only/screen.html`, opened: true, via: 'tab' });
    assert.equal((await tab.event).url, result.url);
    assert.deepEqual(f.opened, []);
  } finally { await tab.close(); }
  await stopServe(ctx, { cwd: f.cwd });
  const fallback = await openPage({ ...f.deps, ctx }, { ref: 'review-only', kind: 'ux' });
  assert.match(fallback.url, /\/ux\/review-only\/$/);
  assert.equal(fallback.via, 'browser');
});

test('openPage falls back to the opener when the navigate POST never responds', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const hangServer = createServer((req) => { req.resume(); });
  await new Promise<void>((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
  const hangPort = (hangServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>((resolve) => hangServer.close(() => resolve())));
  await serve(f.deps.ctx, { cwd: f.cwd });
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/__maestro/navigate')) return original(`http://127.0.0.1:${hangPort}/__maestro/navigate`, init);
    return original(input, init);
  }) as typeof fetch;
  try {
    const result = await openPage({ ...f.deps, navigateTimeoutMs: 20 }, { ref: 'shop', kind: 'prd' });
    assert.equal(result.via, 'browser');
    assert.deepEqual(f.opened, [result.url]);
  } finally { globalThis.fetch = original; }
});

test('a connected signoff page contains the SSE client and acknowledges navigation', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const started = await serve(f.deps.ctx, { cwd: f.cwd });
  const page = await fetch(`${started.url}/signoff/shop/F1-cart`);
  assert.equal(page.status, 200);
  assert.equal((await page.text()).match(/new EventSource\("\/events"\)/g)?.length, 1);
  const tab = await watchNavigate(started.url, '/events', true);
  try {
    const result = await openPage(f.deps, { ref: 'shop F1', kind: 'signoff' });
    assert.deepEqual(result, { url: `${started.url}/signoff/shop/F1-cart`, opened: true, via: 'tab' });
    assert.equal((await tab.event).url, result.url);
    assert.deepEqual(f.opened, []);
  } finally { await tab.close(); }
});

test('a task ref resolves plan and signoff through the tracker, matching a bare branch default and the signoff page itself', async (t) => {
  const f = taskFixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const plan = await openPage(f.deps, { ref: 'T66', kind: 'plan' });
  assert.match(plan.url, /\/docs\/features\/tasks\/T66-demo-task\/plan\.md$/);
  const signoff = await openPage(f.deps, { ref: 'T66', kind: 'signoff' });
  assert.match(signoff.url, /\/signoff\/tasks\/T66-demo-task$/);
  const page = await fetch(signoff.url);
  assert.equal(page.status, 200);
  const synchronous = await openPage(f.deps, { ref: 'tasks T66', kind: 'plan' });
  assert.equal(synchronous.url, plan.url);
  const omitted = await openPage(f.deps, { kind: 'plan' });
  assert.equal(omitted.url, plan.url);
  const keyed = await openPage(f.deps, { ref: 'tasks/T66-demo-task', kind: 'plan' });
  assert.equal(keyed.url, plan.url);
  const keyedSignoff = await openPage(f.deps, { ref: 'tasks/T66-demo-task', kind: 'signoff' });
  assert.equal(keyedSignoff.url, signoff.url);
});

test('a PRD feature key form resolves the same as its space-separated ref', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const spaced = await openPage(f.deps, { ref: 'shop F1', kind: 'architecture' });
  assert.match(spaced.url, /\/docs\/features\/shop\/F1-cart\/architecture\.md$/);
  const keyed = await openPage(f.deps, { ref: 'shop/F1-cart', kind: 'architecture' });
  assert.equal(keyed.url, spaced.url);
});

test('a kind requiring a ref throws UsageError when ref is omitted', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  await assert.rejects(openPage(f.deps, { kind: 'ux' }), UsageError);
  await assert.rejects(openPage(f.deps, { kind: 'mockup', file: 'screen.html' }), UsageError);
});

async function appServer(t: TestContext, port = 0) {
  const app = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Fixture app</h1>'); });
  await new Promise<void>((resolve) => app.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  return (app.address() as AddressInfo).port;
}

test('app service starts and reuses its proxy and sends only proxy URLs to navigation and opener', async (t) => {
  const f = fixture();
  const ctx = { ...f.deps.ctx, cfg: { ...f.deps.ctx.cfg, services: { app: 5173 } } };
  t.after(async () => { await stopServe(ctx, { cwd: f.cwd }); f.project.store.close(); });
  const assigned = await assignPorts(ctx, { path: f.cwd, branch: f.branch, services: ['app'] });
  const appPort = assigned.ports.app!;
  await appServer(t, appPort);
  const original = globalThis.fetch;
  const navigations: Array<{ url: string; origin: string | null; target: string }> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/__maestro/navigate')) {
      navigations.push({ url: String(input), origin: new Headers(init?.headers).get('Origin'), target: JSON.parse(String(init?.body)).url });
    }
    return original(input, init);
  }) as typeof fetch;
  try {
    const first = await openPage({ ...f.deps, ctx }, { app: { service: 'app', path: '/catalog?view=1#top', slug: 'review-app' } });
    const proxy = new URL(first.url).origin;
    assert.equal(first.url, `${proxy}/catalog?view=1#top`);
    assert.notEqual(proxy, `http://127.0.0.1:${appPort}`);
    assert.deepEqual(first, { url: first.url, opened: true, via: 'browser' });
    const registration = (await ctx.serveHost.registrations()).find((item) => item.root === f.cwd);
    assert.equal(registration?.proxy?.slug, 'review-app');
    const second = await openPage({ ...f.deps, ctx }, { app: { service: 'app', path: '/catalog?view=1#top', slug: 'review-app' } });
    assert.deepEqual(second, first);
    assert.deepEqual((await ctx.serveHost.registrations()).find((item) => item.root === f.cwd), registration);
    assert.deepEqual(f.opened, [first.url, first.url]);
    assert.deepEqual(navigations, [first, second].map(() => ({ url: `${proxy}/__maestro/navigate`, origin: proxy, target: first.url })));
    const page = await fetch(first.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Fixture app/);
  } finally { globalThis.fetch = original; }
});

test('explicit app port navigates an acknowledging proxy tab without opening the browser', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const port = await appServer(t);
  const target = { app: { port, path: '/orders', slug: 'orders-review' } };
  const proxy = await serveProxy(f.deps.ctx, { cwd: f.cwd, target: `http://127.0.0.1:${port}/`, slug: 'orders-review' });
  const tab = await watchNavigate(proxy.url, '/__maestro/events', true);
  try {
    const result = await openPage(f.deps, target);
    assert.deepEqual(result, { url: `${proxy.url}/orders`, opened: true, via: 'tab' });
    assert.equal((await tab.event).url, result.url);
    assert.deepEqual(f.opened, []);
  } finally { await tab.close(); }
});

test('app proxy URL survives no display and a failing opener', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const port = await appServer(t);
  const target = { app: { port, slug: 'fallback-review' } };
  const noDisplay = await openPage({ ...f.deps, hasDisplay: false }, target);
  const proxy = new URL(noDisplay.url).origin;
  assert.equal(noDisplay.url, `${proxy}/`);
  assert.notEqual(proxy, `http://127.0.0.1:${port}`);
  assert.equal(noDisplay.opened, false);
  assert.match(noDisplay.reason ?? '', /display/);
  assert.deepEqual(f.opened, []);
  const openerCalls: string[] = [];
  const failed = await openPage({ ...f.deps, opener: async (url) => { openerCalls.push(url); return false; } }, target);
  assert.deepEqual(failed, { url: noDisplay.url, opened: false, reason: 'opener failed' });
  assert.deepEqual(openerCalls, [noDisplay.url]);
});

test('openPage restarts an app proxy when the target slug changes', async (t) => {
  const f = fixture();
  t.after(async () => { await stopServe(f.deps.ctx, { cwd: f.cwd }); f.project.store.close(); });
  const port = await appServer(t);
  const first = await openPage(f.deps, { app: { port, slug: 'first-review' } });
  const firstRegistration = (await f.deps.ctx.serveHost.registrations()).find((item) => item.root === f.cwd);
  assert.equal(firstRegistration?.proxy?.slug, 'first-review');
  const second = await openPage(f.deps, { app: { port, slug: 'second-review' } });
  const updated = (await f.deps.ctx.serveHost.registrations()).find((item) => item.root === f.cwd);
  assert.equal(updated?.proxy?.slug, 'second-review');
  assert.equal(new URL(second.url).origin, new URL(first.url).origin);
});

test('invalid app targets reject before creating a proxy record or calling the opener', async (t) => {
  const f = fixture();
  const ctx = { ...f.deps.ctx, cfg: { ...f.deps.ctx.cfg, services: { app: 5173 } } };
  t.after(async () => { await stopServe(ctx, { cwd: f.cwd }); f.project.store.close(); });
  const record = proxyRecordPath(f.project.root, f.branch);
  for (const target of [
    { app: { service: 'unknown' } },
    { app: { service: 'app', port: 5173 } },
    { app: {} },
  ]) {
    await assert.rejects(openPage({ ...f.deps, ctx }, target), (error) => error instanceof UsageError && !/invalid URL: undefined/.test(error.message));
    assert.equal(existsSync(record), false);
  }
  assert.deepEqual(f.opened, []);
});

test('an app service with no assignable port fails before proxy startup', async (t) => {
  const f = fixture();
  t.after(() => f.project.store.close());
  const ctx = { ...f.deps.ctx, cfg: { ...f.deps.ctx.cfg, services: { app: 5173 } }, ports: { isFree: async () => false } };
  await assert.rejects(openPage({ ...f.deps, ctx }, { app: { service: 'app' } }), (error) => error instanceof UsageError && /port/.test(error.message));
  assert.equal(existsSync(proxyRecordPath(f.project.root, f.branch)), false);
  assert.deepEqual(f.opened, []);
});

test('app path rejects a double leading slash and any backslash before starting a proxy', async (t) => {
  const f = fixture();
  const ctx = { ...f.deps.ctx, cfg: { ...f.deps.ctx.cfg, services: { app: 5173 } } };
  t.after(async () => { await stopServe(ctx, { cwd: f.cwd }); f.project.store.close(); });
  const record = proxyRecordPath(f.project.root, f.branch);
  for (const path of ['//evil.com', '/\\evil', '/foo\\bar']) {
    await assert.rejects(openPage({ ...f.deps, ctx }, { app: { service: 'app', path } }), UsageError);
    assert.equal(existsSync(record), false);
  }
  assert.deepEqual(f.opened, []);
});

test('openPage rejects an app service that is no longer configured despite a stale port assignment', async (t) => {
  const f = fixture();
  const ctx = { ...f.deps.ctx, cfg: { ...f.deps.ctx.cfg, services: {} } };
  t.after(async () => { await stopServe(ctx, { cwd: f.cwd }); f.project.store.close(); });
  await assignPorts(ctx, { path: f.cwd, branch: f.branch, services: ['removed-app'] });
  const record = proxyRecordPath(f.project.root, f.branch);
  await assert.rejects(
    openPage({ ...f.deps, ctx }, { app: { service: 'removed-app' } }),
    (error) => error instanceof UsageError && /unknown service removed-app/.test((error as Error).message),
  );
  assert.equal(existsSync(record), false);
  assert.deepEqual(f.opened, []);
});
