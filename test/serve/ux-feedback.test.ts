import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDocsServer } from '../../src/serve/server.ts';
import { pending } from '../../src/ux/feedback.ts';

type Reply = { status: number; body: string };

function listen(server: ReturnType<typeof createDocsServer>): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function close(server: ReturnType<typeof createDocsServer>): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function post(port: number, body: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/feedback', method: 'POST', headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` }, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
}

function setupRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'maestro-ux-feedback-'));
  const docs = join(root, '.maestro/docs');
  const review = join(docs, 'ux/cart-flow');
  mkdirSync(join(review, 'mockups'), { recursive: true });
  writeFileSync(join(review, 'ux.md'), '# cart-flow\n**Status:** Draft\n**Review:** cart-flow\n**Source:** abc; reference screenshots: no\n\n## Flows\n\n## Screens and states\n- Cart: mockups/cart.html\n\n## Accessibility\n\n## Changes from current app\n\nnone\n\n## Revisions\n');
  writeFileSync(join(review, 'mockups/cart.html'), '<html><body><h1>Cart</h1></body></html>');
  const feature = join(docs, 'features/demo/F1-cart');
  mkdirSync(join(feature, 'mockups'), { recursive: true });
  writeFileSync(join(feature, 'mockups/mock.html'), '<h1>Mock</h1>');
  writeFileSync(join(docs, 'guide.md'), '# Guide');

  // A review whose feedback.jsonl is itself a symlink to a file outside the
  // review folder — appending must never follow it.
  const symlinked = join(docs, 'ux/symlinked-feedback-flow');
  mkdirSync(join(symlinked, 'mockups'), { recursive: true });
  writeFileSync(join(symlinked, 'ux.md'), '# symlinked-feedback-flow\n**Status:** Draft\n**Review:** symlinked-feedback-flow\n**Source:** abc; reference screenshots: no\n\n## Flows\n\n## Screens and states\n- X: mockups/x.html\n\n## Accessibility\n\n## Changes from current app\n\nnone\n\n## Revisions\n');
  writeFileSync(join(symlinked, 'mockups/x.html'), '<h1>X</h1>');
  const outsideTarget = join(root, 'outside-feedback.jsonl');
  symlinkSync(outsideTarget, join(symlinked, 'feedback.jsonl'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root });
  return root;
}

test('pinned feedback lands in the review folder with optional fields validated', async () => {
  const root = setupRoot();
  const server = createDocsServer({ root, env: {}, now: () => Date.parse('2026-02-03T04:05:06.000Z') });
  const port = await listen(server);
  try {
    const full = await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'move this up', selector: '#add-to-cart', snippet: 'Add to cart', version: 'current' }));
    assert.equal(full.status, 204);
    const result = pending(root, 'cart-flow');
    assert.equal(result.entries.length, 1);
    assert.deepEqual(result.entries[0], { at: '2026-02-03T04:05:06.000Z', page: '/ux/cart-flow/cart.html', text: 'move this up', selector: '#add-to-cart', snippet: 'Add to cart', version: 'current' });

    const longSnippet = await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'again', snippet: 'x'.repeat(300) }));
    assert.equal(longSnippet.status, 204);
    const afterLong = pending(root, 'cart-flow');
    assert.equal(afterLong.entries[1]?.snippet?.length, 200);

    assert.equal((await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'bad selector', selector: 5 }))).status, 400);
    assert.equal((await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'bad version', version: 'nope' }))).status, 400);
    assert.equal((await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'bad version', selector: 'x'.repeat(501) }))).status, 400);

    const crossOrigin = await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'evil' }), { Origin: 'http://evil.test' });
    assert.equal(crossOrigin.status, 403);

    const mockupStill = await post(port, JSON.stringify({ page: '/mockups/demo/F1-cart/mock.html', text: 'old style still works' }));
    assert.equal(mockupStill.status, 204);
    assert.equal(readFileSync(join(root, '.maestro/docs/features/demo/F1-cart/feedback.jsonl'), 'utf8').includes('old style still works'), true);

    const docStill = await post(port, JSON.stringify({ page: '/docs/guide.md', text: 'doc feedback still works' }));
    assert.equal(docStill.status, 204);

    const index = await get(port, '/');
    assert.equal(index.status, 200, index.body);
    assert.match(index.body, /<a href="\/ux\/cart-flow\/">cart-flow<\/a>/);

    const symlinkedFeedback = await post(port, JSON.stringify({ page: '/ux/symlinked-feedback-flow/x.html', text: 'should be refused' }));
    assert.equal(symlinkedFeedback.status, 400);
    assert.equal(existsSync(join(root, 'outside-feedback.jsonl')), false);
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('with a frozen clock, consecutive feedback entries still get distinct, increasing at values', async () => {
  const root = setupRoot();
  const frozen = Date.parse('2026-02-03T04:05:06.000Z');
  const server = createDocsServer({ root, env: {}, now: () => frozen });
  const port = await listen(server);
  try {
    const first = await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'one' }));
    const second = await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'two' }));
    const third = await post(port, JSON.stringify({ page: '/ux/cart-flow/cart.html', text: 'three' }));
    assert.equal(first.status, 204);
    assert.equal(second.status, 204);
    assert.equal(third.status, 204);

    const lines = readFileSync(join(root, '.maestro/docs/ux/cart-flow/feedback.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as { at: string; text: string });
    assert.equal(lines.length, 3);
    assert.equal(lines[0]!.at, new Date(frozen).toISOString());
    assert.ok(lines[1]!.at > lines[0]!.at, `${lines[1]!.at} > ${lines[0]!.at}`);
    assert.ok(lines[2]!.at > lines[1]!.at, `${lines[2]!.at} > ${lines[1]!.at}`);
    assert.deepEqual(lines.map((l) => l.text), ['one', 'two', 'three']);

    const result = pending(root, 'cart-flow');
    assert.equal(result.entries.length, 3);
    assert.equal(result.malformed, 0);
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});
