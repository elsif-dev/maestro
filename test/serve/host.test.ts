import assert from 'node:assert/strict';
import diagnosticsChannel from 'node:diagnostics_channel';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServeHost, type ServeHostOptions, type ServeHostRegistration } from '../../src/serve/host.ts';
import { ensureServeHost, registerServeHost } from '../../src/serve/host-lifecycle.ts';
import { CONFIG, commitInit, makeProject } from '../helpers/project.ts';
import { createUpstream, listen, close } from '../helpers/upstream.ts';
import { reservePort } from '../helpers/ports.ts';
import { tempDir } from '../helpers/tmp.ts';

async function watchProxyEvents(base: string) {
  const response = await fetch(`${base}/__maestro/events`);
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const events: Array<{ id: string; url: string }> = [];
  const reading = (async () => {
    let buffer = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += new TextDecoder().decode(chunk.value);
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) break;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const match = /event: navigate\ndata: (\{[^\n]+\})/.exec(frame);
        if (!match) continue;
        const event = JSON.parse(match[1]!) as { id: string; url: string };
        events.push(event);
        const ack = await fetch(`${base}/__maestro/navigated`, {
          method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: event.id }),
        });
        assert.equal(ack.status, 204);
      }
    }
  })();
  return { events, close: async () => { await reader.cancel(); await reading; } };
}

async function waitForEvent(events: Array<{ id: string; url: string }>, id: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!events.some((event) => event.id === id) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(events.some((event) => event.id === id), `missing navigate event ${id}`);
}

/** A real temp git project with its own `.maestro/docs` content, so a docs/UX fetch proves it rendered this project's own files, not a neighbor's. */
function realProject(marker: string, docsPath = 'docs') {
  const p = makeProject(`${CONFIG}\ndocs_paths: ["${docsPath}/**"]\n`);
  commitInit(p.root);
  mkdirSync(join(p.root, '.maestro', 'docs'), { recursive: true });
  writeFileSync(join(p.root, '.maestro', 'docs', 'welcome.md'), `# Welcome\n\n${marker}\n`);
  mkdirSync(join(p.root, docsPath), { recursive: true });
  writeFileSync(join(p.root, docsPath, 'guide.md'), `# ${marker} guide\n`);
  const review = join(p.root, '.maestro', 'docs', 'ux', 'demo-flow');
  mkdirSync(join(review, 'mockups'), { recursive: true });
  writeFileSync(join(review, 'ux.md'), `# ${marker} UX\n\n- mockups/checkout.html\n`);
  writeFileSync(join(review, 'mockups', 'checkout.html'), `<html><body>${marker} UX page</body></html>`);
  return p;
}

function baseOptions(stateDir: string, port: number): ServeHostOptions {
  return {
    stateDir, port,
    clock: { now: () => 1, sleep: async () => undefined },
  };
}

async function registration(root: string, o?: { proxyTarget?: string; slug?: string }): Promise<ServeHostRegistration> {
  const docsPort = await reservePort();
  const main = root;
  const base = { root, main, branch: 'feat/test', docsPort };
  if (!o) return base;
  return { ...base, proxy: { proxyPort: await reservePort(), target: o.proxyTarget!, slug: o.slug ?? 'demo' } };
}

test('S1 one machine host serves worktrees from several projects without per-worktree children', async () => {
  const stateDir = tempDir('maestro-serve-host-s1-');
  const port = await reservePort();
  let current: { pid: number; build?: string; kind?: string; ready?: boolean } | undefined;
  const spawned: Array<{ entry: string; args: string[] }> = [];
  const killed: number[] = [];
  const entries = new Map<string, ServeHostRegistration>();
  const client = {
    register: async (item: ServeHostRegistration) => { const started = !entries.has(item.root); entries.set(item.root, item); return { url: `http://127.0.0.1:${item.docsPort}`, port: item.docsPort, pid: current!.pid, started }; },
    unregister: async (root: string) => { const stopped = entries.delete(root); return { stopped, proxyStopped: false }; },
    registrations: async () => [...entries.values()],
  };
  const controls = {
    stateDir, port, entry: '/new/src/cli/main.ts', build: '2026-02-b', client,
    spawn: async (entry: string, args: string[]) => { spawned.push({ entry, args }); current = { pid: 100 + spawned.length, build: '2026-02-b', kind: 'maestro-serve-host', ready: true }; return { pid: current.pid }; },
    kill: async (pid: number) => { killed.push(pid); current = undefined; },
    isAlive: (pid: number) => current?.pid === pid,
    ownsProcess: (pid: number) => current?.pid === pid,
    fetchHealth: async () => { if (!current) throw new Error('host absent'); return current; },
    clock: { now: () => Date.now(), sleep: async () => undefined },
  };
  const roots = [tempDir('maestro-proj-a-'), tempDir('maestro-proj-b-'), tempDir('maestro-proj-c-'), tempDir('maestro-proj-d-')];
  const regs = await Promise.all(roots.map((root) => registration(root)));
  const results = await Promise.all(regs.map((item) => registerServeHost({ ...controls, registration: item })));
  assert.equal(spawned.length, 1);
  assert.deepEqual(killed, []);
  assert.equal(spawned[0]!.entry, controls.entry);
  assert.equal(new Set(results.map((result) => result.pid)).size, 1);
  assert.deepEqual(results.map((result) => result.port).sort(), regs.map((item) => item.docsPort).sort());
  assert.deepEqual((await client.registrations()).map((r) => r.root).sort(), [...roots].sort());
});

test('S2 assigned docs and proxy ports retain their listener URLs', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s2-');
  const host = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => host.close());
  const root = tempDir('maestro-proj-');
  const reg = await registration(root, { proxyTarget: 'http://127.0.0.1:5173' });
  const result = await host.register(reg);
  assert.deepEqual([result.url, result.port, result.target], [`http://127.0.0.1:${reg.docsPort}`, reg.docsPort, 'http://127.0.0.1:5173']);
});

