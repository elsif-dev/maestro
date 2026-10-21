import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDocsServer } from '../../src/serve/server.ts';

type Reply = { status: number; body: string };

function listen(server: ReturnType<typeof createDocsServer>): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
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

function close(server: ReturnType<typeof createDocsServer>): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test('feedback writes validated lines to the target folder and events stream doc changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-feedback-'));
  const docs = join(root, '.maestro/docs');
  const feature = join(docs, 'features/demo/F1-cart');
  mkdirSync(feature, { recursive: true });
  writeFileSync(join(docs, 'guide.md'), '# Guide');
  const server = createDocsServer({ root, env: {}, now: () => Date.parse('2026-01-02T03:04:05.000Z') });
  const port = await listen(server);
  try {
    assert.deepEqual(await post(port, JSON.stringify({ page: '/docs/guide.md', text: 'first' })), { status: 204, body: '' });
    assert.equal(await readFileSync(join(docs, 'feedback.jsonl'), 'utf8'), '{"at":"2026-01-02T03:04:05.000Z","page":"/docs/guide.md","text":"first"}\n');
    await post(port, JSON.stringify({ page: '/docs/guide.md', text: 'second' }));
    assert.equal(readFileSync(join(docs, 'feedback.jsonl'), 'utf8').trimEnd().split('\n').length, 2);
    assert.equal((await post(port, JSON.stringify({ page: '/mockups/demo/F1-cart/mock.html', text: 'mockup' }))).status, 400);
    mkdirSync(join(feature, 'mockups'), { recursive: true });
    writeFileSync(join(feature, 'mockups/mock.html'), '<h1>Mock</h1>');
    writeFileSync(join(feature, 'mockups/readme.txt'), 'not served');
    assert.equal((await post(port, JSON.stringify({ page: '/mockups/demo/F1-cart/mock.html', text: 'mockup' }))).status, 204);
    assert.equal(readFileSync(join(feature, 'feedback.jsonl'), 'utf8').includes('"page":"/mockups/demo/F1-cart/mock.html"'), true);
    const featureFeedback = readFileSync(join(feature, 'feedback.jsonl'), 'utf8');
    assert.equal((await post(port, JSON.stringify({ page: '/mockups/demo/F1-cart/readme.txt', text: 'invalid page' }))).status, 400);
    assert.equal(readFileSync(join(feature, 'feedback.jsonl'), 'utf8'), featureFeedback);

    const unchanged = readFileSync(join(docs, 'feedback.jsonl'), 'utf8');
    for (const [body, headers, status] of [
      [JSON.stringify({ page: '/docs/guide.md', text: 'bad origin' }), { Origin: 'http://evil.test' }, 403],
      ['not json', {}, 400],
      [JSON.stringify({ page: '/docs/guide.md', text: 'wrong media type' }), { 'Content-Type': 'text/plain' }, 400],
      [JSON.stringify({ page: '/docs/guide.md', text: '' }), {}, 400],
      [JSON.stringify({ page: '/docs/guide.md', text: 'x'.repeat(8193) }), {}, 400],
      [JSON.stringify({ page: '/docs/nope.md', text: 'missing' }), {}, 400],
      [JSON.stringify({ page: '/docs/guide.md', text: 'x'.repeat(65537) }), {}, 413],
    ] as const) {
      assert.equal((await post(port, body, headers)).status, status);
      assert.equal(readFileSync(join(docs, 'feedback.jsonl'), 'utf8'), unchanged);
    }

    const eventRequest = request({ hostname: '127.0.0.1', port, path: '/events', signal: AbortSignal.timeout(2000) });
    const event = new Promise<string>((resolve, reject) => {
      eventRequest.on('response', (res) => {
        assert.match(String(res.headers['content-type']), /text\/event-stream/);
        res.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('data: ')) { eventRequest.destroy(); resolve(chunk.toString()); }
        });
      });
      eventRequest.on('error', (error) => error.name === 'AbortError' ? reject(error) : undefined);
    });
    eventRequest.end();
    await new Promise((resolve) => setTimeout(resolve, 30));
    writeFileSync(join(docs, 'new.md'), '# New');
    const eventData = await event;
    assert.match(eventData, /data: new\.md\n\n/);
    const rapidRequest = request({ hostname: '127.0.0.1', port, path: '/events', signal: AbortSignal.timeout(2000) });
    const rapidEvents = new Promise<string>((resolve, reject) => {
      let received = '';
      rapidRequest.on('response', (res) => res.on('data', (chunk: Buffer) => {
        received += chunk.toString();
        if (received.includes('data: first.md\n\n') && received.includes('data: second.md\n\n')) {
          rapidRequest.destroy();
          resolve(received);
        }
      }));
      rapidRequest.on('error', (error) => error.name === 'AbortError' ? reject(error) : undefined);
    });
    rapidRequest.end();
    await new Promise((resolve) => setTimeout(resolve, 30));
    writeFileSync(join(docs, 'first.md'), '# First');
    writeFileSync(join(docs, 'second.md'), '# Second');
    const rapidData = await rapidEvents;
    assert.match(rapidData, /data: first\.md\n\n/);
    assert.match(rapidData, /data: second\.md\n\n/);
    const stream = request({ hostname: '127.0.0.1', port, path: '/events' });
    const gotResponse = new Promise<void>((resolve) => stream.on('response', (res) => {
      res.on('end', resolve);
      res.on('data', (chunk: Buffer) => { if (chunk.toString().includes('data: ')) assert.fail('feedback.jsonl emitted an event'); });
    }));
    stream.end();
    await new Promise((resolve) => setTimeout(resolve, 30));
    writeFileSync(join(docs, 'feedback.jsonl'), unchanged + '{}\n');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const closeServer = close(server);
    await Promise.all([closeServer, gotResponse]);
  } finally {
    if (server.listening) await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});
