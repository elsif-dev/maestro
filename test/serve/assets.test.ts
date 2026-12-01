import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDocsServer } from '../../src/serve/server.ts';
import { tempDir } from '../helpers/tmp.ts';
import { commitInit, makeProject } from '../helpers/project.ts';

type Reply = { status: number; type: string; length: number; body: Buffer };

async function withServer(root: string, run: (get: (path: string) => Promise<Reply>) => Promise<void>): Promise<void> {
  const server = createDocsServer({ root, env: {} });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  const get = (path: string) => new Promise<Reply>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, signal: AbortSignal.timeout(10_000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), length: body.length, body });
      });
    }).on('error', reject).end();
  });
  try { await run(get); } finally { await new Promise<void>((done) => server.close(() => done())); }
}

const uxMd = (slug: string) => `---\nslug: ${slug}\n---\n# ${slug}\n\n## Screens\n\n- Home: mockups/home.html\n`;

function review(root: string, slug: string): string {
  const dir = join(root, '.maestro/docs/ux', slug);
  mkdirSync(join(dir, 'mockups'), { recursive: true });
  mkdirSync(join(dir, 'reference'), { recursive: true });
  writeFileSync(join(dir, 'ux.md'), uxMd(slug));
  writeFileSync(join(dir, 'mockups/home.html'), '<html><body><h1>Home</h1></body></html>');
  return dir;
}