test('docs port zero binds an ephemeral listener and persists its assigned port', async (t) => {
  const stateDir = tempDir('maestro-serve-host-ephemeral-');
  const host = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => host.close());
  const project = realProject('ephemeral-port-docs');
  t.after(() => project.store.close());
  const reg = { root: project.root, main: project.root, branch: 'main', docsPort: 0 };
  const result = await host.register(reg);
  assert.ok(result.port > 0);
  assert.equal(result.url, `http://127.0.0.1:${result.port}`);
  assert.deepEqual((await host.registrations()).map((item) => item.docsPort), [result.port]);
  const persisted = JSON.parse(readFileSync(join(stateDir, 'serve-host-registry.json'), 'utf8')) as { registrations: ServeHostRegistration[] };
  assert.equal(persisted.registrations[0]?.docsPort, result.port);
  const response = await fetch(`${result.url}/docs/welcome.md?raw`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /ephemeral-port-docs/);
});

test('concurrent docs port zero registrations for one root share the first bound listener', async (t) => {
  const stateDir = tempDir('maestro-serve-host-ephemeral-race-');
  const host = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => host.close());
  const project = realProject('ephemeral-port-race');
  t.after(() => project.store.close());
  const reg = { root: project.root, main: project.root, branch: 'main', docsPort: 0 };
  const [first, second] = await Promise.all([host.register(reg), host.register(reg)]);
  assert.equal(second.port, first.port);
  assert.equal(second.started, false);
  assert.deepEqual((await host.registrations()).map((item) => item.docsPort), [first.port]);
  assert.equal((await fetch(`${first.url}/docs/welcome.md?raw`)).status, 200);
});

test('a docs port zero repeat whose proxy port collides with the bound docs port is rejected and keeps the listener', async (t) => {
  const stateDir = tempDir('maestro-serve-host-ephemeral-collide-');
  const host = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => host.close());
  const project = realProject('ephemeral-port-collide');
  t.after(() => project.store.close());
  const reg = { root: project.root, main: project.root, branch: 'main', docsPort: 0 };
  const first = await host.register(reg);
  await assert.rejects(host.register({ ...reg, proxy: { proxyPort: first.port, target: 'http://127.0.0.1:5173', slug: 'demo' } }), /port conflict/);
  assert.deepEqual((await host.registrations()).map((item) => item.docsPort), [first.port]);
  assert.equal((await fetch(`${first.url}/docs/welcome.md?raw`)).status, 200);
});

test('S3 docs and UX requests use each registration root and its project configuration', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s3-');
  const host = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => host.close());
  const one = realProject('marker-project-one', 'first-docs');
  const two = realProject('marker-project-two', 'second-docs');
  t.after(() => { one.store.close(); two.store.close(); });
  const regOne = await registration(one.root);
  const regTwo = await registration(two.root);
  await host.register(regOne);
  await host.register(regTwo);
  const identityOne = await fetch(`http://127.0.0.1:${regOne.docsPort}/__maestro`);
  const identityTwo = await fetch(`http://127.0.0.1:${regTwo.docsPort}/__maestro`);
  assert.equal((await identityOne.json()).root, one.root);
  assert.equal((await identityTwo.json()).root, two.root);
  const docOne = await fetch(`http://127.0.0.1:${regOne.docsPort}/docs/welcome.md?raw`);
  const docTwo = await fetch(`http://127.0.0.1:${regTwo.docsPort}/docs/welcome.md?raw`);
  assert.match(await docOne.text(), /marker-project-one/);
  assert.match(await docTwo.text(), /marker-project-two/);
  const ownIndex = await (await fetch(`http://127.0.0.1:${regOne.docsPort}/docs/`)).text();
  const otherIndex = await (await fetch(`http://127.0.0.1:${regTwo.docsPort}/docs/`)).text();
  assert.match(ownIndex, /first-docs\/guide\.md/);
  assert.doesNotMatch(ownIndex, /second-docs\/guide\.md/);
  assert.match(otherIndex, /second-docs\/guide\.md/);
  assert.doesNotMatch(otherIndex, /first-docs\/guide\.md/);
  const uxOne = await (await fetch(`http://127.0.0.1:${regOne.docsPort}/ux/demo-flow/checkout.html`)).text();
  const uxTwo = await (await fetch(`http://127.0.0.1:${regTwo.docsPort}/ux/demo-flow/checkout.html`)).text();
  assert.match(uxOne, /marker-project-one UX page/);
  assert.match(uxTwo, /marker-project-two UX page/);
});

