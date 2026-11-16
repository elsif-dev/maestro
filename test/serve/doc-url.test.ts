import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../helpers/tmp.ts';
import { resolveDocsPath, signoffData } from '../../src/serve/server.ts';
import { resolveRepoDocPath } from '../../src/serve/docs-index.ts';
import { repoPathToUrlPath, repoDocPathToUrlPath, runsPathToUrlPath, resolvePathToUrlPath, refToUrlPath } from '../../src/serve/doc-url.ts';
import { resolveRef } from '../../src/feature/ref.ts';

function fixture() {
  const root = tempDir('maestro-doc-url-');
  const main = tempDir('maestro-runs-main-');
  const docs = join(root, '.maestro/docs');
  const feature = join(docs, 'features/shop/F1-cart');
  const ux = join(docs, 'ux/review-only');
  for (const dir of [join(docs, 'prd'), feature, join(feature, 'mockups'), join(ux, 'mockups'), join(ux, 'versions/v2'), join(root, 'docs'), join(main, '.maestro/runs/ideas'), join(main, '.maestro/runs/issues')]) mkdirSync(dir, { recursive: true });
  const prd = join(docs, 'prd/2026-01-01-shop.md');
  writeFileSync(prd, '# Shop\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | Cart | 2 |\n| F2 | Empty | 3 |\n');
  mkdirSync(join(docs, 'features/shop/F2-empty'), { recursive: true });
  for (const name of ['architecture.md', 'qa-plan.md', 'plan.md', 'mockups/cart.html', 'mockups/data.txt', 'mockups/colour.ansi']) writeFileSync(join(feature, name), `# ${name}`);
  writeFileSync(join(docs, 'notes.txt'), 'notes');
  writeFileSync(join(ux, 'ux.md'), '# Review');
  writeFileSync(join(ux, 'mockups/screen.html'), '<h1>Screen</h1>');
  writeFileSync(join(ux, 'versions/v2/screen.html'), '<h1>Version</h1>');
  const repo = join(root, 'docs/setup.md'); writeFileSync(repo, '# Setup');
  writeFileSync(join(docs, 'special name.md'), '# Special');
  const idea = join(main, '.maestro/runs/ideas/concept.md'); writeFileSync(idea, '# Concept');
  const issue = join(main, '.maestro/runs/issues/batch.md'); writeFileSync(issue, '# Batch');
  return { root, main, docs, feature, ux, prd, repo, idea, issue };
}

test('repository docs map to exact routes that resolve back to their files', () => {
  const f = fixture();
  for (const [path, expected] of [
    [f.prd, '/docs/prd/2026-01-01-shop.md'],
    ...['architecture.md', 'qa-plan.md', 'plan.md'].map((name) => [join(f.feature, name), `/docs/features/shop/F1-cart/${name}`]),
  ]) {
    assert.equal(repoPathToUrlPath(f.root, path!), expected);
    assert.equal(resolveDocsPath(f.root, expected!), path);
  }
  assert.equal(repoPathToUrlPath(f.root, join(f.root, 'outside.md')), null);
  assert.equal(repoPathToUrlPath(f.root, join(f.docs, 'special name.md')), '/docs/special%20name.md');
  assert.equal(resolveDocsPath(f.root, '/docs/special%20name.md'), join(f.docs, 'special name.md'));
  assert.equal(repoPathToUrlPath(f.root, join(f.ux, 'ux.md')), '/ux/review-only/');
  assert.equal(repoPathToUrlPath(f.root, join(f.ux, 'versions/v2/screen.html')), '/ux/review-only/v2/screen.html');
  assert.equal(repoPathToUrlPath(f.root, join(f.feature, 'mockups/cart.html')), '/mockups/shop/F1-cart/cart.html');
  assert.equal(resolveDocsPath(f.root, '/mockups/shop/F1-cart/cart.html'), join(f.feature, 'mockups/cart.html'));
  assert.equal(repoPathToUrlPath(f.root, join(f.docs, 'notes.txt')), null);
  assert.equal(repoPathToUrlPath(f.root, join(f.feature, 'mockups/data.txt')), '/mockups/shop/F1-cart/data.txt');
  assert.equal(repoPathToUrlPath(f.root, join(f.feature, 'mockups/colour.ansi')), '/mockups/shop/F1-cart/colour.ansi');
  assert.equal(repoPathToUrlPath(f.root, '.maestro/docs/../secret.md'), null);
  symlinkSync(join(f.feature, 'architecture.md'), join(f.feature, 'link.md'));
  assert.equal(repoPathToUrlPath(f.root, join(f.feature, 'link.md')), null);
});

