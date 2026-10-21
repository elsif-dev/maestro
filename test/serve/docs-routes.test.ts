import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDocsServer } from '../../src/serve/server.ts';

function setup(): { root: string; docs: string } {
  const root = mkdtempSync(join(tmpdir(), 'maestro-docs-routes-'));
  const docs = join(root, '.maestro/docs');
  mkdirSync(join(docs, 'prd'), { recursive: true });
  writeFileSync(join(docs, 'prd/2026-01-01-shop.md'), '# Shop\n**Status:** Approved\n');
  mkdirSync(join(docs, 'features/shop/F1-cart'), { recursive: true });
  writeFileSync(join(docs, 'features/shop/F1-cart/architecture.md'), '# Architecture\n**Status:** Draft\n**Feature:** F1 cart (#42)\n\nSee [the QA plan](./qa-plan.md) and [mermaid](https://example.com).\n\n```mermaid\ngraph TD; A-->B;\n```\n');
  writeFileSync(join(docs, 'features/shop/F1-cart/qa-plan.md'), '# QA\n**Status:** Draft\n');
  return { root, docs };
}

async function withServer<T>(opts: Parameters<typeof createDocsServer>[0], fn: (get: (path: string) => Promise<{ status: number; type: string; body: string }>) => Promise<T>): Promise<T> {
  const server = createDocsServer(opts);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const get = (path: string) => new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
  try { return await fn(get); }
  finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test('/docs redirects to /docs/, which lists PRDs, features and other docs', async () => {
  const { root } = setup();
  await withServer({ root, env: {} }, async (get) => {
    const redirect = await get('/docs');
    assert.equal(redirect.status, 302);

    const index = await get('/docs/');
    assert.equal(index.status, 200);
    assert.match(index.type, /text\/html/);
    assert.match(index.body, /Shop/);
    assert.match(index.body, /Approved/);
    assert.match(index.body, /F1-cart|architecture\.md/);
    assert.equal(index.body.match(/new EventSource\("\/events"\)/g)?.length, 1);
  });
});

test('doc pages render a breadcrumb, sibling nav, a view-source link and rewritten relative links', async () => {
  const { root } = setup();
  await withServer({ root, env: {} }, async (get) => {
    const doc = await get('/docs/features/shop/F1-cart/architecture.md');
    assert.equal(doc.status, 200);
    assert.match(doc.body, /Docs index/);
    assert.match(doc.body, /qa-plan\.md/);
    assert.match(doc.body, /href="\/docs\/features\/shop\/F1-cart\/qa-plan\.md"/);
    assert.match(doc.body, /href="https:\/\/example\.com"/);
    assert.match(doc.body, /View source/);
    assert.match(doc.body, /href="\/docs\/features\/shop\/F1-cart\/architecture\.md\?raw"/);
    assert.match(doc.body, /<pre class="mermaid">/);
  });
});

test('?raw returns the markdown source as plain text with the same path guards', async () => {
  const { root } = setup();
  await withServer({ root, env: {} }, async (get) => {
    const raw = await get('/docs/features/shop/F1-cart/architecture.md?raw');
    assert.equal(raw.status, 200);
    assert.match(raw.type, /text\/plain/);
    assert.match(raw.body, /^# Architecture/);

    for (const path of ['/docs/../secret.md?raw', '/docs/%2e%2e/secret.md?raw']) {
      assert.equal((await get(path)).status, 404, path);
    }
  });
});

test('/docs-repo serves configured repo docs read-only, with raw view, nav and index section', async () => {
  const { root } = setup();
  mkdirSync(join(root, 'docs/superpowers/specs'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
  writeFileSync(join(root, 'docs/superpowers/specs/plan.md'), '# Plan\n');
  mkdirSync(join(root, 'secret'), { recursive: true });
  writeFileSync(join(root, 'secret/x.md'), '# Secret\n');
  symlinkSync(join(root, 'secret/x.md'), join(root, 'docs/escape.md'));
  writeFileSync(join(root, 'docs/.hidden.md'), '# Hidden\n');

  await withServer({ root, env: {}, docsPaths: ['docs/**', '.maestro/docs/**'] }, async (get) => {
    const index = await get('/docs/');
    assert.match(index.body, /Repo docs/);
    assert.match(index.body, /Guide/);
    assert.match(index.body, /Historical \(superpowers\)/);

    const guide = await get('/docs-repo/docs/guide.md');
    assert.equal(guide.status, 200);
    assert.match(guide.body, /Repo docs/);
    assert.match(guide.body, /View source/);

    const raw = await get('/docs-repo/docs/guide.md?raw');
    assert.equal(raw.status, 200);
    assert.match(raw.type, /text\/plain/);
    assert.equal(raw.body, '# Guide\n');

    for (const path of [
      '/docs-repo/docs/../secret/x.md',
      '/docs-repo/docs%2f%2e%2e%2fsecret%2fx.md',
      '/docs-repo/docs/escape.md',
      '/docs-repo/docs/.hidden.md',
      '/docs-repo/docs/guide.txt',
      '/docs-repo/.maestro/docs/prd/2026-01-01-shop.md',
    ]) {
      assert.equal((await get(path)).status, 404, path);
    }
  });
});

test('/docs-repo is empty when docsPaths is not configured', async () => {
  const { root } = setup();
  await withServer({ root, env: {} }, async (get) => {
    assert.equal((await get('/docs-repo/docs/guide.md')).status, 404);
  });
});

test('/docs/ refuses a dotfile, a dot-directory component, a symlinked component, and a directory named *.md, on both rendered and ?raw views', async () => {
  const { root, docs } = setup();
  mkdirSync(join(docs, '.hidden'), { recursive: true });
  writeFileSync(join(docs, '.hidden.md'), '# Hidden\n');
  writeFileSync(join(docs, '.hidden/secret.md'), '# Secret\n');
  mkdirSync(join(root, 'outside'), { recursive: true });
  writeFileSync(join(root, 'outside/leak.md'), '# Leak\n');
  symlinkSync(join(root, 'outside'), join(docs, 'linked'));
  mkdirSync(join(docs, 'dir.md'), { recursive: true });

  await withServer({ root, env: {} }, async (get) => {
    for (const path of [
      '/docs/.hidden.md', '/docs/.hidden.md?raw',
      '/docs/.hidden/secret.md', '/docs/.hidden/secret.md?raw',
      '/docs/linked/leak.md', '/docs/linked/leak.md?raw',
      '/docs/dir.md', '/docs/dir.md?raw',
    ]) {
      assert.equal((await get(path)).status, 404, path);
    }
  });
});

test('/docs-repo only rewrites a link whose resolved target is inside an allowed repo-doc root', async () => {
  const { root } = setup();
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'notes-outside'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n\n[ok](./sibling.md) [outside](../notes-outside/x.md)\n');
  writeFileSync(join(root, 'docs/sibling.md'), '# Sibling\n');
  writeFileSync(join(root, 'notes-outside/x.md'), '# X\n');
  await withServer({ root, env: {}, docsPaths: ['docs/**'] }, async (get) => {
    const page = await get('/docs-repo/docs/guide.md');
    assert.match(page.body, /href="\/docs-repo\/docs\/sibling\.md"/);
    assert.doesNotMatch(page.body, /href="[^"]*notes-outside/);
    assert.match(page.body, /<\/a> outside<\/p>/);
  });
});

test('/docs/ refuses to follow a symlinked .maestro or .maestro/docs, consistent with assertSafeUxDir', async () => {
  const root1 = mkdtempSync(join(tmpdir(), 'maestro-docs-routes-symlink-'));
  mkdirSync(join(root1, 'outside/.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(root1, 'outside/.maestro/docs/prd/2026-01-01-shop.md'), '# Shop\n');
  symlinkSync(join(root1, 'outside/.maestro'), join(root1, '.maestro'));
  await withServer({ root: root1, env: {} }, async (get) => {
    const index = await get('/docs/');
    assert.equal(index.status, 200);
    assert.doesNotMatch(index.body, /Shop/);
    assert.equal((await get('/docs/prd/2026-01-01-shop.md')).status, 404);
  });

  const root2 = mkdtempSync(join(tmpdir(), 'maestro-docs-routes-symlink2-'));
  mkdirSync(join(root2, '.maestro'), { recursive: true });
  mkdirSync(join(root2, 'outside-docs/prd'), { recursive: true });
  writeFileSync(join(root2, 'outside-docs/prd/2026-01-01-shop.md'), '# Shop\n');
  symlinkSync(join(root2, 'outside-docs'), join(root2, '.maestro/docs'));
  await withServer({ root: root2, env: {} }, async (get) => {
    assert.equal((await get('/docs/prd/2026-01-01-shop.md')).status, 404);
  });
});

test('/docs-repo requires a regular file: a directory named *.md 404s rather than erroring', async () => {
  const { root } = setup();
  mkdirSync(join(root, 'docs/dir.md'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
  await withServer({ root, env: {}, docsPaths: ['docs/**'] }, async (get) => {
    assert.equal((await get('/docs-repo/docs/dir.md')).status, 404);
    assert.equal((await get('/docs-repo/docs/guide.md')).status, 200);
  });
});

test('/events stays open and still streams repo-doc changes when .maestro/docs is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-docs-routes-nodocs-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
  const server = createDocsServer({ root, env: {}, docsPaths: ['docs/**'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    let closed = false;
    let response: import('node:http').IncomingMessage | undefined;
    const eventRequest = request({ hostname: '127.0.0.1', port, path: '/events', signal: AbortSignal.timeout(2000) });
    const connected = new Promise<number>((resolve, reject) => {
      eventRequest.on('response', (res) => {
        response = res;
        res.on('close', () => { closed = true; });
        resolve(res.statusCode ?? 0);
      });
      eventRequest.on('error', (error) => error.name === 'AbortError' ? reject(error) : undefined);
    });
    eventRequest.end();
    assert.equal(await connected, 200);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(closed, false);

    const event = new Promise<string>((resolve) => {
      response!.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('data: ')) { eventRequest.destroy(); resolve(chunk.toString()); }
      });
    });
    writeFileSync(join(root, 'docs/new.md'), '# New\n');
    assert.match(await event, /data: docs-repo:docs\/new\.md\n\n/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('/events also streams changes under a configured repo-doc root, prefixed docs-repo:', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-docs-routes-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
  const server = createDocsServer({ root, env: {}, docsPaths: ['docs/**'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const eventRequest = request({ hostname: '127.0.0.1', port, path: '/events', signal: AbortSignal.timeout(2000) });
    const event = new Promise<string>((resolve, reject) => {
      eventRequest.on('response', (res) => {
        res.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('data: ')) { eventRequest.destroy(); resolve(chunk.toString()); }
        });
      });
      eventRequest.on('error', (error) => error.name === 'AbortError' ? reject(error) : undefined);
    });
    eventRequest.end();
    await new Promise((resolve) => setTimeout(resolve, 30));
    writeFileSync(join(root, 'docs/new.md'), '# New\n');
    const eventData = await event;
    assert.match(eventData, /data: docs-repo:docs\/new\.md\n\n/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