const types: Array<[string, string]> = [
  ['.webp', 'image/webp'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'], ['.woff', 'font/woff'], ['.woff2', 'font/woff2'],
  ['.mp4', 'video/mp4'], ['.webm', 'video/webm'],
];

test('#370 common web asset types are served with their content type from mockups and ux reviews', async () => {
  const root = tempDir('maestro-serve-types-');
  const mockups = join(root, '.maestro/docs/features/demo/F1-x/mockups');
  mkdirSync(mockups, { recursive: true });
  const dir = review(root, 'shots');
  for (const [ext] of types) {
    writeFileSync(join(mockups, `asset${ext}`), `data${ext}`);
    writeFileSync(join(dir, `reference/asset${ext}`), `ref${ext}`);
    writeFileSync(join(dir, `mockups/asset${ext}`), `mock${ext}`);
  }
  await withServer(root, async (get) => {
    for (const [ext, type] of types) {
      const mockup = await get(`/mockups/demo/F1-x/asset${ext}`);
      assert.equal(mockup.status, 200, ext);
      assert.equal(mockup.type, type, ext);
      assert.equal(mockup.body.toString(), `data${ext}`, ext);
      const reference = await get(`/ux/shots/reference/asset${ext}`);
      assert.equal(reference.status, 200, ext);
      assert.equal(reference.type, type, ext);
      assert.equal(reference.body.toString(), `ref${ext}`, ext);
      const current = await get(`/ux/shots/asset${ext}`);
      assert.equal(current.status, 200, ext);
      assert.equal(current.type, type, ext);
    }
  });
});

test('#370 an unsupported file type is a 415 naming the extension, not a 404', async () => {
  const root = tempDir('maestro-serve-415-');
  const mockups = join(root, '.maestro/docs/features/demo/F1-x/mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(mockups, 'design.psd'), 'PSD');
  const dir = review(root, 'shots');
  writeFileSync(join(dir, 'reference/design.psd'), 'PSD');
  await withServer(root, async (get) => {
    for (const path of ['/mockups/demo/F1-x/design.psd', '/ux/shots/reference/design.psd']) {
      const reply = await get(path);
      assert.equal(reply.status, 415, path);
      assert.match(reply.type, /text\/plain/, path);
      assert.match(reply.body.toString(), /\.psd/, path);
      assert.match(reply.body.toString(), /design\.psd/, path);
    }
    assert.equal((await get('/mockups/demo/F1-x/missing.webp')).status, 404);
    assert.equal((await get('/ux/shots/reference/missing.psd')).status, 404);
  });
});

test('#371 a review whose images total over 16 MB renders its index and streams each image', async () => {
  const root = tempDir('maestro-serve-big-');
  const dir = review(root, 'shots');
  const big = 10 * 1024 * 1024;
  const files = ['a.png', 'b.webp', 'c.jpg'];
  for (const [i, file] of files.entries()) writeFileSync(join(dir, 'reference', file), Buffer.alloc(big, i + 1));
  const mockups = join(root, '.maestro/docs/features/demo/F1-x/mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(mockups, 'index.html'), '<h1>Mockup</h1>');
  for (const [i, file] of files.entries()) writeFileSync(join(mockups, file), Buffer.alloc(big, i + 1));
  await withServer(root, async (get) => {
    const index = await get('/ux/shots/');
    assert.equal(index.status, 200, index.body.toString());
    assert.equal((await get('/ux/shots/home.html')).status, 200);
    const mockupIndex = await get('/mockups/demo/F1-x/');
    assert.equal(mockupIndex.status, 200, mockupIndex.body.toString());
    for (const [i, file] of files.entries()) {
      for (const path of [`/ux/shots/reference/${file}`, `/mockups/demo/F1-x/${file}`]) {
        const reply = await get(path);
        assert.equal(reply.status, 200, path);
        assert.equal(reply.length, big, path);
        assert.equal(reply.body[big - 1], i + 1, path);
      }
    }
  });
});

test('#371 a limit error has a readable body naming the limit, its value and the path', async () => {
  const root = tempDir('maestro-serve-limit-body-');
  const docs = join(root, '.maestro/docs');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'huge.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
  await withServer(root, async (get) => {
    const reply = await get('/docs/huge.md?raw');
    assert.equal(reply.status, 413);
    assert.match(reply.type, /text\/plain/);
    const body = reply.body.toString();
    assert.match(body, /document size limit/);
    assert.match(body, /2097152 bytes/);
    assert.match(body, /\.maestro\/docs\/huge\.md/);
    const index = await get('/docs/');
    assert.equal(index.status, 413);
    assert.match(index.body.toString(), /document size limit.*2097152 bytes.*huge\.md/s);
  });
});

test('#371 buffered review metadata (rounds.jsonl) stays capped and the 413 names it', async () => {
  const root = tempDir('maestro-serve-rounds-cap-');
  const dir = review(root, 'shots');
  writeFileSync(join(dir, 'rounds.jsonl'), 'x'.repeat(2 * 1024 * 1024 + 1));
  await withServer(root, async (get) => {
    const index = await get('/ux/shots/');
    assert.equal(index.status, 413);
    assert.match(index.body.toString(), /document size limit.*2097152 bytes.*ux\/shots\/rounds\.jsonl/s);
  });
});

test('#388 a docs tree past 1000 entries and 16 MB of markdown still serves every page', async () => {
  const project = makeProject();
  const root = project.root;
  const docs = join(root, '.maestro/docs');
  mkdirSync(join(docs, 'prd'), { recursive: true });
  writeFileSync(join(docs, 'prd/2026-11-01-demo.md'), '# Demo\n\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | X | |\n');
  commitInit(root);
  const dir = review(root, 'shots');
  const feature = join(docs, 'features/demo/F1-x');
  mkdirSync(join(feature, 'mockups'), { recursive: true });
  writeFileSync(join(feature, 'mockups/index.html'), '<h1>Mockup</h1>');
  // Unbuffered assets: 120 folders of 10 svg files each (1320 entries).
  for (let d = 0; d < 120; d++) {
    const assets = join(feature, 'mockups', `set-${d}`);
    mkdirSync(assets);
    for (let f = 0; f < 10; f++) writeFileSync(join(assets, `icon-${f}.svg`), '<svg/>');
  }
  // Nine 1.9 MB docs: each under the per-document cap, 17 MB in total.
  for (let i = 0; i < 9; i++) writeFileSync(join(feature, `notes-${i}.md`), `# Notes ${i}\n${'x'.repeat(1.9 * 1024 * 1024)}`);
  writeFileSync(join(feature, 'architecture.md'), '# Architecture');
  writeFileSync(join(dir, 'rounds.jsonl'), '');
  await withServer(root, async (get) => {
    for (const path of ['/', '/docs/', '/docs/features/demo/F1-x/architecture.md', '/ux/shots/', '/ux/shots/home.html',
      '/mockups/demo/F1-x/', '/mockups/demo/F1-x/set-119/icon-9.svg', '/ux/shots/compare?file=home.html&a=current&b=reference']) {
      const reply = await get(path);
      assert.equal(reply.status, 200, `${path}: ${reply.body.toString().slice(0, 200)}`);
    }
    assert.match((await get('/')).body.toString(), /F1 X/);
  });
  project.store.close();
});

test('#388 a doc page buffers only its own document, not every doc in the tree', async () => {
  const root = tempDir('maestro-serve-doc-scope-');
  const docs = join(root, '.maestro/docs');
  mkdirSync(join(docs, 'other'), { recursive: true });
  writeFileSync(join(docs, 'other/huge.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
  writeFileSync(join(docs, 'healthy.md'), '# Healthy');
  await withServer(root, async (get) => {
    const page = await get('/docs/healthy.md');
    assert.equal(page.status, 200, page.body.toString());
    assert.equal((await get('/docs/other/huge.md')).status, 413);
    assert.equal((await get('/docs/')).status, 413);
  });
});
