import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSelector, escapeCssIdent, overlay, reloadScope, shouldReload, type SelectorElement } from '../../src/serve/overlay.ts';

function el(tagName: string, opts: Partial<SelectorElement> = {}): SelectorElement {
  return { id: '', tagName, parentElement: null, children: [], ...opts };
}

test('reloadScope maps /ux/ paths to their folder, everything else to null', () => {
  assert.equal(reloadScope('/ux/s/v2/a.html'), 'ux/s/versions/v2/');
  assert.equal(reloadScope('/ux/s/reference/a.png'), 'ux/s/reference/');
  assert.equal(reloadScope('/ux/s/a.html'), 'ux/s/mockups/');
  assert.equal(reloadScope('/ux/s/'), 'ux/s/mockups/');
  assert.equal(reloadScope('/docs/guide.md'), 'guide.md');
  assert.equal(reloadScope('/docs/features/shop/F1-cart/architecture.md'), 'features/shop/F1-cart/architecture.md');
  assert.equal(reloadScope('/docs/'), '*.md');
  assert.equal(reloadScope('/docs'), '*.md');
  assert.equal(reloadScope('/mockups/demo/F1-x/checkout.html'), null);
  assert.equal(reloadScope('/docs-repo/docs/guide.md'), 'docs-repo:docs/guide.md');
});

test('shouldReload reloads only within scope, or always when scope is null, or any .md for "*.md"', () => {
  assert.equal(shouldReload('ux/s/mockups/', 'ux/s/versions/v2/a.html'), false);
  assert.equal(shouldReload('ux/s/mockups/', 'ux/s/mockups/a.html'), true);
  assert.equal(shouldReload(null, 'anything'), true);
  assert.equal(shouldReload('guide.md', 'guide.md'), true);
  assert.equal(shouldReload('guide.md', 'other.md'), false);
  assert.equal(shouldReload('*.md', 'prd/x.md'), true);
});

test('shouldReload scopes docs-repo events to their own page, and "*.md" still catches them, but ux/mockup scoping still ignores them', () => {
  assert.equal(shouldReload('docs-repo:docs/guide.md', 'docs-repo:docs/guide.md'), true);
  assert.equal(shouldReload('docs-repo:docs/guide.md', 'docs-repo:docs/other.md'), false);
  assert.equal(shouldReload('docs-repo:docs/guide.md', 'docs/guide.md'), false);
  assert.equal(shouldReload('*.md', 'docs-repo:docs/guide.md'), true);
  assert.equal(shouldReload('ux/s/mockups/', 'docs-repo:docs/guide.md'), false);
  assert.equal(shouldReload(null, 'docs-repo:docs/guide.md'), false);
  assert.equal(shouldReload(null, 'guide.md'), true);
});

test('overlay(html) without options adds only live reload', () => {
  const html = '<html><body><h1>Hi</h1></body></html>';
  const out = overlay(html);
  assert.equal(out.match(/new EventSource\("\/events"\)/g)?.length, 1);
  assert.doesNotMatch(out, /maestro-feedback|>Feedback<|fetch\('\/feedback'/);
  assert.doesNotMatch(out, /maestro-pin/);
  assert.doesNotMatch(out, /maestro-ux-bar/);
  assert.equal(out, overlay(html));
});

test('navigate listener validates origin, acknowledges with keepalive, and stays separate from reload', () => {
  const html = overlay('<body></body>');
  const listener = html.indexOf("addEventListener('navigate'");
  const shapeCheck = html.indexOf('/^\\/(?!\\/|\\\\)/', listener);
  const validation = html.indexOf('location.origin', listener);
  const ack = html.indexOf('/__maestro/navigated', listener);
  const move = html.indexOf('location.href =', listener);
  assert.ok(listener >= 0 && shapeCheck > listener && validation > shapeCheck && ack > validation && move > ack);
  assert.match(html.slice(listener, move), /new URL\(/);
  assert.match(html.slice(ack, move), /keepalive:\s*true/);
  assert.match(html, /\.onmessage\s*=/);
  assert.equal(shouldReload('docs/a.md', 'docs/b.md'), false);
});

test('overlay with ux options injects version links and live reload once', () => {
  const html = '<html><body><h1>Hi</h1></body></html>';
  const out = overlay(html, { ux: { slug: 's', version: 'v0', versions: [0, 1] } });
  assert.doesNotMatch(out, /maestro-pin/);
  assert.match(out, /function shouldReload/);
  assert.match(out, /function reloadScope/);
  assert.match(out, />current<\/a>/);
  assert.match(out, /'\/v' \+ n/);
  assert.match(out, />Compare</);
  assert.match(out, /maestro-ux-banner/);
  assert.equal(out.match(/new EventSource\("\/events"\)/g)?.length, 1);
  assert.doesNotMatch(out, /maestro-feedback|>Feedback<|fetch\('\/feedback'/);
  assert.equal(out.match(/function shouldReload/g)?.length, 1);
});

test('overlay keeps the full remaining path (not just one segment) for the version links', () => {
  const out = overlay('<body></body>', { ux: { slug: 's', version: 'current', versions: [0] } });
  assert.match(out, /fileSegments\.map/);
  assert.match(out, /function encodePath/);
  assert.match(out, /rest\.slice\(1\) : rest/);
});

test('buildSelector uses #id only when it is unique, else a tag:nth-of-type path up to body', () => {
  const body = el('BODY');
  const container = el('DIV', { id: 'app', parentElement: body });
  body.children = [container];
  const list = el('UL', { parentElement: container });
  container.children = [list];
  const itemA = el('LI', { parentElement: list });
  const itemB = el('LI', { parentElement: list });
  const itemC = el('LI', { parentElement: list });
  list.children = [itemA, itemB, itemC];
  const span = el('SPAN', { parentElement: itemB });
  itemB.children = [span];

  assert.equal(buildSelector(container, () => true), '#app');

  const notUnique = () => false;
  assert.equal(buildSelector(span, notUnique), 'div:nth-of-type(1) > ul:nth-of-type(1) > li:nth-of-type(2) > span:nth-of-type(1)');

  itemB.id = 'dup';
  // an id that exists but resolves to more than one element is skipped
  assert.equal(buildSelector(span, notUnique), 'div:nth-of-type(1) > ul:nth-of-type(1) > li:nth-of-type(2) > span:nth-of-type(1)');
  // a genuinely unique ancestor id stops the walk there
  assert.equal(buildSelector(span, (id) => id === 'dup'), '#dup > span:nth-of-type(1)');
});

test('escapeCssIdent escapes a leading digit and special characters', () => {
  assert.equal(escapeCssIdent('123'), '\\31 23');
  assert.equal(escapeCssIdent('a:b'), 'a\\:b');
  assert.equal(escapeCssIdent('safe-id_1'), 'safe-id_1');
});
