import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDocsServer, resolveDocsPath } from '../../src/serve/server.ts';
import { init } from '../../src/ux/init.ts';
import { revert, snapshot } from '../../src/ux/versions.ts';
import { tempDir } from '../helpers/tmp.ts';

const csp = "default-src 'self' 'unsafe-inline'; connect-src 'self'";

function uxMd(slug: string, screens: string): string {
  return [
    `# ${slug}`,
    '**Status:** Draft',
    `**Review:** ${slug}`,
    '**Source:** abc123; reference screenshots: yes',
    '',
    '## Flows',
    '',
    '## Screens and states',
    screens,
    '',
    '## Accessibility',
    '',
    '## Changes from current app',
    '',
    'none',
    '',
    '## Revisions',
    'v0: current app',
    '',
  ].join('\n');
}

function setupRoot(): string {
  const root = tempDir('maestro-ux-serve-');
  const docs = join(root, '.maestro/docs');
  const review = join(docs, 'ux/demo-flow');
  mkdirSync(join(review, 'mockups/assets'), { recursive: true });
  mkdirSync(join(review, 'mockups/settings'), { recursive: true });
  mkdirSync(join(review, 'versions/v0/settings'), { recursive: true });
  mkdirSync(join(review, 'reference'), { recursive: true });
  writeFileSync(join(review, 'ux.md'), uxMd('demo-flow', '- Checkout: mockups/checkout.html\n- Profile: `mockups/settings/profile.html`'));
  writeFileSync(join(review, 'mockups/checkout.html'), '<html><body><h1>Checkout current</h1></body></html>');
  writeFileSync(join(review, 'mockups/assets/tokens.css'), ':root { --x: 1 }');
  writeFileSync(join(review, 'mockups/settings/profile.html'), '<html><body><h1>Profile current</h1></body></html>');
  writeFileSync(join(review, 'versions/v0/checkout.html'), '<html><body><h1>Checkout v0</h1></body></html>');
  writeFileSync(join(review, 'versions/v0/settings/profile.html'), '<html><body><h1>Profile v0</h1></body></html>');
  writeFileSync(join(review, 'reference/checkout.png'), 'PNGDATA');
  writeFileSync(join(review, 'rounds.jsonl'), `${JSON.stringify({ round: 0, at: '2026-01-01T00:00:00.000Z', kind: 'snapshot', summary: 'current app' })}\n`);

  // A second, unrelated review — used below as the target of a cross-folder
  // symlink escape from inside demo-flow/mockups.
  const other = join(docs, 'ux/other-flow');
  mkdirSync(join(other, 'mockups'), { recursive: true });
  writeFileSync(join(other, 'ux.md'), uxMd('other-flow', '- Other: mockups/other.html'));
  writeFileSync(join(other, 'mockups/other.html'), '<html><body><h1>Other review\'s secret</h1></body></html>');

  const secret = join(root, 'secret.html');
  writeFileSync(secret, 'SECRET');
  symlinkSync(secret, join(review, 'mockups/escape.html'));
  // A symlink inside one review's mockups/ pointing at another review's
  // mockups/ — still under .maestro/docs/, so a plain "escapes the docs
  // root" check would miss it.
  symlinkSync(join(other, 'mockups'), join(review, 'mockups/cross'));

  // A review whose own directory is a symlink to demo-flow's — the whole
  // chain down to the scoped folder must be checked, not just the final file.
  symlinkSync(review, join(docs, 'ux/symlinked-review'));

  // A review with a real directory, but whose ux.md is itself a symlink.
  const symlinkedUxDoc = join(docs, 'ux/symlinked-ux-md');
  mkdirSync(join(symlinkedUxDoc, 'mockups'), { recursive: true });
  symlinkSync(join(review, 'ux.md'), join(symlinkedUxDoc, 'ux.md'));

  // A review with a real ux.md, but whose rounds.jsonl is itself a symlink.
  const symlinkedRounds = join(docs, 'ux/symlinked-rounds');
  mkdirSync(join(symlinkedRounds, 'mockups'), { recursive: true });
  writeFileSync(join(symlinkedRounds, 'ux.md'), uxMd('symlinked-rounds', '- X: mockups/x.html'));
  writeFileSync(join(symlinkedRounds, 'mockups/x.html'), '<h1>X</h1>');
  symlinkSync(join(review, 'rounds.jsonl'), join(symlinkedRounds, 'rounds.jsonl'));

  // A review with a real mockups/ux.md, but whose versions/ dir is itself a
  // symlink — the version bar must treat it as absent, not list through it.
  const symlinkedVersions = join(docs, 'ux/symlinked-versions');
  mkdirSync(join(symlinkedVersions, 'mockups'), { recursive: true });
  writeFileSync(join(symlinkedVersions, 'ux.md'), uxMd('symlinked-versions', '- A: mockups/a.html'));
  writeFileSync(join(symlinkedVersions, 'mockups/a.html'), '<html><body><h1>A</h1></body></html>');
  symlinkSync(join(review, 'versions'), join(symlinkedVersions, 'versions'));

  // A review with a real mockups/ux.md, but whose reference/ dir is itself a
  // symlink — the index must treat it as absent, not list through it.
  const symlinkedReference = join(docs, 'ux/symlinked-reference');
  mkdirSync(join(symlinkedReference, 'mockups'), { recursive: true });
  writeFileSync(join(symlinkedReference, 'ux.md'), uxMd('symlinked-reference', '- A: mockups/a.html'));
  writeFileSync(join(symlinkedReference, 'mockups/a.html'), '<html><body><h1>A</h1></body></html>');
  symlinkSync(join(review, 'reference'), join(symlinkedReference, 'reference'));

  return root;
}

