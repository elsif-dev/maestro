import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeElement, elementsInRegion, annotationPayload, liveOverlayScript, nextRetryDelay } from '../../src/serve/live-overlay.ts';
import { AnnotationInput } from '../../src/ux/annotations.ts';
import type { SelectorElement } from '../../src/serve/overlay.ts';

function el(tagName: string, opts: Partial<SelectorElement> = {}): SelectorElement {
  return { id: '', tagName, parentElement: null, children: [], ...opts };
}

test('describeElement trims snippet to 200 chars and adds scroll to box', () => {
  const body = el('BODY');
  const target = el('DIV', { id: 'app', parentElement: body });
  body.children = [target];
  const fakeEl = {
    ...target,
    textContent: '  ' + 'x'.repeat(250) + '  ',
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 30, height: 40 }),
  };

  const result = describeElement(fakeEl, { x: 100, y: 200 }, () => true);

  assert.equal(result.selector, '#app');
  assert.equal(result.snippet.length, 200);
  assert.equal(result.snippet, 'x'.repeat(200));
  assert.deepEqual(result.box, { x: 110, y: 220, w: 30, h: 40 });
});

test('elementsInRegion returns intersecting outermost elements, max 10', () => {
  const rect = { x: 0, y: 0, w: 100, h: 100 };
  const outer = { el: 'outer', depth: 1, box: { x: 0, y: 0, w: 50, h: 50 } };
  const inner = { el: 'inner', depth: 2, box: { x: 10, y: 10, w: 5, h: 5 } };
  const outside = { el: 'outside', depth: 1, box: { x: 500, y: 500, w: 10, h: 10 } };
  const many = Array.from({ length: 15 }, (_, i) => ({
    el: `many-${i}`,
    depth: 3,
    box: { x: 60 + i, y: 60, w: 1, h: 1 },
  }));

  const picked = elementsInRegion(rect, [outer, inner, outside, ...many]);

  assert.ok(!picked.includes('inner'), 'descendant of a chosen outer box is dropped');
  assert.ok(!picked.includes('outside'), 'non-intersecting candidate is dropped');
  assert.ok(picked.includes('outer'));
  assert.ok(picked.length <= 10);
});

test('annotationPayload url is pathname+search+hash and parses with AnnotationInput', () => {
  const payload = annotationPayload({
    clientId: 'c1',
    slug: 'feature-x',
    kind: 'element',
    location: { pathname: '/settings/profile', search: '?tab=1', hash: '#top' },
    title: 'Profile',
    viewport: { w: 1200, h: 800, dpr: 2, scrollX: 0, scrollY: 50 },
    target: { selector: '#save', snippet: 'Save', box: { x: 1, y: 2, w: 3, h: 4 } },
    text: 'Button is misaligned',
  });

  assert.equal(payload.url, '/settings/profile?tab=1#top');
  const parsed = AnnotationInput.parse(payload);
  assert.equal(parsed.client_id, 'c1');
});

test('liveOverlayScript parses as a script and contains no import/export', () => {
  const script = liveOverlayScript();
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotMatch(script, /\bimport\b/);
  assert.doesNotMatch(script, /\bexport\b/);
});

test('liveOverlayScript references annotation routes and reads the slug from the script tag', () => {
  const script = liveOverlayScript();
  assert.match(script, /\/__maestro\/annotations/);
  assert.match(script, /\/__maestro\/events/);
  assert.match(script, /document\.currentScript/);
  assert.match(script, /maestroSlug/);
  assert.match(script, /maestro-annotate/);
});

test('live overlay navigates only after same-origin validation and a keepalive ack', () => {
  const script = liveOverlayScript();
  const listener = script.indexOf("addEventListener('navigate'");
  const origin = script.indexOf('location.origin', listener);
  const ack = script.indexOf('/__maestro/navigated', listener);
  const move = script.indexOf('location.href =', listener);
  assert.ok(listener >= 0 && origin > listener && ack > origin && move > ack);
  assert.match(script.slice(listener, move), /new URL\(/);
  assert.match(script.slice(ack, move), /keepalive:\s*true/);
  assert.match(script, /\.onmessage\s*=/);
});

test('nextRetryDelay doubles and caps at 30s', () => {
  assert.equal(nextRetryDelay(1000), 2000);
  assert.equal(nextRetryDelay(2000), 4000);
  assert.equal(nextRetryDelay(16000), 30000);
  assert.equal(nextRetryDelay(30000), 30000);
});

test('liveOverlayScript emits valid JS and swallows pick/region input on window ahead of the app', () => {
  const script = liveOverlayScript();
  assert.doesNotThrow(() => new Function(script));

  assert.match(script, /window\.addEventListener\('click'/);
  assert.match(script, /window\.addEventListener\('mousedown'/);
  assert.match(script, /window\.addEventListener\('mousemove'/);
  assert.match(script, /window\.addEventListener\('mouseup'/);
  assert.doesNotMatch(script, /document\.addEventListener\('click'/);
  assert.doesNotMatch(script, /document\.addEventListener\('mousedown'/);
  assert.doesNotMatch(script, /document\.addEventListener\('mouseup'/);

  const pickClick = script.slice(script.indexOf("window.addEventListener('click'"), script.indexOf("window.addEventListener('mousedown'"));
  assert.match(pickClick, /stopImmediatePropagation/);
  assert.doesNotMatch(pickClick, /\.stopPropagation\(\)/);
});

test('liveOverlayScript resolves the slug with fallbacks and waits for it before posting an annotation', () => {
  const script = liveOverlayScript();
  assert.match(script, /document\.currentScript/);
  assert.match(script, /querySelector\('script\[src\^="\/__maestro\/overlay\.js"\]\[data-maestro-slug\]'\)/);
  assert.match(script, /fetch\('\/__maestro\/health'\)/);
  assert.match(script, /slugReady\.then/);
});

test('liveOverlayScript styles the shadow root with a constructable stylesheet, never inline styles that CSP blocks', () => {
  const script = liveOverlayScript();
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /new CSSStyleSheet\(\)/);
  assert.match(script, /\.replaceSync\(/);
  assert.match(script, /adoptedStyleSheets/);
  assert.doesNotMatch(script, /createElement\('style'\)/);
  assert.doesNotMatch(script, /setAttribute\('style'/);
  assert.doesNotMatch(script, /\.cssText/);
});

test('liveOverlayScript highlights light-DOM elements with style properties, not a shadow-scoped class', () => {
  const script = liveOverlayScript();
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotMatch(script, /maestro-hover-outline/);
  assert.match(script, /\.style\.outline\s*=/);
  assert.match(script, /\.style\.outlineOffset\s*=/);
});