test('configured repo docs and main-checkout run files map to their served routes', () => {
  const f = fixture();
  assert.equal(repoDocPathToUrlPath(f.root, ['docs/**'], 'docs/setup.md'), '/docs-repo/docs/setup.md');
  assert.equal(resolveRepoDocPath(f.root, ['docs/**'], 'docs/setup.md'), f.repo);
  assert.equal(repoDocPathToUrlPath(f.root, ['guide/**'], f.repo), null);
  assert.equal(runsPathToUrlPath(f.main, f.idea), '/runs/ideas/concept.md');
  assert.equal(runsPathToUrlPath(f.main, f.issue), '/runs/issues/batch.md');
  symlinkSync(f.issue, join(f.main, '.maestro/runs/ideas/linked.md'));
  assert.equal(runsPathToUrlPath(f.main, join(f.main, '.maestro/runs/ideas/linked.md')), null);
  for (const path of [join(f.main, '.maestro/runs/other/x.md'), join(f.main, '.maestro/runs/ideas/x.txt'), `${f.main}/.maestro/runs/ideas/../issues/batch.md`, f.prd]) assert.equal(runsPathToUrlPath(f.main, path), null, path);
  writeFileSync(join(f.main, '.maestro/runs/ideas/.hidden.md'), '# Hidden');
  assert.equal(runsPathToUrlPath(f.main, join(f.main, '.maestro/runs/ideas/.hidden.md')), null);
  assert.equal(runsPathToUrlPath(f.main, join(f.main, '.maestro/runs/ideas/missing.md')), null);
  {
    const elsewhere = tempDir('maestro-runs-elsewhere-');
    mkdirSync(join(elsewhere, 'ideas'), { recursive: true });
    writeFileSync(join(elsewhere, 'ideas/note.md'), '# Note');
    const main2 = tempDir('maestro-runs-main2-');
    mkdirSync(join(main2, '.maestro'), { recursive: true });
    symlinkSync(elsewhere, join(main2, '.maestro/runs'));
    assert.equal(runsPathToUrlPath(main2, join(main2, '.maestro/runs/ideas/note.md')), null);
  }
  assert.equal(resolvePathToUrlPath(f.root, f.main, ['docs/**'], f.prd), '/docs/prd/2026-01-01-shop.md');
  assert.equal(resolvePathToUrlPath(f.root, f.main, ['docs/**'], f.idea), '/runs/ideas/concept.md');
  assert.equal(resolvePathToUrlPath(f.root, f.main, ['docs/**'], f.repo), '/docs-repo/docs/setup.md');
});

test('refs use the actual PRD, UX, mockup, and signoff route rules', () => {
  const f = fixture();
  const shop = resolveRef(f.root, 'shop');
  const shopF1 = resolveRef(f.root, 'shop F1');
  const shopF2 = resolveRef(f.root, 'shop F2');
  assert.equal(refToUrlPath(f.root, shop, 'prd'), '/docs/prd/2026-01-01-shop.md');
  for (const kind of ['architecture', 'qa-plan', 'plan'] as const) assert.equal(refToUrlPath(f.root, shopF1, kind), `/docs/features/shop/F1-cart/${kind}.md`);
  assert.equal(refToUrlPath(f.root, 'review-only', 'ux'), '/ux/review-only/');
  assert.equal(refToUrlPath(f.root, 'review-only', 'mockup', { file: 'screen.html', version: 'v2' }), '/ux/review-only/v2/screen.html');
  assert.equal(refToUrlPath(f.root, shopF1, 'mockup', { file: 'cart.html' }), '/mockups/shop/F1-cart/cart.html');
  assert.equal(refToUrlPath(f.root, shopF1, 'mockup', { file: 'data.txt' }), '/mockups/shop/F1-cart/data.txt');
  assert.equal(refToUrlPath(f.root, shopF1, 'mockup', { file: 'colour.ansi' }), '/mockups/shop/F1-cart/colour.ansi');
  assert.ok(signoffData(f.root, 'shop/F1-cart'));
  assert.equal(refToUrlPath(f.root, shopF1, 'signoff'), '/signoff/shop/F1-cart');
  assert.equal(signoffData(f.root, 'shop/F2-empty'), null);
  assert.equal(refToUrlPath(f.root, shopF2, 'signoff'), null);
  assert.equal(refToUrlPath(f.root, 'missing', 'ux'), null);
  assert.equal(refToUrlPath(f.root, 'review-only', 'mockup', { file: '../secret.html' }), null);
  // A feature UX ref opens its mockup index; a plain string still cannot be a signoff ref.
  assert.equal(refToUrlPath(f.root, shopF1, 'ux'), '/mockups/shop/F1-cart/');
  assert.equal(refToUrlPath(f.root, 'shop F1', 'signoff'), null);
});
