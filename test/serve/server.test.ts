import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { request } from 'node:http';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createDocsServer, resolveDocsPath } from '../../src/serve/server.ts';
import { tempDir } from '../helpers/tmp.ts';
import { commitInit, makeProject } from '../helpers/project.ts';

const csp = "default-src 'self' 'unsafe-inline'; connect-src 'self'";

test('oversized docs and deeply nested indexes fail only on their routes', async (t) => {
  const root = tempDir('maestro-bounded-docs-');
  const docs = join(root, '.maestro', 'docs');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'huge.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
  writeFileSync(join(docs, 'healthy.md'), '# Healthy');
  const server = createDocsServer({ root, env: {} });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  assert.equal((await fetch(`http://127.0.0.1:${port}/docs/huge.md?raw`)).status, 413);
  assert.equal((await fetch(`http://127.0.0.1:${port}/docs/healthy.md?raw`)).status, 200);
  let nested = docs;
  for (let i = 0; i < 18; i++) { nested = join(nested, `level-${i}`); mkdirSync(nested); }
  writeFileSync(join(nested, 'deep.md'), '# Deep');
  assert.equal((await fetch(`http://127.0.0.1:${port}/docs/`)).status, 413);
  assert.equal((await fetch(`http://127.0.0.1:${port}/__maestro`)).status, 200);
});

test('F10 S8-S9 both indexes list recursive renderables and .htm has HTML protections', async (t) => {
  const root = tempDir('maestro-f10-server-');
  const feature = join(root, '.maestro/docs/features/demo/F1-feature');
  const ux = join(root, '.maestro/docs/ux/demo');
  for (const folder of [join(feature, 'mockups/nested'), join(ux, 'mockups/nested'), join(ux, 'versions/v1')]) mkdirSync(folder, { recursive: true });
  for (const base of [join(feature, 'mockups'), join(ux, 'mockups')]) {
    writeFileSync(join(base, 'nested/page.htm'), '<h1>Nested</h1>');
    writeFileSync(join(base, 'nested/out.txt'), 'plain');
    writeFileSync(join(base, 'style.css'), 'secret asset');
  }
  writeFileSync(join(ux, 'ux.md'), '# UX\n## Screens and states\n- nested/page.htm\n');
  writeFileSync(join(ux, 'versions/v1/ux.md'), '# Version\n');
  const server = createDocsServer({ root, env: {} });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  const port = (server.address() as AddressInfo).port;
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
  const featureIndex = await (await get('/mockups/demo/F1-feature/')).text();
  const uxIndex = await (await get('/ux/demo/')).text();
  assert.match(featureIndex, /nested\/page\.htm/);
  assert.match(featureIndex, /nested\/out\.txt/);
  assert.doesNotMatch(featureIndex, /style\.css/);
  assert.match(uxIndex, /nested\/page\.htm/);
  assert.match(uxIndex, /nested\/out\.txt/);
  assert.doesNotMatch(uxIndex, /style\.css/);
  const page = await get('/mockups/demo/F1-feature/nested/page.htm');
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(page.headers.get('content-security-policy'), csp);
});

