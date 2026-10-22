import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDocsServer, resolveDocsPath } from '../../src/serve/server.ts';
import { tempDir } from '../helpers/tmp.ts';

const csp = "default-src 'self' 'unsafe-inline'; connect-src 'self'";

test('serves docs and mockups with live reload but no legacy feedback controls', async () => {
  const root = tempDir('maestro-serve-');
  const docs = join(root, '.maestro/docs');
  const mockups = join(docs, 'features/demo/F1-x/mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(docs, 'guide.md'), '# Guide\n</textarea><script>alert(1)</script>');
  writeFileSync(join(docs, 'features/demo/F1-x/ux.md'), '# Screens\n## Checkout Screen\nMockup: checkout.html');
  writeFileSync(join(mockups, 'checkout.html'), '<html><body><h1>Checkout</h1></body></html>');
  writeFileSync(join(mockups, 'plain.html'), '<h1>Plain</h1>');
  mkdirSync(join(mockups, 'folder.html'));
  writeFileSync(join(mockups, 'style.css'), 'body { color: red }');
  mkdirSync(join(mockups, 'assets'));
  writeFileSync(join(mockups, 'assets/x.css'), 'body { color: blue }');
  for (const [file, body] of [['app.js', 'void 0'], ['icon.svg', '<svg/>'], ['pixel.png', 'png'], ['photo.jpg', 'jpg'], ['data.json', '{}']] as const) {
    writeFileSync(join(mockups, file), body);
  }
  writeFileSync(join(root, 'secret.html'), 'SECRET');
  symlinkSync(join(root, 'secret.html'), join(mockups, 'escape.html'));
  const server = createDocsServer({ root, env: {} });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const get = (path: string, host?: string) => new Promise<{ status: number; type: string; csp?: string; body: string }>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, headers: host ? { Host: host } : {}, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), csp: res.headers['content-security-policy'], body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
  try {
    const health = await get('/__maestro');
    assert.equal(health.status, 200);
    assert.match(health.type, /application\/json/);
    assert.deepEqual(JSON.parse(health.body), { ok: true, root, pid: process.pid });

    assert.equal((await get('/docs/guide.md', 'evil.test')).status, 403);
    assert.equal((await get('/docs/guide.md', `localhost:${port}`)).status, 200);
    const index = await get('/mockups/demo/F1-x/');
    assert.equal(index.status, 200);
    assert.match(index.type, /text\/html/);
    assert.match(index.body, /<a href="\/mockups\/demo\/F1-x\/checkout\.html">Checkout Screen<\/a>/);
    assert.match(index.body, /plain\.html/);
    assert.doesNotMatch(index.body, /folder\.html/);

    const mockup = await get('/mockups/demo/F1-x/checkout.html');
    assert.equal(mockup.status, 200);
    assert.match(mockup.type, /text\/html/);
    assert.equal(mockup.csp, csp);
    assert.equal(mockup.body.match(/new EventSource\("\/events"\)/g)?.length, 1);
    assert.doesNotMatch(mockup.body, /maestro-feedback|>Feedback<|>Pin<|fetch\('\/feedback'/);
    assert.ok(mockup.body.indexOf('new EventSource') < mockup.body.indexOf('</body>'));
    const plain = await get('/mockups/demo/F1-x/plain.html');
    assert.equal(plain.body.match(/new EventSource/g)?.length, 1);
    const css = await get('/mockups/demo/F1-x/style.css');
    assert.equal(css.status, 200);
    assert.match(css.type, /text\/css/);
    assert.equal(css.body, 'body { color: red }');
    assert.equal((await get('/mockups/demo/F1-x/assets/x.css')).body, 'body { color: blue }');
    for (const [file, type, body] of [
      ['app.js', 'text/javascript', 'void 0'], ['icon.svg', 'image/svg+xml', '<svg/>'],
      ['pixel.png', 'image/png', 'png'], ['photo.jpg', 'image/jpeg', 'jpg'],
      ['data.json', 'application/json', '{}'],
    ]) {
      const asset = await get(`/mockups/demo/F1-x/${file}`);
      assert.equal(asset.status, 200, file);
      assert.ok(asset.type.startsWith(type), file);
      assert.equal(asset.body, body, file);
    }

    const page = await get('/docs/guide.md');
    assert.equal(page.status, 200);
    assert.match(page.type, /text\/html/);
    assert.equal(page.csp, undefined);
    assert.match(page.body, /<h1 id="guide">Guide<\/h1>/);
    assert.match(page.body, /&lt;\/textarea&gt;&lt;script&gt;/);
    assert.doesNotMatch(page.body, /<\/textarea><script>/);
    assert.equal(page.body.match(/new EventSource/g)?.length, 1);
    assert.doesNotMatch(page.body, /maestro-feedback|>Feedback<|>Pin<|fetch\('\/feedback'/);
    const post = await new Promise<number>((resolve, reject) => {
      request({ hostname: '127.0.0.1', port, path: '/feedback', method: 'POST' }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode ?? 0));
      }).on('error', reject).end('{}');
    });
    assert.equal(post, 404);

    const originalRead = fs.readFileSync;
    try {
      fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
        if (path === join(docs, 'guide.md')) throw Object.assign(new Error('file disappeared'), { code: 'ENOENT' });
        return Reflect.apply(originalRead, fs, [path, ...args]);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      assert.equal((await get('/docs/guide.md')).status, 404);
      assert.equal((await get('/__maestro')).status, 200);
      fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
        if (path === join(docs, 'guide.md')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return Reflect.apply(originalRead, fs, [path, ...args]);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      assert.equal((await get('/docs/guide.md')).status, 500);
      assert.equal((await get('/__maestro')).status, 200);
    } finally {
      fs.readFileSync = originalRead;
      syncBuiltinESMExports();
    }

    for (const path of ['/mockups/demo/F1-x/../secret.html', '/mockups/demo/F1-x/%2e%2e/secret.html', '/mockups/demo/F1-x/%252e%252e/secret.html', '/mockups/demo/F1-x//etc/passwd', '/mockups/demo/F1-x/escape.html', '/docs/../secret.md', '/missing']) {
      assert.equal((await get(path)).status, 404, path);
    }
    assert.equal(resolveDocsPath(root, '/etc/passwd'), null);
    assert.equal(resolveDocsPath(root, '/mockups/cart/%252e%252e/secret.html'), null);
    assert.equal(resolveDocsPath(root, '/mockups/cart/%00bad'), null);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
