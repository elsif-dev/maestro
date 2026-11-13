import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createDocsServer } from '../../src/serve/server.ts';
import { tempDir } from '../helpers/tmp.ts';
import { initRepo } from '../helpers/git.ts';

type Reply = { status: number; body: string };
function listen(server: ReturnType<typeof createDocsServer>): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}
function call(port: number, path: string, method = 'GET', body = '', origin = `http://127.0.0.1:${port}`): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: method === 'POST' ? { Origin: origin, 'Content-Type': 'application/json' } : {} }, (res) => {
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

test('index and sign-off page render workflow state and accept user verdicts', async () => {
  const root = tempDir('maestro-signoff-');
  const docs = join(root, '.maestro/docs');
  const folder = join(docs, 'features/shop/F1-cart');
  mkdirSync(join(docs, 'prd'), { recursive: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(docs, 'prd/2026-01-01-shop.md'), '# Shop\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | Cart | 2 |\n');
  writeFileSync(join(folder, 'architecture.md'), '# Architecture\n**Status:** Draft\n**User-visible:** yes\n');
  writeFileSync(join(folder, 'qa-plan.md'), '# QA\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Add item | AC1 | manual | y | |\n| S2 | Internal case | AC2 | manual | n | |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| S1 | http://localhost:4000/cart | Click Add | account:buyer | seeded cart |\n\n### Setup command\nnpm run setup\n');
  writeFileSync(join(folder, 'signoff.md'), '# Sign-off\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Add item | manual | y | Pass | | |\n| S2 | Internal case | manual | n | Unverified | | |\n');
  initRepo(root);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root });
  mkdirSync(join(root, '.maestro/signoff'), { recursive: true });
  writeFileSync(join(root, '.maestro/signoff/shop-F1.local.json'), JSON.stringify({ accounts: { buyer: { username: '<buyer>', password: 'secret-value' } } }));
  const server = createDocsServer({ root, env: {}, signoffUrl: 'https://example.test/signoff' });
  const port = await listen(server);
  try {
    const index = await call(port, '/');
    assert.equal(index.status, 200);
    assert.match(index.body, /Shop/);
    assert.match(index.body, /discover/);
    assert.match(index.body, /F1/);
    assert.match(index.body, /ux/);

    const page = await call(port, '/signoff/shop/F1-cart');
    assert.equal(page.status, 200);
    assert.equal(page.body.match(/new EventSource\("\/events"\)/g)?.length, 1);
    assert.match(page.body, /Add item/);
    assert.doesNotMatch(page.body, /Internal case/);
    assert.match(page.body, /Works/);
    assert.match(page.body, /Broken/);
    assert.match(page.body, /Pass/);
    assert.match(page.body, /type="submit"/);
    assert.match(page.body, /https:\/\/example\.test\/signoff/);
    assert.match(page.body, /http:\/\/localhost:4000\/cart/);
    assert.match(page.body, /Click Add/);
    assert.match(page.body, /&lt;buyer&gt; \/ secret-value/);
    assert.doesNotMatch(page.body, /<buyer>/);
    assert.match(page.body, /seeded cart/);
    assert.match(page.body, /Setup command: npm run setup/);

    const post = await call(port, '/signoff/shop/F1-cart', 'POST', JSON.stringify({ verdicts: { S1: 'Works' }, notes: { S1: 'Looks good' } }));
    assert.deepEqual(post, { status: 204, body: '' });
    const saved = readFileSync(join(folder, 'signoff.md'), 'utf8');
    assert.match(saved, /\| S1 \| Add item \| manual \| y \| Pass \| Works \| Looks good \|/);
    assert.match(saved, /\| S2 \| Internal case \| manual \| n \| Unverified \|/);

    const before = saved;
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', 'x'.repeat(65537))).status, 413);
    assert.equal(readFileSync(join(folder, 'signoff.md'), 'utf8'), before);
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', 'not json')).status, 400);
    assert.equal(readFileSync(join(folder, 'signoff.md'), 'utf8'), before);
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', JSON.stringify({ verdicts: { S2: 'Works' } }))).status, 400);
    assert.equal(readFileSync(join(folder, 'signoff.md'), 'utf8'), before);
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', JSON.stringify({ verdicts: { S9: 'Works' } }))).status, 400);
    assert.equal(readFileSync(join(folder, 'signoff.md'), 'utf8'), before);
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', JSON.stringify({ verdicts: {}, notes: { S9: 'unknown scenario' } }))).status, 400);
    assert.equal(readFileSync(join(folder, 'signoff.md'), 'utf8'), before);
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', JSON.stringify({ verdicts: {}, notes: { S1: 'Note only' } }))).status, 204);
    const noteOnly = readFileSync(join(folder, 'signoff.md'), 'utf8');
    assert.match(noteOnly, /\| S1 \| Add item \| manual \| y \| Pass \| Works \| Note only \|/);
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', JSON.stringify({ verdicts: { S1: 'Works' } }), 'http://evil.test')).status, 403);
    assert.equal(readFileSync(join(folder, 'signoff.md'), 'utf8'), noteOnly);
    writeFileSync(join(folder, 'signoff.md'), noteOnly.replace('**Readiness:** Verified', '**Readiness:** Unverified'));
    const blockedPage = await call(port, '/signoff/shop/F1-cart');
    assert.match(blockedPage.body, /Not ready for sign-off/);
    assert.doesNotMatch(blockedPage.body, /type="submit"/);
    assert.equal((await call(port, '/signoff/shop/F1-cart', 'POST', JSON.stringify({ verdicts: { S1: 'Works' } }))).status, 409);
    const branchPath = join(root, '.maestro/signoff/master.md');
    writeFileSync(branchPath, '# Sign-off: master\n**Feature:** master\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Branch flow | manual | y | Pass | | |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| shared | http://localhost:4001 | Review branch | none | fixture |\n');
    const branchPage = await call(port, '/signoff/branch/master');
    assert.equal(branchPage.status, 200);
    assert.match(branchPage.body, /Review branch/);
    assert.match(branchPage.body, /no login/);
    assert.equal((await call(port, '/signoff/branch/master', 'POST', JSON.stringify({ verdicts: { S1: 'Works' } }))).status, 204);
    assert.match(readFileSync(branchPath, 'utf8'), /\| S1 \| Branch flow \| manual \| y \| Pass \| Works \|/);
    assert.match(readFileSync(branchPath, 'utf8'), /## Sign-off readiness/);
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a standalone task (no PRD) resolves its own sign-off page, and a malformed task key is rejected', async () => {
  const root = tempDir('maestro-signoff-task-');
  const folder = join(root, '.maestro/docs/features/tasks/T66-demo-task');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'qa-plan.md'), '# QA\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Opens the browser | AC1 | manual | y | |\n');
  writeFileSync(join(folder, 'signoff.md'), '# Sign-off: T66\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Opens the browser | manual | y | Pass | | |\n');
  initRepo(root);
  const server = createDocsServer({ root, env: {} });
  const port = await listen(server);
  try {
    const page = await call(port, '/signoff/tasks/T66-demo-task');
    assert.equal(page.status, 200);
    assert.match(page.body, /Opens the browser/);
    assert.match(page.body, /Pass/);
    for (const bad of ['/signoff/tasks/T66-demo-task/../../../secret', '/signoff/tasks/../tasks/T66-demo-task', '/signoff/tasks/T66-missing-task']) {
      assert.equal((await call(port, bad)).status, 404, bad);
    }
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a sign-off doc with an invalid row shows the problem and is never rewritten (#200)', async () => {
  const root = tempDir('maestro-signoff-bad-');
  const path = join(root, '.maestro/signoff/demo.md');
  mkdirSync(join(root, '.maestro/signoff'), { recursive: true });
  writeFileSync(path, '# Sign-off: demo\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Demo <b> | manual | y | Pass | Unverified | |\n');
  const before = readFileSync(path, 'utf8');
  initRepo(root);
  const server = createDocsServer({ root, env: {} });
  const port = await listen(server);
  try {
    const page = await call(port, '/signoff/branch/demo');
    assert.equal(page.status, 422);
    assert.match(page.body, /S1: User must be blank, Works or Broken \(got &quot;Unverified&quot;\)/);
    const post = await call(port, '/signoff/branch/demo', 'POST', JSON.stringify({ verdicts: { S1: 'Works' } }));
    assert.equal(post.status, 422);
    assert.equal(readFileSync(path, 'utf8'), before);
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});