test('S4 proxy navigation, acknowledgement, overlay injection, and CSP nonces stay worktree scoped', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s4-');
  const host = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => host.close());
  const upstreamOne = createUpstream((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'self'" }); res.end('<html><body>one</body></html>'); });
  const upstreamTwo = createUpstream((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'self'" }); res.end('<html><body>two</body></html>'); });
  const upstreamOnePort = await listen(upstreamOne);
  const upstreamTwoPort = await listen(upstreamTwo);
  t.after(async () => { await close(upstreamOne); await close(upstreamTwo); });
  const one = realProject('marker-one');
  const two = realProject('marker-two');
  t.after(() => { one.store.close(); two.store.close(); });
  const regOne = await registration(one.root, { proxyTarget: `http://127.0.0.1:${upstreamOnePort}`, slug: 'one' });
  const regTwo = await registration(two.root, { proxyTarget: `http://127.0.0.1:${upstreamTwoPort}`, slug: 'two' });
  await host.register(regOne);
  await host.register(regTwo);
  const first = await fetch(`http://127.0.0.1:${regOne.proxy!.proxyPort}/`);
  const second = await fetch(`http://127.0.0.1:${regTwo.proxy!.proxyPort}/`);
  const firstCsp = first.headers.get('content-security-policy') ?? '';
  const secondCsp = second.headers.get('content-security-policy') ?? '';
  const firstNonce = /nonce-([^'\s;]+)/.exec(firstCsp)?.[1];
  const secondNonce = /nonce-([^'\s;]+)/.exec(secondCsp)?.[1];
  assert.ok(firstNonce && secondNonce, 'both responses carry a CSP nonce');
  assert.notEqual(firstNonce, secondNonce);
  const firstBody = await first.text();
  const secondBody = await second.text();
  assert.ok(firstBody.includes(`nonce="${firstNonce}"`));
  assert.ok(secondBody.includes(`nonce="${secondNonce}"`));
  assert.match(firstBody, /\/__maestro\/overlay\.js[^>]*data-maestro-slug="one"/);
  assert.match(secondBody, /\/__maestro\/overlay\.js[^>]*data-maestro-slug="two"/);
  const baseOne = `http://127.0.0.1:${regOne.proxy!.proxyPort}`;
  const baseTwo = `http://127.0.0.1:${regTwo.proxy!.proxyPort}`;
  const eventsOne = await watchProxyEvents(baseOne);
  let eventsTwo: Awaited<ReturnType<typeof watchProxyEvents>> | undefined;
  try {
    eventsTwo = await watchProxyEvents(baseTwo);
    const navigate = (base: string, id: string) => fetch(`${base}/__maestro/navigate`, {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, url: `${base}/checkout` }),
    });
    const firstNavigation = navigate(baseOne, 'navigate_one');
    await waitForEvent(eventsOne.events, 'navigate_one');
    assert.equal((await firstNavigation).status, 200);
    assert.deepEqual(eventsTwo.events, []);
    const secondNavigation = navigate(baseTwo, 'navigate_two');
    await waitForEvent(eventsTwo.events, 'navigate_two');
    assert.equal((await secondNavigation).status, 200);
    assert.deepEqual(eventsOne.events.map((event) => event.id), ['navigate_one']);
  } finally { await eventsOne.close(); await eventsTwo?.close(); }
  const healthOne = await fetch(`http://127.0.0.1:${regOne.proxy!.proxyPort}/__maestro/health`);
  const healthTwo = await fetch(`http://127.0.0.1:${regTwo.proxy!.proxyPort}/__maestro/health`);
  assert.equal((await healthOne.json()).root, one.root);
  assert.equal((await healthTwo.json()).root, two.root);
});

test('S7 unregister closes only the selected worktree listeners and rejects a hostile control request', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s7-');
  const hostPort = await reservePort();
  const host = await createServeHost(baseOptions(stateDir, hostPort));
  t.after(() => host.close());
  const rootA = tempDir('maestro-proj-a-');
  const rootB = tempDir('maestro-proj-b-');
  const regA = await registration(rootA, { proxyTarget: 'http://127.0.0.1:5173' });
  const regB = await registration(rootB);
  await host.register(regA);
  await host.register(regB);
  assert.deepEqual(await host.unregister(rootA), { stopped: true, proxyStopped: true });
  assert.deepEqual((await host.registrations()).map((r) => r.root), [rootB]);
  assert.equal((await fetch(`http://127.0.0.1:${regB.docsPort}/__maestro`)).status, 200);
  const hostile = await host.control(new Request('http://127.0.0.1/__maestro/registrations', {
    method: 'PUT', headers: { origin: 'https://attacker.invalid', host: 'attacker.invalid' },
    body: JSON.stringify(await registration(tempDir('maestro-attacker-'))),
  }));
  assert.equal(hostile.status, 403);
  const token = readFileSync(join(stateDir, 'serve-host.token'), 'utf8').trim();
  const controlUrl = `http://127.0.0.1:${hostPort}/__maestro/registrations`;
  assert.equal((await host.control(new Request(controlUrl, { headers: { authorization: `Bearer ${token}` } }))).status, 200);
  const wrong = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
  assert.equal((await host.control(new Request(controlUrl, { headers: { authorization: `Bearer ${wrong}` } }))).status, 401);
});

test('S9 newer builds replace and replay once while older and unstamped callers reuse the host', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s9-');
  const port = await reservePort();
  let current: { pid: number; build?: string; kind?: string; ready?: boolean } | undefined;
  let callerBuild: string | undefined;
  const spawns: Array<{ entry: string; args: string[]; build?: string; pid: number }> = [];
  const kills: number[] = [];
  const options = {
    stateDir, port,
    spawn: async (entry: string, args: string[]) => {
      const pid = 200 + spawns.length;
      current = { pid, build: callerBuild, kind: 'maestro-serve-host', ready: true };
      spawns.push({ entry, args, build: callerBuild, pid });
      return { pid };
    },
    kill: async (pid: number) => { kills.push(pid); current = undefined; },
    isAlive: (pid: number) => current?.pid === pid,
    ownsProcess: (pid: number) => current?.pid === pid,
    fetchHealth: async () => { if (!current) throw new Error('host absent'); return current; },
    clock: { now: () => Date.now(), sleep: async () => undefined },
  };
  const ensure = async (entry: string, build?: string, restart = false) => {
    callerBuild = build;
    return ensureServeHost({ ...options, entry, build, restart });
  };
  const first = await ensure('/old/src/cli/main.ts', '2026-01-a');
  assert.deepEqual(first, { pid: 200, port, build: '2026-01-a' });
  const upgraded = await ensure('/new/dist/cli/main.js', '2026-02-b');
  assert.equal(upgraded.pid, 201);
  assert.deepEqual(spawns.map(({ entry }) => entry), ['/old/src/cli/main.ts', '/new/dist/cli/main.js']);
  assert.deepEqual(kills, [200]);
  for (const [entry, build] of [
    ['/older/src/cli/main.ts', '2026-01-a'],
    ['/unstamped/src/cli/main.ts', undefined],
    ['/new/dist/cli/main.js', '2026-02-b'],
    ['/older/src/cli/main.ts', '2026-01-a'],
    ['/unstamped/src/cli/main.ts', undefined],
  ] as const) assert.equal((await ensure(entry, build)).pid, upgraded.pid);
  assert.equal(spawns.length, 2);
  assert.deepEqual(kills, [200]);
  const restarted = await ensure('/older/src/cli/main.ts', '2026-01-a', true);
  assert.equal(restarted.pid, 202);
  assert.equal(spawns[2]!.entry, '/older/src/cli/main.ts');
  assert.deepEqual(kills, [200, 201]);
  // A stamped caller upgrades a healthy host whose build stamp is absent.
  const unstamped = await ensure('/unstamped/src/cli/main.ts', undefined, true);
  assert.equal(unstamped.pid, 203);
  const stamped = await ensure('/stamped/src/cli/main.ts', '2026-03-c');
  assert.equal(stamped.pid, 204);
  assert.equal(spawns[4]!.entry, '/stamped/src/cli/main.ts');
  const project = realProject('replayed-route');
  t.after(() => project.store.close());
  const route = { root: project.root, main: project.root, branch: 'main', docsPort: await reservePort() };
  const firstHost = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => firstHost.close());
  await firstHost.register(route);
  await firstHost.close();
  await ensure('/newest/src/cli/main.ts', '2026-04-d');
  const replayedHost = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => replayedHost.close());
  assert.deepEqual((await replayedHost.registrations()).map((item) => item.root), [route.root]);
  assert.equal((await fetch(`http://127.0.0.1:${route.docsPort}/__maestro`)).status, 200);
  await replayedHost.close();
  const beforeIncompatible = { spawns: spawns.length, kills: kills.length };
  writeFileSync(join(stateDir, 'serve-host-registry.json'), JSON.stringify({ version: 99, registrations: [] }));
  await assert.rejects(
    ensure('/older/src/cli/main.ts', '2026-01-a', true),
    /incompatible|newer version/i,
  );
  assert.equal(spawns.length, beforeIncompatible.spawns);
  assert.equal(kills.length, beforeIncompatible.kills);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'serve-host-registry.json'), 'utf8')), { version: 99, registrations: [] });
  writeFileSync(join(stateDir, 'serve-host-registry.json'), JSON.stringify({ version: 0, registrations: [] }));
  await assert.rejects(ensure('/older/src/cli/main.ts', '2026-01-a', true), /older|unsupported/i);
  writeFileSync(join(stateDir, 'serve-host-registry.json'), JSON.stringify({ version: 'one', registrations: [] }));
  await assert.rejects(ensure('/older/src/cli/main.ts', '2026-01-a', true), /invalid|malformed/i);
  assert.equal(spawns.length, beforeIncompatible.spawns);
  assert.equal(kills.length, beforeIncompatible.kills);
});

