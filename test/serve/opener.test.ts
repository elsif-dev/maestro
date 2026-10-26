import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { main } from '../../src/cli/main.ts';
import { makeProject } from '../helpers/project.ts';
import { tempDir } from '../helpers/tmp.ts';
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

test('system opener settles before a Node caller exits for quick and long-lived commands', () => {
  const dir = tempDir('maestro-opener-');
  const browser = join(dir, 'browser.mjs');
  const caller = join(dir, 'caller.mjs');
  const pidFile = join(dir, 'browser.pid');
  const openerUrl = pathToFileURL(join(process.cwd(), 'src/serve/opener.ts')).href;
  writeFileSync(browser, 'if (process.argv[2] === "long") setTimeout(() => {}, 5000);\n');
  writeFileSync(caller, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { systemOpener } from ${JSON.stringify(openerUrl)};
const spawnBrowser = (cmd, args, options) => {
  const child = spawn(cmd, args, options);
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  return child;
};
const result = await systemOpener({ BROWSER: ${JSON.stringify(`${process.execPath} ${browser}`)} + ' ' + process.argv[2] }, process.platform, spawnBrowser, 300)('https://example.test/x');
console.log(result);
`);
  try {
    for (const mode of ['quick', 'long']) {
      const run = spawnSync(process.execPath, [caller, mode], { encoding: 'utf8', timeout: 3000 });
      try {
        assert.equal(run.status, 0, `${mode}: ${run.stderr}`);
        assert.equal(run.stdout.trim(), 'true');
        assert.doesNotMatch(run.stderr, /unsettled top-level await/i);
      } finally {
        if (existsSync(pidFile)) {
          try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* Already exited. */ }
          rmSync(pidFile);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('open CLI awaits a delayed opener and prints its result', async () => {
  const project = makeProject();
  let stdout = '';
  let stderr = '';
  const stream = (write: (value: string) => void) => new Writable({
    write(chunk, _encoding, done) { write(chunk.toString()); done(); },
  });
  const io = {
    cwd: project.root,
    env: project.ctx().env,
    stdout: stream(value => { stdout += value; }),
    stderr: stream(value => { stderr += value; }),
    hasDisplay: true,
    opener: async () => { await new Promise(resolve => setTimeout(resolve, 30)); return true; },
  };
  try {
    assert.equal(await main(['open', 'https://example.test/x'], io), 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { url: 'https://example.test/x', opened: true, via: 'browser' });
  } finally {
    await main(['serve', '--stop'], { ...io, stdout: stream(() => {}), stderr: stream(() => {}) });
    project.store.close();
  }
});