test('serve status keeps the legacy UX stage and derives it without blocking other requests', async (t) => {
  const project = makeProject();
  const folder = '.maestro/docs/features/demo/F1-feature';
  mkdirSync(join(project.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(project.root, '.maestro/docs/prd/2026-11-01-demo.md'), '# Demo\n\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | Feature | |\n');
  commitInit(project.root);
  mkdirSync(join(project.root, folder), { recursive: true });
  writeFileSync(join(project.root, folder, 'architecture.md'), '# Architecture\n**Status:** Approved\n**User-visible:** yes\n');
  execFileSync('git', ['-C', project.root, 'add', '-A']);
  execFileSync('git', ['-C', project.root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'architecture: approve demo/F1-feature']);
  writeFileSync(join(project.root, folder, 'ux.md'), '# UX\n**Status:** Approved\n');
  execFileSync('git', ['-C', project.root, 'add', '-A']);
  execFileSync('git', ['-C', project.root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ux: approve demo/F1-feature']);
  const bin = join(project.root, 'fake-bin');
  mkdirSync(bin);
  const marker = join(project.root, 'git-paused');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in\n  *": approve "*) touch '${marker}'; sleep 1.5;;\nesac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const server = createDocsServer({ root: project.root, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); project.store.close(); });
  const port = (server.address() as AddressInfo).port;
  let rootDone = false;
  const rootRequest = fetch(`http://127.0.0.1:${port}/`).then(async (response) => {
    rootDone = true;
    return response;
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(marker), 'approval git command reached the delay');
  const health = await fetch(`http://127.0.0.1:${port}/__maestro`);
  assert.equal(health.status, 200);
  assert.equal(rootDone, false, 'root response remains pending during stage derivation');
  const response = await rootRequest;
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<span>qa-plan<\/span>/);
});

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
    assert.match(index.body, /<a href="\/mockups\/demo\/F1-x\/checkout\.html">Checkout Screen checkout\.html<\/a>/);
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

test('F9 S7 feature index lists frames with filename extensions', async (t) => {
  const root = tempDir('maestro-f9-feature-index-');
  const feature = join(root, '.maestro/docs/features/demo/F1-x');
  const mockups = join(feature, 'mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(feature, 'ux.md'), '## Checkout Screen\nMockup: checkout.html\n\n## Plain Output\nMockup: plain.txt\n\n## Coloured Output\nMockup: colour.ansi\n');
  for (const file of ['checkout.html', 'plain.txt', 'colour.ansi', 'style.css', 'Page.HTML', 'Notes.TXT']) writeFileSync(join(mockups, file), file);
  mkdirSync(join(mockups, 'folder.ansi'));
  const server = createDocsServer({ root, env: {} });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); });
  const body = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mockups/demo/F1-x/`)).text();
  for (const [file, label] of [['checkout.html', 'Checkout Screen'], ['plain.txt', 'Plain Output'], ['colour.ansi', 'Coloured Output']]) {
    assert.match(body, new RegExp(`<a href="[^"]*${file.replace('.', '\\.')}">${label} ${file.replace('.', '\\.')}<\\/a>`), file);
  }
  for (const file of ['style.css', 'Page.HTML', 'Notes.TXT', 'folder.ansi']) assert.ok(!body.includes(file), file);
});