test('S10 render failures and an upstream hang remain isolated to one registration', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s10-');
  const host = await createServeHost({ ...baseOptions(stateDir, await reservePort()),
    proxyTimeouts: { connectTimeoutMs: 150, headersTimeoutMs: 150, bodyTimeoutMs: 150 } });
  t.after(() => host.close());
  // Replaces `.maestro/docs` with a plain file instead of a directory, so this
  // registration's docs index can't help throwing (ENOTDIR) when it reads it.
  const broken = realProject('marker-broken');
  rmSync(join(broken.root, '.maestro', 'docs'), { recursive: true, force: true });
  writeFileSync(join(broken.root, '.maestro', 'docs'), 'not a directory');
  const healthy = realProject('marker-healthy');
  t.after(() => { broken.store.close(); healthy.store.close(); });
  const badConfig = realProject('marker-bad-config');
  t.after(() => badConfig.store.close());
  writeFileSync(join(badConfig.root, '.maestro', 'config.yml'), 'roles: [');
  const hangingUpstream = createUpstream(() => { /* never responds */ });
  const hangingPort = await listen(hangingUpstream);
  t.after(async () => { hangingUpstream.closeAllConnections(); await close(hangingUpstream); });
  const regBroken = await registration(broken.root, { proxyTarget: `http://127.0.0.1:${hangingPort}`, slug: 'hang' });
  const regHealthy = await registration(healthy.root);
  const regBadConfig = await registration(badConfig.root);
  await host.register(regBroken);
  await host.register(regHealthy);
  await host.register(regBadConfig);
  const brokenDocs = await fetch(`http://127.0.0.1:${regBroken.docsPort}/docs/`);
  assert.ok(brokenDocs.status >= 400, `expected a render failure status, got ${brokenDocs.status}`);
  const hangStarted = Date.now();
  const hung = await fetch(`http://127.0.0.1:${regBroken.proxy!.proxyPort}/`, { signal: AbortSignal.timeout(4000) });
  assert.equal(hung.status, 504);
  assert.ok(Date.now() - hangStarted < 1500, 'injected timeout should keep the hang test fast');
  assert.equal((await fetch(`http://127.0.0.1:${regBadConfig.docsPort}/docs/`)).status, 500);
  assert.equal((await fetch(`http://127.0.0.1:${regBadConfig.docsPort}/__maestro`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${regHealthy.docsPort}/__maestro`)).status, 200);
});

test('S11 an occupied assigned port rejects only that registration', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s11-');
  const host = await createServeHost(baseOptions(stateDir, await reservePort()));
  t.after(() => host.close());
  const occupiedPort = await reservePort();
  const occupier = createServer();
  await new Promise<void>((resolve, reject) => { occupier.once('error', reject); occupier.listen(occupiedPort, '127.0.0.1', resolve); });
  t.after(() => new Promise<void>((resolve) => occupier.close(() => resolve())));
  const healthyRoot = tempDir('maestro-proj-healthy-');
  const healthy = { root: healthyRoot, main: dirname(healthyRoot), branch: 'feat/test', docsPort: await reservePort() };
  await host.register(healthy);
  const conflictRoot = tempDir('maestro-proj-conflict-');
  await assert.rejects(
    host.register({ root: conflictRoot, main: dirname(conflictRoot), branch: 'feat/test', docsPort: occupiedPort }),
    /EADDRINUSE|port/i,
  );
  assert.deepEqual((await host.registrations()).map((r) => r.root), [healthyRoot]);
});

test('S12 concurrent register, restart, and remove preserve current registry entries', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s12-');
  const port = await reservePort();
  const host = await createServeHost(baseOptions(stateDir, port));
  t.after(() => host.close());
  const rootA = tempDir('maestro-proj-a-');
  const rootB = tempDir('maestro-proj-b-');
  const [regA, regB] = await Promise.all([registration(rootA), registration(rootB)]);
  await Promise.all([
    host.register(regA),
    host.register(regB),
  ]);
  let alive = true;
  const lifecycle = {
    stateDir, port, entry: '/new/src/cli/main.ts', build: '2026-03-c', restart: true, client: host,
    spawn: async () => ({ pid: 9001 }), kill: async () => { alive = false; },
    isAlive: (pid: number) => pid === process.pid && alive,
    ownsProcess: () => true,
    fetchHealth: async () => {
      const response = await fetch(`http://127.0.0.1:${port}/__maestro`);
      return await response.json() as { kind: string; pid: number; build?: string };
    },
    clock: { now: Date.now, sleep: async () => undefined },
  };
  await Promise.all([ensureServeHost(lifecycle), host.unregister(rootA)]);
  assert.deepEqual((await host.registrations()).map((r) => r.root), [rootB]);
  const registryPath = join(stateDir, 'serve-host-registry.json');
  const persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as { version: number; registrations: ServeHostRegistration[] };
  assert.equal(persisted.version, 1);
  assert.deepEqual(persisted.registrations.map((r) => r.root), [rootB]);
  await host.close();
  const replayed = await createServeHost(baseOptions(stateDir, port));
  t.after(() => replayed.close());
  assert.deepEqual((await replayed.registrations()).map((r) => r.root), [rootB]);
  assert.equal((await fetch(`http://127.0.0.1:${regB.docsPort}/__maestro`)).status, 200);
});