function listen(server: ReturnType<typeof createDocsServer>): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function close(server: ReturnType<typeof createDocsServer>): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function get(port: number, path: string): Promise<{ status: number; type: string; csp?: string; body: string }> {
  return new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` }, signal: AbortSignal.timeout(5000) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), csp: res.headers['content-security-policy'], body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
}

test('F9 S9 current and archived frame routes retain the ux bar', async () => {
  const root = tempDir('maestro-f9-ux-routes-');
  const review = join(root, '.maestro/docs/ux/demo-flow');
  mkdirSync(join(review, 'mockups'), { recursive: true });
  mkdirSync(join(review, 'versions/v0'), { recursive: true });
  mkdirSync(join(review, 'reference'), { recursive: true });
  writeFileSync(join(review, 'ux.md'), uxMd('demo-flow', '- mockups/checkout.html\n- mockups/plain.txt\n- mockups/colour.ansi'));
  writeFileSync(join(review, 'mockups/checkout.html'), '<html><body>Checkout</body></html>');
  writeFileSync(join(review, 'mockups/plain.txt'), 'error: disk full <missing>');
  writeFileSync(join(review, 'mockups/colour.ansi'), '\x1b[1;31merror: disk full\x1b[0m');
  writeFileSync(join(review, 'versions/v0/colour.ansi'), '\x1b[31molder\x1b[0m');
  writeFileSync(join(review, 'reference/shot.png'), 'PNGDATA');
  writeFileSync(join(review, 'reference/plain.txt'), 'reference text');
  const server = createDocsServer({ root, env: {} });
  const port = await listen(server);
  try {
    const index = await get(port, '/ux/demo-flow/');
    assert.match(index.body, /href="\/ux\/demo-flow\/plain\.txt"/);
    assert.match(index.body, /href="\/ux\/demo-flow\/colour\.ansi"/);
    for (const file of ['plain.txt', 'colour.ansi', 'v0/colour.ansi']) {
      const response = await get(port, `/ux/demo-flow/${file}`);
      assert.equal(response.status, 200, file);
      assert.equal(response.type, 'text/html; charset=utf-8', file);
      assert.equal(response.csp, csp, file);
      assert.ok(response.body.includes('<pre class="terminal" tabindex="0">'), file);
      assert.ok(response.body.includes('id="maestro-ux-bar"'), file);
    }
    const html = await get(port, '/ux/demo-flow/checkout.html');
    assert.equal(html.status, 200);
    assert.match(html.body, /Checkout/);
    assert.match(html.body, /id="maestro-ux-bar"/);
    const png = await get(port, '/ux/demo-flow/reference/shot.png');
    assert.equal(png.status, 200);
    assert.match(png.type, /image\/png/);
    assert.equal(png.body, 'PNGDATA');
  } finally { await close(server); rmSync(root, { recursive: true, force: true }); }
});

test('F9 S9 reference frame renders as a panel with the ux bar', async () => {
  const root = tempDir('maestro-f9-ux-reference-');
  const review = join(root, '.maestro/docs/ux/demo-flow');
  mkdirSync(join(review, 'mockups'), { recursive: true });
  mkdirSync(join(review, 'reference'), { recursive: true });
  writeFileSync(join(review, 'ux.md'), uxMd('demo-flow', '- mockups/checkout.html'));
  writeFileSync(join(review, 'mockups/checkout.html'), '<html><body>Checkout</body></html>');
  writeFileSync(join(review, 'reference/plain.txt'), 'reference text');
  writeFileSync(join(review, 'reference/shot.png'), 'PNGDATA');
  const server = createDocsServer({ root, env: {} });
  const port = await listen(server);
  try {
    const response = await get(port, '/ux/demo-flow/reference/plain.txt');
    assert.equal(response.status, 200);
    assert.equal(response.type, 'text/html; charset=utf-8');
    assert.equal(response.csp, csp);
    assert.ok(response.body.includes('<pre class="terminal" tabindex="0">'));
    assert.ok(response.body.includes('id="maestro-ux-bar"'));
    const png = await get(port, '/ux/demo-flow/reference/shot.png');
    assert.equal(png.status, 200);
    assert.match(png.type, /image\/png/);
    assert.equal(png.body, 'PNGDATA');
  } finally { await close(server); rmSync(root, { recursive: true, force: true }); }
});

test('serves /ux/ index, versions, assets, reference, nested mockups and compare', async () => {
  const root = setupRoot();
  const server = createDocsServer({ root, env: {} });
  const port = await listen(server);
  try {
    const index = await get(port, '/ux/demo-flow/');
    assert.equal(index.status, 200);
    assert.match(index.type, /text\/html/);
    assert.match(index.body, /<a href="\/ux\/demo-flow\/checkout\.html">Checkout<\/a>/);
    assert.match(index.body, /<a href="\/ux\/demo-flow\/settings\/profile\.html">Profile<\/a>/);
    assert.match(index.body, /v0: current app/);

    const current = await get(port, '/ux/demo-flow/checkout.html');
    assert.equal(current.status, 200);
    assert.equal(current.csp, csp);
    assert.match(current.body, /Checkout current/);
    assert.equal(current.body.match(/new EventSource\("\/events"\)/g)?.length, 1);
    assert.match(current.body, /maestro-ux-bar/);
    assert.doesNotMatch(current.body, /maestro-feedback|>Feedback<|>Pin<|fetch\('\/feedback'/);

    const v0 = await get(port, '/ux/demo-flow/v0/checkout.html');
    assert.equal(v0.status, 200);
    assert.equal(v0.csp, csp);
    assert.match(v0.body, /Checkout v0/);
    assert.match(v0.body, /maestro-ux-bar/);
    assert.doesNotMatch(v0.body, /maestro-feedback|>Feedback<|>Pin<|fetch\('\/feedback'/);

    const nested = await get(port, '/ux/demo-flow/settings/profile.html');
    assert.equal(nested.status, 200);
    assert.match(nested.body, /Profile current/);
    const nestedV0 = await get(port, '/ux/demo-flow/v0/settings/profile.html');
    assert.equal(nestedV0.status, 200);
    assert.match(nestedV0.body, /Profile v0/);

    const css = await get(port, '/ux/demo-flow/assets/tokens.css');
    assert.equal(css.status, 200);
    assert.match(css.type, /text\/css/);
    assert.equal(css.body, ':root { --x: 1 }');

    const png = await get(port, '/ux/demo-flow/reference/checkout.png');
    assert.equal(png.status, 200);
    assert.match(png.type, /image\/png/);
    assert.equal(png.body, 'PNGDATA');

    const compare = await get(port, '/ux/demo-flow/compare?file=checkout.html&a=v0&b=current');
    assert.equal(compare.status, 200);
    assert.match(compare.body, /src="\/ux\/demo-flow\/v0\/checkout\.html"/);
    assert.match(compare.body, /src="\/ux\/demo-flow\/checkout\.html"/);

    // A nested file name is allowed in the compare query now — only an
    // actual traversal segment is refused.
    const nestedCompare = await get(port, '/ux/demo-flow/compare?file=settings/profile.html&a=v0&b=current');
    assert.equal(nestedCompare.status, 200);
    assert.match(nestedCompare.body, /src="\/ux\/demo-flow\/v0\/settings\/profile\.html"/);
    assert.match(nestedCompare.body, /src="\/ux\/demo-flow\/settings\/profile\.html"/);

    for (const path of [
      '/ux/demo-flow/../secret.html',
      '/ux/demo-flow/%2e%2e/secret.html',
      '/ux/demo-flow/%252e%252e/secret.html',
      '/ux/demo-flow//etc/passwd',
      '/ux/demo-flow/escape.html',
      // a symlink inside mockups/ that points at ANOTHER review, still under
      // .maestro/docs/ — must still 404, not just "outside docs" escapes
      '/ux/demo-flow/cross/other.html',
      '/ux/BAD/',
      '/ux/BAD/checkout.html',
      '/ux/demo-flow/compare?file=checkout.html&a=v99&b=current',
      '/ux/demo-flow/compare?file=settings/../checkout.html&a=v0&b=current',
      '/ux/demo-flow/compare?file=../checkout.html&a=v0&b=current',
      // the review directory itself is a symlink
      '/ux/symlinked-review/',
      '/ux/symlinked-review/checkout.html',
      // ux.md itself is a symlink
      '/ux/symlinked-ux-md/',
    ]) {
      assert.equal((await get(port, path)).status, 404, path);
    }
    assert.equal(resolveDocsPath(root, '/ux/demo-flow/%2e%2e/secret.html'), null);
    assert.equal(resolveDocsPath(root, '/ux/BAD/checkout.html'), null);
    assert.equal(resolveDocsPath(root, '/ux/demo-flow/cross/other.html'), null);
    assert.equal(resolveDocsPath(root, '/ux/symlinked-review/checkout.html'), null);

    // rounds.jsonl is a symlink: the index still renders (ux.md and the
    // mockup are real), but the symlinked rounds are never followed.
    const symlinkedRoundsIndex = await get(port, '/ux/symlinked-rounds/');
    assert.equal(symlinkedRoundsIndex.status, 200);
    assert.doesNotMatch(symlinkedRoundsIndex.body, /v0: current app/);

    // versions/ is a symlink: the mockup itself still renders, but the
    // version bar lists no versions (never lists through the symlink).
    const symlinkedVersionsFile = await get(port, '/ux/symlinked-versions/a.html');
    assert.equal(symlinkedVersionsFile.status, 200);
    assert.match(symlinkedVersionsFile.body, /const versions = \[\];/);

    // reference/ is a symlink: the index still renders, but with no
    // Reference section and none of the symlinked-through images.
    const symlinkedReferenceIndex = await get(port, '/ux/symlinked-reference/');
    assert.equal(symlinkedReferenceIndex.status, 200);
    assert.doesNotMatch(symlinkedReferenceIndex.body, /<h2>Reference<\/h2>/);
    assert.doesNotMatch(symlinkedReferenceIndex.body, /checkout\.png/);
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('UX listing contains exactly recursive renderable mockups and omits assets', async () => {
  const root = setupRoot();
  const review = join(root, '.maestro/docs/ux/demo-flow');
  writeFileSync(join(review, 'mockups/output.txt'), 'frame');
  writeFileSync(join(review, 'mockups/nested.ansi'), '\u001b[31merror');
  writeFileSync(join(review, 'mockups/settings/summary.htm'), '<h1>Summary</h1>');
  writeFileSync(join(review, 'mockups/ignored.HTML'), '<h1>Uppercase extension</h1>');
  const outside = join(root, 'outside.html');
  writeFileSync(outside, '<h1>must not be listed</h1>');
  symlinkSync(outside, join(review, 'mockups/leaked.html'));
  const feature = join(root, '.maestro/docs/features/demo/F1-feature/mockups');
  mkdirSync(join(feature, 'nested'), { recursive: true });
  for (const file of ['screen.html', 'nested/state.htm', 'output.txt', 'error.ansi']) {
    writeFileSync(join(feature, file), file);
  }
  writeFileSync(join(feature, 'style.css'), 'asset');
  writeFileSync(join(feature, 'ignored.HTML'), 'uppercase extension');
  symlinkSync(outside, join(feature, 'leaked.html'));
  symlinkSync(join(review, 'mockups/settings'), join(feature, 'linked'));
  const server = createDocsServer({ root, env: {} }); const port = await listen(server);
  try {
    const index = await get(port, '/ux/demo-flow/');
    assert.equal(index.status, 200);
    const screens = index.body.match(/<h2>Screens<\/h2><ul>(.*?)<\/ul>/s)?.[1];
    assert.ok(screens, 'UX page has a Screens list');
    assert.deepEqual([...screens.matchAll(/<a href="([^"]+)"/g)].map((match) => match[1]), [
      '/ux/demo-flow/checkout.html',
      '/ux/demo-flow/nested.ansi',
      '/ux/demo-flow/output.txt',
      '/ux/demo-flow/settings/profile.html',
      '/ux/demo-flow/settings/summary.htm',
    ]);

    const featureIndex = await get(port, '/mockups/demo/F1-feature/');
    assert.equal(featureIndex.status, 200);
    const mockups = featureIndex.body.match(/<h1>Mockups<\/h1><ul>(.*?)<\/ul>/s)?.[1];
    assert.ok(mockups, 'feature page has a Mockups list');
    assert.deepEqual([...mockups.matchAll(/<a href="([^"]+)"/g)].map((match) => match[1]), [
      '/mockups/demo/F1-feature/error.ansi',
      '/mockups/demo/F1-feature/nested/state.htm',
      '/mockups/demo/F1-feature/output.txt',
      '/mockups/demo/F1-feature/screen.html',
    ]);
  } finally { await close(server); rmSync(root, { recursive: true, force: true }); }
});

test('a symlinked .maestro or .maestro/docs refuses a /ux file route', async () => {
  const roots: string[] = [];
  for (const symlinkedComponent of ['.maestro', '.maestro/docs'] as const) {
    const real = tempDir('maestro-ux-real-');
    const root = tempDir('maestro-ux-fake-');
    roots.push(real, root);
    const realDocs = join(real, '.maestro/docs');
    const realReview = join(realDocs, 'ux/demo-flow');
    mkdirSync(join(realReview, 'mockups'), { recursive: true });
    writeFileSync(join(realReview, 'ux.md'), uxMd('demo-flow', '- Checkout: mockups/checkout.html'));
    writeFileSync(join(realReview, 'mockups/checkout.html'), '<html><body><h1>Checkout</h1></body></html>');

    if (symlinkedComponent === '.maestro') {
      symlinkSync(join(real, '.maestro'), join(root, '.maestro'));
    } else {
      mkdirSync(join(root, '.maestro'), { recursive: true });
      symlinkSync(realDocs, join(root, '.maestro/docs'));
    }

    const server = createDocsServer({ root, env: {} });
    const port = await listen(server);
    try {
      assert.equal((await get(port, '/ux/demo-flow/checkout.html')).status, 404, symlinkedComponent);
      assert.equal((await get(port, '/ux/demo-flow/')).status, 404, symlinkedComponent);
      assert.equal(resolveDocsPath(root, '/ux/demo-flow/checkout.html'), null, symlinkedComponent);
    } finally {
      await close(server);
    }
  }
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test('a revert round is listed as an event with no link; only rounds with a real version link to Compare', async () => {
  const root = tempDir('maestro-ux-revert-');
  const slug = 'revert-flow';
  init(root, slug, { sourceSha: 'abc123' });
  const review = join(root, '.maestro/docs/ux', slug);
  writeFileSync(join(review, 'ux.md'), uxMd(slug, '- Home: mockups/home.html'));
  writeFileSync(join(review, 'mockups/home.html'), '<html><body><h1>Home v0</h1></body></html>');

  let now = Date.parse('2026-03-01T00:00:00.000Z');
  snapshot(root, slug, { summary: 'v0', now: () => now }); // round 0, versions/v0

  writeFileSync(join(review, 'mockups/home.html'), '<html><body><h1>Home v1</h1></body></html>');
  now += 1000;
  snapshot(root, slug, { summary: 'v1', now: () => now }); // round 1, versions/v1

  now += 1000;
  // revert(..., 0) first takes a safety snapshot (round 2, versions/v2,
  // summary "before revert to v0"), then appends its own round (3) with no
  // versions/v3 of its own.
  revert(root, slug, 0, { now: () => now });

  const server = createDocsServer({ root, env: {} });
  const port = await listen(server);
  try {
    const index = await get(port, '/ux/revert-flow/');
    assert.equal(index.status, 200, index.body);

    assert.match(index.body, /<li>v0: v0 <a href="\/ux\/revert-flow\/compare\?file=home\.html&a=v0&b=current">Compare<\/a><\/li>/);
    assert.match(index.body, /<li>v1: v1 <a href="\/ux\/revert-flow\/compare\?file=home\.html&a=v1&b=current">Compare<\/a><\/li>/);
    assert.match(index.body, /<li>v2: before revert to v0 <a href="\/ux\/revert-flow\/compare\?file=home\.html&a=v2&b=current">Compare<\/a><\/li>/);
    assert.match(index.body, /<li>round 3: revert to v0<\/li>/);
    // the revert round is never rendered as a v<n> link or label
    assert.doesNotMatch(index.body, />v3[:<]/);
    assert.doesNotMatch(index.body, /a=v3&/);

    const compareLinks = [...index.body.matchAll(/href="(\/ux\/revert-flow\/compare\?[^"]+)"/g)].map((m) => m[1]!.replaceAll('&amp;', '&'));
    assert.equal(compareLinks.length, 3);
    for (const link of compareLinks) {
      const response = await get(port, link);
      assert.equal(response.status, 200, link);
    }

    // the mockup itself still shows all three real versions in its bar, never the revert round number
    const current = await get(port, '/ux/revert-flow/home.html');
    assert.match(current.body, /const versions = \[0,1,2\];/);
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});