test('F9 S7 feature frame routes preserve HTML and raw assets', async (t) => {
  const root = tempDir('maestro-f9-feature-routes-');
  const mockups = join(root, '.maestro/docs/features/demo/F1-x/mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(mockups, 'checkout.html'), '<html><body>Checkout</body></html>');
  writeFileSync(join(mockups, 'plain.txt'), 'error: disk full <missing>');
  writeFileSync(join(mockups, 'colour.ansi'), '\x1b[1;31merror: disk full\x1b[0m');
  writeFileSync(join(mockups, 'Notes.TXT'), 'notes');
  writeFileSync(join(mockups, 'style.css'), 'body { color: red }');
  const server = createDocsServer({ root, env: {} });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mockups/demo/F1-x/`;
  for (const [file, coloured] of [['plain.txt', false], ['colour.ansi', true], ['Notes.TXT', false]] as const) {
    const response = await fetch(base + file);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8', file);
    assert.equal(response.headers.get('content-security-policy'), csp, file);
    const body = await response.text();
    assert.ok(body.includes('<pre class="terminal" tabindex="0">'), file);
    if (coloured) assert.ok(body.includes('<span class="ansi-bold ansi-fg-31">error: disk full</span>'), file);
    else assert.doesNotMatch(body, /<span class="ansi-/, file);
    assert.ok(!body.includes('id="maestro-ux-bar"'), file);
  }
  const html = await fetch(base + 'checkout.html');
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('content-security-policy'), csp);
  assert.match(await html.text(), /new EventSource\("\/events"\)/);
  const css = await fetch(base + 'style.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') ?? '', /text\/css/);
  assert.equal(await css.text(), 'body { color: red }');
});

test('repo-doc URL is served and run files are scoped to the main checkout', async (t) => {
  const { repoDocPathToUrlPath } = await import('../../src/serve/doc-url.ts');
  const root = tempDir('maestro-doc-routes-');
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs/setup.md'), '# Setup');
  const server = createDocsServer({ root, env: {}, docsPaths: ['docs/**'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = repoDocPathToUrlPath(root, ['docs/**'], 'docs/setup.md');
  assert.equal(path, '/docs-repo/docs/setup.md');
  const response = await fetch(base + path);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Setup/);
  for (const rejected of ['/runs/other/x.md', '/runs/ideas/x.txt', '/runs/ideas/%2e%2e/issues/x.md']) assert.equal((await fetch(base + rejected)).status, 404, rejected);
});

test('run routes read the main checkout even when the docs server runs in a worktree', async (t) => {
  const project = makeProject();
  commitInit(project.root);
  const root = join(project.root, 'linked');
  execFileSync('git', ['-C', project.root, 'worktree', 'add', '-qb', 'feat/run-route-test', root]);
  for (const dir of ['ideas', 'issues']) {
    mkdirSync(join(project.root, '.maestro/runs', dir), { recursive: true });
    writeFileSync(join(project.root, '.maestro/runs', dir, `${dir}.md`), `# ${dir}`);
  }
  const server = createDocsServer({ root, env: {} });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); project.store.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const dir of ['ideas', 'issues']) {
    const response = await fetch(`${base}/runs/${dir}/${dir}.md`);
    assert.equal(response.status, 200, dir);
    assert.match(await response.text(), new RegExp(`<h1[^>]*>${dir}</h1>`));
  }
  writeFileSync(join(project.root, 'secret.md'), '# Secret');
  symlinkSync(join(project.root, 'secret.md'), join(project.root, '.maestro/runs/ideas/escape.md'));
  for (const path of ['/runs/ideas/escape.md', '/runs/ideas/%252e%252e/issues/issues.md', '/runs/ideas/ideas.txt', '/runs/other/other.md']) assert.equal((await fetch(base + path)).status, 404, path);
});