test('S12 adopts a healthy host with no record and refuses a non-host port occupant', async (t) => {
  const stateDir = tempDir('maestro-serve-host-adopt-');
  const port = await reservePort();
  const host = await createServeHost(baseOptions(stateDir, port));
  t.after(() => host.close());
  let spawned = 0;
  const result = await ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts',
    spawn: async () => { spawned++; throw new Error('unexpected spawn'); },
    kill: async () => { throw new Error('unexpected kill'); },
    isAlive: (pid) => pid === process.pid,
    ownsProcess: () => true,
    fetchHealth: async () => {
      const response = await fetch(`http://127.0.0.1:${port}/__maestro`);
      return await response.json() as { kind: string; pid: number; build?: string };
    },
    clock: { now: Date.now, sleep: async () => undefined },
  });
  assert.equal(result.pid, process.pid);
  assert.equal(spawned, 0);
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'serve-host.json'), 'utf8')).pid, process.pid);
  const otherPort = await reservePort();
  const other = createServer();
  await new Promise<void>((done) => other.listen(otherPort, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => other.close(() => done())));
  await assert.rejects(ensureServeHost({
    stateDir: tempDir('maestro-serve-host-conflict-'), port: otherPort, entry: '/caller/src/cli/main.ts',
    spawn: async () => { throw new Error('unexpected spawn'); }, kill: async () => undefined,
    isAlive: () => false, ownsProcess: () => false,
    fetchHealth: async () => { throw new Error('not a host'); },
    clock: { now: Date.now, sleep: async () => undefined },
  }), /occupied by another process/);
});

test('#419 a stale serve-host record whose pid was reused is removed instead of blocking startup', async () => {
  const stateDir = tempDir('maestro-serve-host-stale-pid-');
  const port = await reservePort();
  const record = join(stateDir, 'serve-host.json');
  const foreignPid = 990_001;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(record, JSON.stringify({ pid: foreignPid, port }));
  let spawned = false;
  const killed: number[] = [];
  const result = await ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts',
    spawn: async () => { spawned = true; return { pid: 82 }; },
    kill: async (pid) => { killed.push(pid); },
    isAlive: (pid) => pid === foreignPid || pid === 82,
    ownsProcess: (pid) => pid === 82,
    fetchHealth: async () => {
      if (!spawned) throw new Error('host absent');
      return { kind: 'maestro-serve-host', pid: 82, ready: true };
    },
    clock: { now: () => 1_000, sleep: async () => undefined },
  });
  assert.equal(result.pid, 82);
  assert.equal(spawned, true);
  assert.deepEqual(killed, [], 'the foreign pid must not be killed');
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).pid, 82);
});

test('S12 lost register response is safely retried and the project store closes after its final proxy unregister', async (t) => {
  const stateDir = tempDir('maestro-serve-host-s12b-');
  const opened: string[] = [];
  const closed: string[] = [];
  const host = await createServeHost({
    ...baseOptions(stateDir, await reservePort()),
    openProjectStore: async (main) => { opened.push(main); return { main }; },
    closeProjectStore: async (main) => { closed.push(main); },
  });
  t.after(() => host.close());
  const root = tempDir('maestro-proj-');
  const item = await registration(root, { proxyTarget: 'http://127.0.0.1:5173' });
  const first = await host.register(item);
  const retry = await host.register(item);
  assert.equal(retry.started, false);
  assert.equal(first.port, retry.port);
  await host.unregister(item.root);
  assert.deepEqual(closed, [item.main]);
});

/** Queue one control call and resolve once the server has accepted it, before its response. */
async function enqueueControl(
  port: number, token: string, method: 'GET' | 'PUT' | 'DELETE', body?: unknown,
): Promise<{ response: Promise<{ status: number; body: unknown }> }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  let onStart: (message: unknown) => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const accepted = new Promise<void>((resolve, reject) => {
    onStart = (message: unknown) => {
      const localPort = (message as { socket?: { localPort?: number } }).socket?.localPort;
      if (localPort !== port) return;
      diagnosticsChannel.unsubscribe('http.server.request.start', onStart);
      if (timer) clearTimeout(timer);
      resolve();
    };
    diagnosticsChannel.subscribe('http.server.request.start', onStart);
    timer = setTimeout(() => reject(new Error(`control ${method} was not accepted during replay`)), 2000);
  });
  const response = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, method, path: '/__maestro/registrations',
      headers: {
        authorization: `Bearer ${token}`,
        ...(payload === undefined
          ? { 'content-length': '0' }
          : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* control errors are plain text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(payload ?? '');
  });
  try {
    await accepted;
    // Request `end` queues the ordered control call before the next check-phase turn.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    if (timer) clearTimeout(timer);
    diagnosticsChannel.unsubscribe('http.server.request.start', onStart);
  }
  return { response };
}

