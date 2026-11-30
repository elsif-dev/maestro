import assert from 'node:assert/strict';
import { Agent, request as httpRequest } from 'node:http';
import { connect, type Socket } from 'node:net';
import { test } from 'node:test';
import { closeServeHostWithin, createServeHost } from '../../src/serve/host.ts';
import { ensureServeHost } from '../../src/serve/host-lifecycle.ts';
import { createUpstream, listen, close } from '../helpers/upstream.ts';
import { reservePort } from '../helpers/ports.ts';
import { tempDir } from '../helpers/tmp.ts';

const within = <T>(promise: Promise<T>, ms: number, what: string) => Promise.race([
  promise,
  new Promise<never>((_, fail) => setTimeout(() => fail(new Error(`${what} did not settle within ${ms}ms`)), ms).unref()),
]);

function openSse(port: number, path: string): Promise<() => void> {
  return new Promise((ok, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      res.once('data', () => ok(() => req.destroy()));
      res.on('error', () => undefined);
    });
    req.on('error', (error) => { if (!req.destroyed) fail(error); });
    req.end();
  });
}

function openUpgrade(port: number): Promise<Socket> {
  return new Promise((ok, fail) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    });
    socket.once('data', (chunk) => (String(chunk).startsWith('HTTP/1.1 101') ? ok(socket) : fail(new Error(String(chunk)))));
    socket.on('error', () => undefined);
  });
}

test('#362 host close ends open keep-alive, SSE and upgraded connections instead of waiting for them', async (t) => {
  const stateDir = tempDir('maestro-serve-host-shutdown-');
  const hostPort = await reservePort();
  const upstream = createUpstream((_req, res) => { res.end('ok'); });
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));
  const root = tempDir('maestro-serve-host-shutdown-root-');
  const host = await createServeHost({ stateDir, port: hostPort, clock: { now: Date.now, sleep: async () => undefined } });
  const docsPort = await reservePort(), proxyPort = await reservePort();
  await host.register({ root, main: root, branch: 'fix/362', docsPort,
    proxy: { proxyPort, target: `http://127.0.0.1:${upstreamPort}`, slug: 'demo' } });

  const agent = new Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const keepAlive = (port: number) => new Promise<void>((ok, fail) => {
    httpRequest({ host: '127.0.0.1', port, path: '/__maestro', agent, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      res.resume(); res.on('end', ok);
    }).on('error', fail).end();
  });
  await keepAlive(hostPort);
  await keepAlive(proxyPort);
  const endSse = await openSse(docsPort, '/events');
  const upgraded = await openUpgrade(proxyPort);
  t.after(() => { endSse(); upgraded.destroy(); });

  const upgradedClosed = new Promise<void>((ok) => upgraded.once('close', () => ok()));
  await within(host.close(), 2000, 'host.close()');
  await within(upgradedClosed, 2000, 'upgraded proxy socket close');
});

test('#362 the shutdown handler exits even when close never settles', async () => {
  const exits: number[] = [];
  const started = Date.now();
  await closeServeHostWithin({ close: () => new Promise<void>(() => {}) }, 50, (code) => { exits.push(code); });
  assert.deepEqual(exits, [0]);
  assert.ok(Date.now() - started < 1000);
});

test('#362 the shutdown handler exits once after a prompt close', async () => {
  const exits: number[] = [];
  await closeServeHostWithin({ close: async () => undefined }, 5000, (code) => { exits.push(code); });
  assert.deepEqual(exits, [0]);
});

test('#362 an upgrade escalates to a forced kill when the old host ignores SIGTERM', async () => {
  const stateDir = tempDir('maestro-serve-host-force-kill-');
  const port = await reservePort();
  let now = 0;
  const oldPid = 185272, newPid = 185300;
  let killedHard = false, spawned = false;
  const signals: string[] = [];
  const result = await ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts', build: '2026-11-29T20:00:00.000Z-new',
    spawn: async () => { spawned = true; return { pid: newPid }; },
    kill: async (pid) => { signals.push(`TERM ${pid}`); },
    forceKill: async (pid) => { signals.push(`KILL ${pid}`); killedHard = true; },
    isAlive: (pid) => pid === oldPid ? !killedHard : pid === newPid && spawned,
    ownsProcess: () => true,
    fetchHealth: async () => spawned
      ? { kind: 'maestro-serve-host', pid: newPid, build: '2026-11-29T20:00:00.000Z-new', ready: true }
      : { kind: 'maestro-serve-host', pid: oldPid, build: '2026-11-29T16:05:00.580Z-old', ready: true },
    clock: { now: () => now, sleep: async (ms) => { now += ms; } },
  });
  assert.equal(result.pid, newPid);
  assert.deepEqual(signals, [`TERM ${oldPid}`, `KILL ${oldPid}`]);
  assert.ok(now < 20_000, `force kill came only at ${now}ms`);
});

test('#362 a host that stops on SIGTERM is never force killed', async () => {
  const stateDir = tempDir('maestro-serve-host-no-force-kill-');
  const port = await reservePort();
  let now = 0, stopping = false, spawned = false;
  const signals: string[] = [];
  await ensureServeHost({
    stateDir, port, entry: '/caller/src/cli/main.ts', restart: true,
    spawn: async () => { spawned = true; return { pid: 2 }; },
    kill: async (pid) => { signals.push(`TERM ${pid}`); stopping = true; },
    forceKill: async (pid) => { signals.push(`KILL ${pid}`); },
    isAlive: (pid) => pid === 1 ? !stopping || now < 1000 : spawned,
    ownsProcess: () => true,
    fetchHealth: async () => ({ kind: 'maestro-serve-host', pid: spawned ? 2 : 1, ready: true }),
    clock: { now: () => now, sleep: async (ms) => { now += ms; } },
  });
  assert.deepEqual(signals, ['TERM 1']);
});
