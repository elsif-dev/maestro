import { test } from 'node:test';
import assert from 'node:assert/strict';
import { breadcrumb, docUrl, resolveRelativeLink, siblings } from '../../src/serve/docs-nav.ts';

test('docUrl encodes each segment under its prefix', () => {
  assert.equal(docUrl('docs', 'features/shop/F1-cart/architecture.md'), '/docs/features/shop/F1-cart/architecture.md');
  assert.equal(docUrl('docs-repo', 'docs/a b.md'), '/docs-repo/docs/a%20b.md');
});

test('breadcrumb labels prd, feature and ux docs with Docs index first', () => {
  assert.deepEqual(breadcrumb('docs', 'prd/x.md'), [
    { label: 'Docs index', url: '/docs/' },
    { label: 'PRDs', url: null },
    { label: 'x.md', url: null },
  ]);
  assert.deepEqual(breadcrumb('docs', 'features/shop/F1-cart/architecture.md'), [
    { label: 'Docs index', url: '/docs/' },
    { label: 'Features', url: null },
    { label: 'shop/F1-cart', url: null },
    { label: 'architecture.md', url: null },
  ]);
  assert.deepEqual(breadcrumb('docs', 'ux/checkout/notes.md'), [
    { label: 'Docs index', url: '/docs/' },
    { label: 'UX reviews', url: null },
    { label: 'checkout', url: '/ux/checkout/' },
    { label: 'notes.md', url: null },
  ]);
  assert.deepEqual(breadcrumb('docs-repo', 'docs/guide.md'), [
    { label: 'Docs index', url: '/docs/' },
    { label: 'Repo docs', url: '/docs/' },
    { label: 'guide.md', url: null },
  ]);
});

test('siblings lists other docs in the same directory with the current one marked', () => {
  const all = ['features/shop/F1-cart/architecture.md', 'features/shop/F1-cart/qa-plan.md', 'prd/x.md'];
  const result = siblings('docs', all, 'features/shop/F1-cart/architecture.md');
  assert.deepEqual(result, [
    { name: 'architecture.md', url: '/docs/features/shop/F1-cart/architecture.md', current: true },
    { name: 'qa-plan.md', url: '/docs/features/shop/F1-cart/qa-plan.md', current: false },
  ]);
});

test('resolveRelativeLink resolves against the doc directory and keeps a fragment', () => {
  assert.equal(resolveRelativeLink('features/shop/F1-cart', './architecture.md'), 'features/shop/F1-cart/architecture.md');
  assert.equal(resolveRelativeLink('features/shop/F1-cart', '../../../prd/x.md'), 'prd/x.md');
  assert.equal(resolveRelativeLink('features/shop/F1-cart', 'x.md#anchor'), 'features/shop/F1-cart/x.md#anchor');
  assert.equal(resolveRelativeLink('', 'a b.md'), 'a%20b.md');
});

test('resolveRelativeLink refuses links that escape the root', () => {
  assert.equal(resolveRelativeLink('prd', '../../secret.md'), null);
  assert.equal(resolveRelativeLink('', '../secret.md'), null);
  assert.equal(resolveRelativeLink('prd', ''), null);
});

test('resolveRelativeLink keeps a ?query separate from the path, not percent-encoded', () => {
  assert.equal(resolveRelativeLink('prd', 'guide.md?raw'), 'prd/guide.md?raw');
  assert.equal(resolveRelativeLink('prd', 'guide.md?raw#top'), 'prd/guide.md?raw#top');
  assert.equal(resolveRelativeLink('', './a b.md?x=1'), 'a%20b.md?x=1');
});

test('resolveRelativeLink with allowedRoots only rewrites a link inside one of those roots', () => {
  const roots = ['docs', 'notes'];
  assert.equal(resolveRelativeLink('docs/guide', './x.md', roots), 'docs/guide/x.md');
  assert.equal(resolveRelativeLink('docs/guide', '../../notes/y.md', roots), 'notes/y.md');
  assert.equal(resolveRelativeLink('docs/guide', '../../other/z.md', roots), null);
});