test('startup replay applies the saved registry before control reads or mutations', async (t) => {
  const stateDir = tempDir('maestro-serve-host-replay-race-');
  const port = await reservePort();
  const one = realProject('replay-race-one');
  const two = realProject('replay-race-two');
  t.after(() => { one.store.close(); two.store.close(); });
  const regOne = await registration(one.root, { proxyTarget: 'http://127.0.0.1:9', slug: 'one' });
  const regTwo = await registration(two.root);
  const putReg = await registration(tempDir('maestro-serve-host-replay-put-'));
  writeFileSync(join(stateDir, 'serve-host-registry.json'), JSON.stringify({ version: 1, registrations: [regOne, regTwo] }));
  let releaseFirst = () => {};
  const firstItem = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let markStarted = () => {};
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let stalled = false;
  const creating = createServeHost({
    ...baseOptions(stateDir, port),
    openProjectStore: async (main) => {
      if (!stalled && main === one.root) {
        stalled = true;
        markStarted();
        await firstItem;
      }
      return { main };
    },
    closeProjectStore: async () => undefined,
  });
  t.after(() => {
    releaseFirst();
    return creating.then((host) => host.close()).catch(() => undefined);
  });
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => { startupTimer = setTimeout(() => reject(new Error('replay did not reach the first registration')), 2000); }),
    ]);
  } finally { if (startupTimer) clearTimeout(startupTimer); }
  const token = readFileSync(join(stateDir, 'serve-host.token'), 'utf8').trim();
  const listed = await enqueueControl(port, token, 'GET');
  const removed = await enqueueControl(port, token, 'DELETE', { root: regTwo.root });
  const added = await enqueueControl(port, token, 'PUT', putReg);
  releaseFirst();
  const host = await creating;
  const [get, deleted, put] = await Promise.all([listed.response, removed.response, added.response]);
  assert.equal(get.status, 200, String(get.body));
  assert.deepEqual((get.body as { registrations: ServeHostRegistration[] }).registrations.map((item) => item.root), [regOne.root, regTwo.root]);
  assert.equal(deleted.status, 200, String(deleted.body));
  assert.deepEqual(deleted.body, { stopped: true, proxyStopped: false });
  assert.equal(put.status, 200, String(put.body));
  const persisted = JSON.parse(readFileSync(join(stateDir, 'serve-host-registry.json'), 'utf8')) as { registrations: ServeHostRegistration[] };
  assert.deepEqual(persisted.registrations.map((item) => item.root), [regOne.root, putReg.root]);
  assert.deepEqual((await host.registrations()).map((item) => item.root), [regOne.root, putReg.root]);
});

const replayStallMs = 1_600;

function wallClock() {
  return { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
}

async function waitFor(label: string, ready: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(label);
}

async function hostHealth(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/__maestro`, { signal: AbortSignal.timeout(500) });
  if (!response.ok) throw new Error(`serve host health failed: ${response.status}`);
  const value = await response.json() as { kind?: string; pid: number; build?: string | null; ready?: boolean };
  if (value.kind !== 'maestro-serve-host') throw new Error('serve host identity mismatch');
  return value;
}

async function restartReport(stateDir: string, port: number) {
  const token = readFileSync(join(stateDir, 'serve-host.token'), 'utf8').trim();
  const response = await fetch(`http://127.0.0.1:${port}/__maestro/registrations`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(1500),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as { registrations: ServeHostRegistration[]; errors: Record<string, string> };
}

/** A real host whose startup replay blocks inside openProjectStore until release. */
async function stallReplay(t: TestContext, marker: string) {
  const stateDir = tempDir(`maestro-serve-host-${marker}-`);
  const port = await reservePort();
  mkdirSync(stateDir, { recursive: true });
  const project = realProject(marker);
  t.after(() => project.store.close());
  const saved = await registration(project.root, { proxyTarget: 'http://127.0.0.1:9', slug: 'slow' });
  writeFileSync(join(stateDir, 'serve-host-registry.json'), JSON.stringify({ version: 1, registrations: [saved] }));
  let releaseReplay = () => {};
  const gate = new Promise<void>((resolve) => { releaseReplay = resolve; });
  let replayEntered = false;
  let creating: ReturnType<typeof createServeHost> | undefined;
  const start = () => {
    creating = createServeHost({
      ...baseOptions(stateDir, port),
      openProjectStore: async (main) => {
        replayEntered = true;
        await gate;
        return { main };
      },
      closeProjectStore: async () => undefined,
    });
    return creating;
  };
  t.after(() => {
    releaseReplay();
    return creating?.then((host) => host.close()).catch(() => undefined);
  });
  return { stateDir, port, saved, start, release: () => releaseReplay(), entered: () => replayEntered };
}

test('ensureServeHost waits for a spawned host whose startup replay outlasts the control timeout', async (t) => {
  const stalled = await stallReplay(t, 'replay-spawn-wait');
  let settled = false;
  let started = false;
  const options = {
    stateDir: stalled.stateDir, port: stalled.port, entry: '/caller/src/cli/main.ts',
    spawn: async () => {
      if (started) throw new Error('spawned a second host');
      started = true;
      stalled.start();
      return { pid: process.pid };
    },
    kill: async () => { throw new Error('killed a host that was still replaying'); },
    isAlive: (pid: number) => pid === process.pid,
    ownsProcess: () => true,
    fetchHealth: hostHealth,
    clock: wallClock(),
  };
  const ensuring = ensureServeHost(options).then((value) => { settled = true; return value; });
  await waitFor('replay did not reach openProjectStore', stalled.entered);
  const identity = await hostHealth(stalled.port);
  assert.equal(identity.pid, process.pid);
  assert.equal(identity.kind, 'maestro-serve-host');
  await new Promise((resolve) => setTimeout(resolve, replayStallMs));
  assert.equal(settled, false, 'ensureServeHost returned before startup replay finished');
  assert.equal(identity.ready, false);
  stalled.release();
  const ensured = await ensuring;
  assert.equal(ensured.pid, process.pid);
  const report = await restartReport(stalled.stateDir, stalled.port);
  assert.deepEqual(report.registrations.map((item) => item.root), [stalled.saved.root]);
  assert.deepEqual(report.errors, {});
  const extra = await registration(tempDir('maestro-serve-host-replay-spawn-extra-'));
  const registered = await registerServeHost({ ...options, registration: extra });
  assert.equal(registered.started, true);
  assert.equal(registered.pid, process.pid);
});

test('ensureServeHost waits for an existing host that is still replaying and does not replace it', async (t) => {
  const stalled = await stallReplay(t, 'replay-adopt-wait');
  const creating = stalled.start();
  await waitFor('replay did not reach openProjectStore', stalled.entered);
  const identity = await hostHealth(stalled.port);
  assert.equal(identity.pid, process.pid);
  assert.equal(identity.kind, 'maestro-serve-host');
  let settled = false;
  let spawned = 0;
  const killed: number[] = [];
  const options = {
    stateDir: stalled.stateDir, port: stalled.port, entry: '/caller/src/cli/main.ts',
    spawn: async () => { spawned++; throw new Error('replaced a replaying host'); },
    kill: async (pid: number) => { killed.push(pid); },
    isAlive: (pid: number) => pid === process.pid,
    ownsProcess: () => true,
    fetchHealth: hostHealth,
    clock: wallClock(),
  };
  const ensuring = ensureServeHost(options).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setTimeout(resolve, replayStallMs));
  assert.equal(settled, false, 'ensureServeHost returned before startup replay finished');
  assert.equal(identity.ready, false);
  assert.equal(spawned, 0);
  assert.deepEqual(killed, []);
  stalled.release();
  const ensured = await ensuring;
  assert.equal(ensured.pid, process.pid);
  const extra = await registration(tempDir('maestro-serve-host-replay-adopt-extra-'));
  const registered = await registerServeHost({ ...options, registration: extra });
  assert.equal(registered.started, true);
  const report = await restartReport(stalled.stateDir, stalled.port);
  assert.deepEqual(report.registrations.map((item) => item.root).sort(), [stalled.saved.root, extra.root].sort());
  assert.deepEqual(report.errors, {});
  assert.equal(spawned, 0);
  await creating;
});

