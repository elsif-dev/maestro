import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { browserCommand, hasDisplay, systemOpener } from '../../src/serve/opener.ts';

const url = 'http://127.0.0.1:1234/docs/a.md';

test('display detection uses the injected environment and platform', () => {
  assert.equal(hasDisplay({}, 'darwin'), true);
  assert.equal(hasDisplay({}, 'win32'), true);
  assert.equal(hasDisplay({}, 'linux'), false);
  assert.equal(hasDisplay({ DISPLAY: ':0' }, 'linux'), true);
  assert.equal(hasDisplay({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), true);
});

test('browser command chooses the first BROWSER entry and preserves leading arguments', () => {
  assert.deepEqual(browserCommand({ BROWSER: 'firefox' }, 'linux', url), { cmd: 'firefox', args: [url] });
  assert.deepEqual(browserCommand({ BROWSER: ':firefox --private-window:chromium' }, 'linux', url), { cmd: 'firefox', args: ['--private-window', url] });
  assert.deepEqual(browserCommand({}, 'darwin', url), { cmd: 'open', args: [url] });
  assert.deepEqual(browserCommand({}, 'win32', url), { cmd: 'cmd', args: ['/c', 'start', '', url] });
  assert.deepEqual(browserCommand({}, 'linux', url), { cmd: 'xdg-open', args: [url] });
});

test('system opener spawns detached through the injected function and reports failures', async () => {
  const calls: unknown[][] = [];
  const spawnFn = ((...args: unknown[]) => {
    calls.push(args);
    const child = new EventEmitter();
    Object.assign(child, { unref() {}, pid: 123 });
    queueMicrotask(() => { child.emit('spawn'); child.emit('close', 0); });
    return child;
  }) as Parameters<typeof systemOpener>[2];
  assert.equal(await systemOpener({ BROWSER: 'firefox --private-window' }, 'linux', spawnFn)(url), true);
  assert.deepEqual(calls[0]?.slice(0, 2), ['firefox', ['--private-window', url]]);
  assert.equal((calls[0]?.[2] as { detached?: boolean }).detached, true);

  const failed = (() => { const child = new EventEmitter(); Object.assign(child, { unref() {} }); queueMicrotask(() => child.emit('error', new Error('missing'))); return child; }) as Parameters<typeof systemOpener>[2];
  assert.equal(await systemOpener({}, 'linux', failed)(url), false);
  const nonZero = (() => { const child = new EventEmitter(); Object.assign(child, { unref() {} }); queueMicrotask(() => child.emit('close', 1)); return child; }) as Parameters<typeof systemOpener>[2];
  assert.equal(await systemOpener({}, 'linux', nonZero)(url), false);
});

test('system opener succeeds after spawn when the browser remains running', async () => {
  const spawnFn = (() => {
    const child = new EventEmitter();
    Object.assign(child, { unref() {} });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }) as Parameters<typeof systemOpener>[2];
  const opener = systemOpener({}, 'linux', spawnFn, 10);
  const result = await Promise.race([
    opener(url),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100)),
  ]);
  assert.equal(result, true);
});
