import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from '../helpers/tmp.ts';

test('F10 S1 nested hybrid artifacts have a stable exact-byte digest', async () => {
  const { listRenderables, hashRenderables } = await import('../../src/ux/renderables.ts');
  const root = tempDir('maestro-f10-renderables-');
  const mockups = join(root, 'mockups');
  mkdirSync(join(mockups, 'nested'), { recursive: true });
  writeFileSync(join(mockups, 'screen.html'), '<h1>é</h1>\n');
  writeFileSync(join(mockups, 'nested', 'success.txt'), 'ok\r\n');
  writeFileSync(join(mockups, 'nested', 'error.ansi'), '\u001b[31mfailed\u001b[0m');
  mkdirSync(join(root, 'versions'), { recursive: true });
  writeFileSync(join(root, 'versions/v1'), 'snapshot');
  writeFileSync(join(mockups, 'style.css'), 'excluded');
  try {
    const fixture = JSON.parse(readFileSync(new URL('../fixtures/ux-renderables-digest.json', import.meta.url), 'utf8')) as { files: { path: string; sha256: string }[]; digest: string };
    // The canonical shared fixture is frozen by Task 2; these bytes define its nested hybrid tree.
    assert.deepEqual(listRenderables(mockups), ['nested/error.ansi', 'nested/success.txt', 'screen.html']);
    const result = hashRenderables(mockups);
    assert.deepEqual(result, fixture);
    assert.deepEqual(result.files, [
      { path: 'nested/error.ansi', sha256: createHash('sha256').update('\u001b[31mfailed\u001b[0m').digest('hex') },
      { path: 'nested/success.txt', sha256: createHash('sha256').update('ok\r\n').digest('hex') },
      { path: 'screen.html', sha256: createHash('sha256').update('<h1>é</h1>\n').digest('hex') },
    ]);
    assert.match(result.digest, /^[a-f0-9]{64}$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F10 S7 hashing refuses symlinked roots, nested directories, and files', async () => {
  const { hashRenderables, listRenderables } = await import('../../src/ux/renderables.ts');
  const root = tempDir('maestro-f10-symlink-');
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'nested'), { recursive: true });
  writeFileSync(join(outside, 'nested', 'a.html'), 'secret');
  try {
    const rootLink = join(root, 'root-link');
    symlinkSync(outside, rootLink);
    assert.throws(() => hashRenderables(rootLink));
    const mockups = join(root, 'mockups');
    mkdirSync(mockups);
    symlinkSync(join(outside, 'nested'), join(mockups, 'nested'));
    assert.throws(() => hashRenderables(mockups));
    assert.deepEqual(listRenderables(mockups), []);
    rmSync(join(mockups, 'nested'));
    symlinkSync(join(outside, 'nested', 'a.html'), join(mockups, 'a.html'));
    assert.throws(() => hashRenderables(mockups));
    assert.deepEqual(listRenderables(mockups), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F10 S12 index refs through a symlinked mockups root are unsafe', async () => {
  const { validateIndexRefs } = await import('../../src/ux/renderables.ts');
  const root = tempDir('maestro-f10-index-root-symlink-');
  const realMockups = join(root, 'real-mockups');
  mkdirSync(realMockups);
  writeFileSync(join(realMockups, 'screen.html'), '<h1>screen</h1>');
  const mockups = join(root, 'mockups');
  symlinkSync(realMockups, mockups);
  try {
    assert.deepEqual(validateIndexRefs(mockups, '- Screen — `mockups/screen.html`'), [
      { path: 'mockups/screen.html', line: 1, message: 'mockup is a symlink: mockups/screen.html' },
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#297 a missing mockups root hashes as zero renderables', async () => {
  const { hashRenderables } = await import('../../src/ux/renderables.ts');
  const root = tempDir('maestro-renderables-missing-');
  const empty = join(root, 'empty');
  mkdirSync(empty);
  const missing = hashRenderables(join(root, 'mockups'));
  assert.deepEqual(missing.files, []);
  assert.equal(missing.digest, hashRenderables(empty).digest);
});

test('#388 hashRenderables streams each file in chunks instead of reading it whole', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { hashRenderables } = await import('../../src/ux/renderables.ts');
  const root = tempDir('maestro-renderables-stream-');
  const mockups = join(root, 'mockups');
  mkdirSync(mockups, { recursive: true });
  const big = Buffer.alloc(3 * 1024 * 1024 + 17, 'ab');
  writeFileSync(join(mockups, 'big.html'), big);
  const original = fs.readFileSync;
  fs.readFileSync = (() => { throw new Error('readFileSync must not buffer a renderable'); }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    const result = hashRenderables(mockups);
    assert.deepEqual(result.files, [{ path: 'big.html', sha256: createHash('sha256').update(big).digest('hex') }]);
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});