test('a live owner keeps the startup lock until it is older than the stale threshold', async () => {
  const stateDir = tempDir('maestro-serve-host-lock-live-');
  const port = await reservePort();
  const lock = join(stateDir, 'serve-host.json.lock');
  mkdirSync(stateDir, { recursive: true });
  const ownerPid = 424242;
  writeFileSync(lock, String(ownerPid));
  const staleWall = new Date(Date.now() - 45_000);
  utimesSync(lock, staleWall, staleWall);
  const mtime = statSync(lock).mtimeMs;
  assert.ok(Date.now() - mtime > 30_000, 'fixture lock is inside the old steal window');
  let stillOwned = false;
  let released = false;
  const killed: number[] = [];
  const result = await ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts',
    spawn: async () => ({ pid: 77 }),
    kill: async (pid) => { killed.push(pid); },
    isAlive: (pid) => pid === ownerPid || pid === 77,
    ownsProcess: () => true,
    fetchHealth: async () => ({ kind: 'maestro-serve-host', pid: 77, ready: true }),
    clock: {
      now: () => mtime + 29_000,
      sleep: async () => {
        if (released) return;
        released = true;
        try { stillOwned = readFileSync(lock, 'utf8') === String(ownerPid); } catch { stillOwned = false; }
        rmSync(lock, { force: true });
      },
    },
  });
  assert.equal(stillOwned, true, 'a live owner was stolen before the stale threshold');
  assert.equal(result.pid, 77);
  assert.deepEqual(killed, []);
});

test('releasing the startup lock leaves a lock another caller has taken over', async () => {
  const stateDir = tempDir('maestro-serve-host-lock-handoff-');
  const port = await reservePort();
  const lock = join(stateDir, 'serve-host.json.lock');
  const otherPid = 888888;
  let spawned = false;
  const result = await ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts',
    spawn: async () => {
      writeFileSync(lock, String(otherPid));
      spawned = true;
      return { pid: 70 };
    },
    kill: async () => { throw new Error('unexpected kill'); },
    isAlive: (pid) => pid === 70,
    ownsProcess: () => true,
    fetchHealth: async () => {
      if (!spawned) throw new Error('host absent');
      return { kind: 'maestro-serve-host', pid: 70, ready: true };
    },
    clock: { now: () => 1_000, sleep: async () => undefined },
  });
  assert.equal(result.pid, 70);
  assert.equal(existsSync(lock), true, 'startup must not delete a lock it no longer owns');
  assert.equal(readFileSync(lock, 'utf8'), String(otherPid));
});

test('slow-stop and replay both fit in one startup deadline', async () => {
  const stateDir = tempDir('maestro-serve-host-stop-and-ready-');
  const port = await reservePort();
  let now = 0;
  const oldPid = 41;
  const newPid = 42;
  let stopping = false;
  let spawned = false;
  const killed: number[] = [];
  const result = await ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts', restart: true,
    spawn: async () => { spawned = true; return { pid: newPid }; },
    kill: async (pid) => { killed.push(pid); stopping = true; },
    isAlive: (pid) => pid === oldPid ? !stopping || now < 15_000 : pid === newPid && spawned,
    ownsProcess: () => true,
    fetchHealth: async () => spawned
      ? { kind: 'maestro-serve-host', pid: newPid, ready: now >= 30_000 }
      : { kind: 'maestro-serve-host', pid: oldPid, ready: true },
    clock: { now: () => now, sleep: async (ms) => { now += ms; } },
  });
  assert.equal(result.pid, newPid);
  assert.deepEqual(killed, [oldPid]);
  assert.ok(now >= 30_000 && now < 40_000, `finished at ${now}ms`);
});