test('docs navigate requires Origin and validates payload before broadcasting', async (t) => {
  const root = tempDir('maestro-navigate-route-');
  const server = createDocsServer({ root, env: {}, navigateAckTimeoutMs: 20 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (route: string, body: unknown, origin?: string) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  const stream = await fetch(`${base}/events`);
  const reader = stream.body!.getReader();
  await reader.read();
  t.after(async () => { await reader.cancel(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); });
  assert.equal((await post('/__maestro/navigate', { id: 'valid_id_1', url: '/docs/a.md' })).status, 403);
  assert.equal((await post('/__maestro/navigate', { id: 'valid_id_1', url: '/docs/a.md' }, 'http://evil.test')).status, 403);
  for (const body of [
    { id: 'short', url: '/docs/a.md' }, { id: 'x'.repeat(65), url: '/docs/a.md' }, { id: 'bad/id_1', url: '/docs/a.md' },
    { id: 'valid_id_1', url: 'javascript:alert(1)' }, { id: 'valid_id_1', url: 'data:text/html,x' }, { id: 'valid_id_1', url: 'https://evil.test/docs/a.md' },
    { id: 'valid_id_1', url: '//evil.test/docs/a.md' }, { id: 'valid_id_1', url: '/\\evil.test/docs/a.md' },
    { id: 'valid_id_1', url: 'docs/a.md' }, { id: 'valid_id_1', url: '?x=1' }, { id: 'valid_id_1', url: '#frag' },
  ]) assert.equal((await post('/__maestro/navigate', body, base)).status, 400, JSON.stringify(body));
  assert.equal((await post('/__maestro/navigated', { id: 'bad' }, base)).status, 400);
  assert.equal((await post('/__maestro/navigated', { id: 'unknown_1' }, base)).status, 204);
  for (const url of ['/docs/a.md', `${base}/docs/a.md?x=1#top`]) {
    const started = Date.now();
    const response = await post('/__maestro/navigate', { id: 'valid_id_1', url }, base);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { acked: false });
    assert.ok(Date.now() - started >= 15, 'navigate must wait for an acknowledgement');
    const event = await reader.read();
    assert.match(new TextDecoder().decode(event.value), /event: navigate/);
    assert.match(new TextDecoder().decode(event.value), new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('docs navigate rejects a reused pending id with 409 before broadcasting again', async (t) => {
  // A long ack timeout (not the short one the other navigate tests use) so this never races the
  // 20ms-class timers those tests deliberately wait out — the duplicate-id check itself is
  // synchronous on arrival, but the test still needs headroom to confirm registration and ack
  // without the waiter settling out from under it.
  const root = tempDir('maestro-navigate-dup-');
  const server = createDocsServer({ root, env: {}, navigateAckTimeoutMs: 5000 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (route: string, body: unknown) => fetch(base + route, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const stream = await fetch(`${base}/events`);
  const reader = stream.body!.getReader();
  await reader.read();
  t.after(async () => { await reader.cancel(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); });
  const pending = post('/__maestro/navigate', { id: 'dup_id_123', url: '/docs/a.md' });
  await reader.read(); // the broadcast — proof the waiter is already registered, not a guess at timing
  assert.equal((await post('/__maestro/navigate', { id: 'dup_id_123', url: '/docs/b.md' })).status, 409);
  assert.equal((await post('/__maestro/navigated', { id: 'dup_id_123' })).status, 204);
  assert.deepEqual(await (await pending).json(), { acked: true });
});

test('docs navigate broadcasts distinct SSE events and first matching acknowledgement wins', async (t) => {
  const root = tempDir('maestro-navigate-ack-');
  const server = createDocsServer({ root, env: {}, navigateAckTimeoutMs: 5000 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const streams = await Promise.all([fetch(`${base}/events`), fetch(`${base}/events`)]);
  const readers = streams.map((stream) => stream.body!.getReader());
  const post = (route: string, body: unknown) => fetch(base + route, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const id = 'ack_id_123';
    const pending = post('/__maestro/navigate', { id, url: '/docs/next.md' });
    const received = await Promise.race([Promise.all(readers.map(async (reader) => {
      let body = '';
      while (!body.includes('event: navigate\n')) { const chunk = await reader.read(); assert.equal(chunk.done, false); body += new TextDecoder().decode(chunk.value); }
      return body;
    })), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('docs navigate event timed out')), 1000))]);
    for (const body of received) assert.match(body, /event: navigate\ndata: \{"id":"ack_id_123","url":"\/docs\/next.md"\}/);
    assert.equal((await post('/__maestro/navigated', { id })).status, 204);
    assert.deepEqual(await (await pending).json(), { acked: true });
    assert.equal((await post('/__maestro/navigated', { id })).status, 204);
  } finally { await Promise.all(readers.map((reader) => reader.cancel())); }
});

test('server close settles pending navigate waiters with acked:false instead of leaving them hanging', async (t) => {
  const root = tempDir('maestro-navigate-close-');
  const server = createDocsServer({ root, env: {}, navigateAckTimeoutMs: 5000 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (route: string, body: unknown) => fetch(base + route, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const stream = await fetch(`${base}/events`);
  const reader = stream.body!.getReader();
  await reader.read(); // the initial ": connected" comment
  const pending = post('/__maestro/navigate', { id: 'close_id_1', url: '/docs/a.md' });
  const event = await reader.read(); // the navigate broadcast — proof the waiter is already registered, not a guess at timing
  assert.match(new TextDecoder().decode(event.value), /event: navigate/);
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { acked: false });
  await closed;
  await reader.cancel();
});