test('a spawned host that never becomes ready is killed when the startup deadline passes', async () => {
  const stateDir = tempDir('maestro-serve-host-kill-unready-');
  const port = await reservePort();
  const lock = join(stateDir, 'serve-host.json.lock');
  let now = 0;
  let spawned = false;
  const killed: number[] = [];
  await assert.rejects(ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts',
    spawn: async () => { spawned = true; return { pid: 81 }; },
    kill: async (pid) => { killed.push(pid); },
    isAlive: () => true,
    ownsProcess: () => true,
    fetchHealth: async () => {
      if (!spawned) throw new Error('host absent');
      return { kind: 'maestro-serve-host', pid: 81, ready: false };
    },
    clock: { now: () => now, sleep: async (ms) => { now += ms; } },
  }), /did not become healthy/);
  assert.deepEqual(killed, [81]);
  assert.equal(existsSync(lock), false);
});

test('an adopted host that never becomes ready is killed on timeout when this process owns it', async () => {
  const stateDir = tempDir('maestro-serve-host-kill-adopted-');
  const port = await reservePort();
  let now = 0;
  let spawned = 0;
  const killed: number[] = [];
  const checks: Array<{ pid: number; kind: string }> = [];
  await assert.rejects(ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts',
    spawn: async () => { spawned++; throw new Error('spawned over an adopted host'); },
    kill: async (pid) => { killed.push(pid); },
    isAlive: () => true,
    ownsProcess: (pid, kind) => { checks.push({ pid, kind }); return pid === 64 && kind === '_serve-host'; },
    fetchHealth: async () => ({ kind: 'maestro-serve-host', pid: 64, ready: false }),
    clock: { now: () => now, sleep: async (ms) => { now += ms; } },
  }), /serve host pid 64 did not become ready/);
  assert.deepEqual(killed, [64]);
  assert.deepEqual(checks, [{ pid: 64, kind: '_serve-host' }]);
  assert.equal(spawned, 0);
  assert.equal(existsSync(join(stateDir, 'serve-host.json')), false);
});

test('an adopted host that never becomes ready is left running when this process does not own it', async () => {
  const stateDir = tempDir('maestro-serve-host-keep-foreign-');
  const port = await reservePort();
  let now = 0;
  let spawned = 0;
  const killed: number[] = [];
  await assert.rejects(ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts',
    spawn: async () => { spawned++; throw new Error('spawned over a foreign host'); },
    kill: async (pid) => { killed.push(pid); },
    isAlive: () => true,
    ownsProcess: () => false,
    fetchHealth: async () => ({ kind: 'maestro-serve-host', pid: 65, ready: false }),
    clock: { now: () => now, sleep: async (ms) => { now += ms; } },
  }), /serve host pid 65 did not become ready/);
  assert.deepEqual(killed, []);
  assert.equal(spawned, 0);
});

test('a reused host with no ready field is settled immediately', async () => {
  const stateDir = tempDir('maestro-serve-host-legacy-ready-');
  const port = await reservePort();
  let now = 0;
  let slept = 0;
  let spawned = 0;
  const result = await ensureServeHost({
    stateDir, port, entry: '/older/src/cli/main.ts', build: '2026-01-a',
    spawn: async () => { spawned++; throw new Error('replaced a legacy host'); },
    kill: async () => { throw new Error('killed a legacy host'); },
    isAlive: (pid) => pid === 64,
    ownsProcess: () => false,
    fetchHealth: async () => ({ kind: 'maestro-serve-host', pid: 64, build: '2026-02-b' }),
    clock: { now: () => now, sleep: async (ms) => { slept += ms; now += ms; } },
  });
  assert.equal(result.pid, 64);
  assert.equal(result.build, '2026-02-b');
  assert.equal(spawned, 0);
  assert.equal(slept, 0);
});

test('a proxy target that is not http is rejected', async (t) => {
  const stateDir = tempDir('maestro-serve-host-https-target-');
  const host = await createServeHost({
    ...baseOptions(stateDir, await reservePort()),
    openProjectStore: async (main) => ({ main }),
    closeProjectStore: async () => undefined,
  });
  t.after(() => host.close());
  const root = tempDir('maestro-serve-host-https-root-');
  await assert.rejects(host.register({
    root, main: root, branch: 'feat/test', docsPort: await reservePort(),
    proxy: { proxyPort: await reservePort(), target: 'https://127.0.0.1:5173', slug: 'demo' },
  }), /invalid proxy target/);
});

test('a failed replacement keeps the previous registration when restoring it also fails', async (t) => {
  const stateDir = tempDir('maestro-serve-host-restore-failed-');
  const port = await reservePort();
  let opens = 0;
  const host = await createServeHost({
    ...baseOptions(stateDir, port),
    openProjectStore: async (main) => {
      opens++;
      if (opens > 1) throw new Error('store unavailable');
      return { main };
    },
    closeProjectStore: async () => undefined,
  });
  t.after(() => host.close());
  const root = tempDir('maestro-serve-host-restore-root-');
  const previous = await registration(root, { proxyTarget: 'http://127.0.0.1:9', slug: 'demo' });
  await host.register(previous);
  const replacement = await registration(root, { proxyTarget: 'http://127.0.0.1:9', slug: 'next' });
  await assert.rejects(host.register(replacement), /store unavailable/);
  const other = await registration(tempDir('maestro-serve-host-restore-other-'));
  await host.register(other);
  const persisted = JSON.parse(readFileSync(join(stateDir, 'serve-host-registry.json'), 'utf8')) as { registrations: ServeHostRegistration[] };
  assert.deepEqual(persisted.registrations.find((item) => item.root === root), previous);
  assert.equal(persisted.registrations.some((item) => item.root === other.root), true);
  const token = readFileSync(join(stateDir, 'serve-host.token'), 'utf8').trim();
  const response = await host.control(new Request(`http://127.0.0.1:${port}/__maestro/registrations`, {
    headers: { authorization: `Bearer ${token}` },
  }));
  assert.equal(response.status, 200);
  const body = await response.json() as { errors: Record<string, string> };
  assert.match(body.errors[root] ?? '', /store unavailable/);
});
