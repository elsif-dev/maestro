import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeElement, elementsInRegion, annotationPayload, liveOverlayScript, nextRetryDelay,
  groupByUrl, visibleRows, pinsForCurrentPage, resolveAnchor, pinLabel, doneBadgeLabel,
  rowDescriptor, pinDescriptor, applyEvent, focusTargets, pageBoxToViewport,
} from '../../src/serve/live-overlay.ts';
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

// --- S1-S10: session list, grouping/sorting, done/manual-completion, pins and focus wiring ---

type Row = {
  id: string; seq: number; state: 'queued' | 'delivered' | 'addressed'; done: boolean; done_by: 'agent' | 'user' | null;
  reply: string | null; text: string; url: string; kind: 'element' | 'region'; target: Record<string, unknown>;
};

function row(over: Partial<Row> = {}): Row {
  return {
    id: 'a_1', seq: 1, state: 'delivered', done: false, done_by: null,
    reply: null, text: 'Fix this', url: '/page',
    kind: 'element', target: { selector: '#thing', snippet: 'Thing', box: { x: 10, y: 20, w: 30, h: 40 } },
    ...over,
  };
}

test('groupByUrl groups rows by URL, current page first with open before done, other groups in first-seen order', () => {
  const current1 = row({ id: 'a_1', seq: 1, url: '/page', done: false });
  const current2 = row({ id: 'a_2', seq: 2, url: '/page', done: true });
  const current3 = row({ id: 'a_3', seq: 3, url: '/page', done: false });
  const other1 = row({ id: 'a_4', seq: 4, url: '/other-a', done: false });
  const other2 = row({ id: 'a_5', seq: 5, url: '/other-b', done: false });
  const other3 = row({ id: 'a_6', seq: 6, url: '/other-a', done: true });

  const grouped = groupByUrl([current2, other1, current1, other2, current3, other3], '/page');

  assert.deepEqual(grouped.current.map((r: Row) => r.seq), [1, 3, 2]);
  assert.deepEqual(grouped.otherGroups.map((g: { url: string }) => g.url), ['/other-a', '/other-b']);
  assert.deepEqual(grouped.otherGroups[0].items.map((r: Row) => r.seq), [4, 6]);
  assert.deepEqual(grouped.otherGroups[1].items.map((r: Row) => r.seq), [5]);
});

test('visibleRows filters out done rows when hideDone is true, without mutating input', () => {
  const open = row({ id: 'a_1', seq: 1, done: false });
  const done = row({ id: 'a_2', seq: 2, done: true });
  const rows = [open, done];

  const filtered = visibleRows(rows, { hideDone: true });
  assert.deepEqual(filtered.map((r: Row) => r.id), ['a_1']);
  assert.equal(rows.length, 2);
  assert.equal(done.done, true);

  const unfiltered = visibleRows(rows, { hideDone: false });
  assert.deepEqual(unfiltered.map((r: Row) => r.id), ['a_1', 'a_2']);
  assert.notEqual(unfiltered, rows);
});

test('pinsForCurrentPage numbers each pin by its row seq, omits other-page rows (S6), and stays stable across input order or a done toggle', () => {
  const resolve = () => true;
  const a = row({ id: 'a_1', seq: 5, url: '/page', done: false });
  const b = row({ id: 'a_2', seq: 2, url: '/page', done: false });
  const c = row({ id: 'a_3', seq: 9, url: '/page', done: false });
  const other = row({ id: 'a_4', seq: 1, url: '/other-page', done: false });

  const currentGroup = groupByUrl([c, a, other, b], '/page').current;
  const pins = pinsForCurrentPage(currentGroup, resolve);
  assert.ok(!pins.some((p: { id: string }) => p.id === 'a_4'), 'pins are omitted for other-page annotations');
  assert.equal(pins.length, 3);
  const seqById = new Map(pins.map((p: { id: string; seq: number }) => [p.id, p.seq]));
  assert.equal(seqById.get('a_1'), 5);
  assert.equal(seqById.get('a_2'), 2);
  assert.equal(seqById.get('a_3'), 9);

  const toggled = { ...a, done: true };
  const resorted = groupByUrl([toggled, b, c, other], toggled.url).current;
  const pinsAfter = pinsForCurrentPage(resorted, resolve);
  assert.ok(!pinsAfter.some((p: { id: string }) => p.id === 'a_4'));
  const seqAfterById = new Map(pinsAfter.map((p: { id: string; seq: number }) => [p.id, p.seq]));
  assert.equal(seqAfterById.get('a_1'), 5);
  assert.equal(seqAfterById.get('a_2'), 2);
  assert.equal(seqAfterById.get('a_3'), 9);
});

test('resolveAnchor marks an element target lost when its selector fails to resolve, found otherwise', () => {
  const target = { selector: '#thing', snippet: 'Thing', box: { x: 10, y: 20, w: 30, h: 40 } };
  const lost = resolveAnchor(target, () => false);
  assert.equal(lost.lost, true);
  assert.deepEqual(lost.box, target.box);

  const found = resolveAnchor(target, () => true);
  assert.equal(found.lost, false);
  assert.deepEqual(found.box, target.box);
});

test('resolveAnchor calls resolve with the element target selector', () => {
  const target = { selector: '#thing', snippet: 'Thing', box: { x: 1, y: 2, w: 3, h: 4 } };
  let seen: string | undefined;
  resolveAnchor(target, (selector: string) => { seen = selector; return true; });
  assert.equal(seen, '#thing');
});

test('resolveAnchor never marks a region target lost and always uses its stored box, regardless of resolve', () => {
  const target = { box: { x: 5, y: 6, w: 7, h: 8 }, elements: [{ selector: '#a', snippet: 'A' }] };
  const neverResolves = resolveAnchor(target, () => false);
  assert.equal(neverResolves.lost, false);
  assert.deepEqual(neverResolves.box, target.box);

  const alwaysResolves = resolveAnchor(target, () => true);
  assert.equal(alwaysResolves.lost, false);
  assert.deepEqual(alwaysResolves.box, target.box);
});

test("doneBadgeLabel reports the done source, or null when not done", () => {
  assert.equal(doneBadgeLabel(row({ done: true, done_by: 'agent' })), 'Addressed by agent');
  assert.equal(doneBadgeLabel(row({ done: true, done_by: 'user' })), 'Done by you');
  assert.equal(doneBadgeLabel(row({ done: false, done_by: null })), null);
});

test('pinLabel includes the pin number and a lost/done indication where applicable', () => {
  const open = { id: 'a_1', seq: 3, done: false, lost: false };
  assert.match(pinLabel(open), /\b3\b/);

  const done = { id: 'a_2', seq: 4, done: true, lost: false };
  assert.match(pinLabel(done), /\b4\b/);
  assert.match(pinLabel(done), /done/i);

  const lost = { id: 'a_3', seq: 5, done: false, lost: true };
  assert.match(pinLabel(lost), /\b5\b/);
  assert.match(pinLabel(lost), /moved|lost/i);
});

test('rowDescriptor surfaces text/location/state/doneLabel straight from the row for an element target', () => {
  const r = row({ seq: 7, text: 'Align this', state: 'delivered', done: false, done_by: null });
  const d = rowDescriptor(r, () => true);
  assert.equal(d.seq, 7);
  assert.equal(d.text, 'Align this');
  assert.equal(d.state, 'delivered');
  assert.equal(d.location, '#thing');
  assert.equal(d.doneLabel, doneBadgeLabel(r));
  assert.equal(d.notFound, false);
  assert.equal(d.savedLocation, null);
});

test('rowDescriptor surfaces a region summary as location and "Addressed by agent" as doneLabel', () => {
  const r = row({
    seq: 8, state: 'addressed', done: true, done_by: 'agent',
    kind: 'region', target: { box: { x: 1, y: 2, w: 3, h: 4 }, elements: [{ selector: '#a', snippet: 'A' }] },
  });
  const d = rowDescriptor(r, () => true);
  assert.equal(d.doneLabel, 'Addressed by agent');
  assert.ok(d.location.length > 0);
});

test('rowDescriptor surfaces the queued state badge for a queued row with no done label', () => {
  const r = row({ seq: 11, state: 'queued', done: false, done_by: null, reply: null });
  const d = rowDescriptor(r, () => true);
  assert.equal(d.state, 'queued');
  assert.equal(d.doneLabel, null);
});

test('rowDescriptor labels a manually-done row "Done by you" and never fabricates a reply', () => {
  const r = row({ seq: 12, state: 'delivered', done: true, done_by: 'user', reply: null });
  const d = rowDescriptor(r, () => true);
  assert.equal(d.doneLabel, 'Done by you');
  assert.equal(r.reply, null);
  assert.equal((d as unknown as { reply?: unknown }).reply, undefined);
});

test('rowDescriptor marks a lost anchor as not found with its saved location as text', () => {
  const lostRow = row({ seq: 9, target: { selector: '#gone', snippet: 'Gone', box: { x: 15, y: 25, w: 1, h: 1 } } });
  const lost = rowDescriptor(lostRow, () => false);
  assert.equal(lost.notFound, true);
  assert.match(lost.savedLocation, /15/);
  assert.match(lost.savedLocation, /25/);

  const foundRow = row({ seq: 10 });
  const found = rowDescriptor(foundRow, () => true);
  assert.equal(found.notFound, false);
  assert.equal(found.savedLocation, null);
});

test('rowDescriptor never labels an other-page row as not found, even when its selector fails to resolve', () => {
  const otherPageRow = row({ seq: 13, target: { selector: '#gone', snippet: 'Gone', box: { x: 15, y: 25, w: 1, h: 1 } } });
  const d = rowDescriptor(otherPageRow, () => false, false);
  assert.equal(d.notFound, false);
  assert.equal(d.savedLocation, null);
});

test('pinDescriptor reflects done/lost state in its classes and positions by the pin box top-left', () => {
  const openPin = { id: 'a_1', seq: 1, done: false, lost: false, box: { x: 10, y: 20, w: 5, h: 5 } };
  const openDescriptor = pinDescriptor(openPin);
  assert.ok(!openDescriptor.classes.includes('done'));
  assert.ok(!openDescriptor.classes.includes('lost'));
  assert.equal(openDescriptor.style.left, '10px');
  assert.equal(openDescriptor.style.top, '20px');

  const donePin = { ...openPin, done: true };
  assert.ok(pinDescriptor(donePin).classes.includes('done'));

  const lostPin = { ...openPin, done: true, lost: true };
  const lostDescriptor = pinDescriptor(lostPin);
  assert.ok(lostDescriptor.classes.includes('lost'));
  assert.ok(!lostDescriptor.classes.includes('done'));
});

test('pinDescriptor positions a region pin at its box top-left too', () => {
  const regionPin = { id: 'a_2', seq: 2, done: false, lost: false, box: { x: 30, y: 40, w: 50, h: 60 } };
  const descriptor = pinDescriptor(regionPin);
  assert.equal(descriptor.style.left, '30px');
  assert.equal(descriptor.style.top, '40px');
});

test('applyEvent returns a new array updating only the matching row, leaving others and the input untouched', () => {
  const a = row({ id: 'a_1', seq: 1, state: 'queued', done: false, done_by: null, reply: null });
  const b = row({ id: 'a_2', seq: 2, state: 'queued', done: false, done_by: null, reply: null });
  const rows = [a, b];

  const next = applyEvent(rows, { id: 'a_1', state: 'addressed', reply: 'Done', done: true, done_by: 'agent' });
  assert.notEqual(next, rows);
  assert.equal(rows.length, 2);
  assert.equal(a.state, 'queued');
  assert.equal(a.done, false);
  assert.deepEqual(next[1], b);
  assert.equal(next[0].state, 'addressed');
  assert.equal(next[0].reply, 'Done');
  assert.equal(next[0].done, true);
  assert.equal(next[0].done_by, 'agent');
});

test('applyEvent for an unknown id returns a new array reference that is deepEqual to the input', () => {
  const rows = [row({ id: 'a_1' }), row({ id: 'a_2' })];
  const next = applyEvent(rows, { id: 'unknown', state: 'addressed', reply: 'x', done: true, done_by: 'agent' });
  assert.notEqual(next, rows);
  assert.deepEqual(next, rows);
});

test('focusTargets derives agreeing pin/row selectors sharing the seq, disjoint across different seqs', () => {
  const t3 = focusTargets(3);
  const t4 = focusTargets(4);
  assert.match(t3.pinSelector, /\[data-maestro-seq="3"\]/);
  assert.match(t3.rowSelector, /\[data-maestro-seq="3"\]/);
  assert.match(t4.pinSelector, /\[data-maestro-seq="4"\]/);
  assert.match(t4.rowSelector, /\[data-maestro-seq="4"\]/);
  assert.notEqual(t3.pinSelector, t4.pinSelector);
  assert.notEqual(t3.rowSelector, t4.rowSelector);
});

test('a done toggle via applyEvent does not change pin/row seq after regrouping and recomputing pins', () => {
  const resolve = () => true;
  const a = row({ id: 'a_1', seq: 1, url: '/page', done: false });
  const b = row({ id: 'a_2', seq: 2, url: '/page', done: false });
  const c = row({ id: 'a_3', seq: 3, url: '/page', done: false });

  const initialGroup = groupByUrl([a, b, c], '/page').current;
  const initialPins = pinsForCurrentPage(initialGroup, resolve);
  const seqById = new Map(initialPins.map((p: { id: string; seq: number }) => [p.id, p.seq]));

  const afterToggle = applyEvent([a, b, c], { id: 'a_2', state: 'delivered', reply: null, done: true, done_by: 'user' });
  const regrouped = groupByUrl(afterToggle, '/page').current;
  const pinsAfter = pinsForCurrentPage(regrouped, resolve);

  for (const pin of pinsAfter) assert.equal(pin.seq, seqById.get(pin.id));
  assert.deepEqual(regrouped.map((r: Row) => r.id), ['a_1', 'a_3', 'a_2']);
});

test('liveOverlayScript posts the done route and fetches the panel session-wide, not with a url= query', () => {
  const script = liveOverlayScript();
  assert.match(script, /\/__maestro\/annotations\/.*\/done/);
  assert.doesNotMatch(script, /annotations\?url=/);
});

// --- Fix round: pin drift, visible seq, keyboard focus, aria-label/glyph, done-route errors, loading errors ---

test('pageBoxToViewport subtracts the scroll offset from a stored page box', () => {
  assert.deepEqual(pageBoxToViewport({ x: 100, y: 200, w: 10, h: 20 }, { x: 10, y: 30 }), { x: 90, y: 170 });
  assert.deepEqual(pageBoxToViewport({ x: 5, y: 5, w: 1, h: 1 }, { x: 0, y: 0 }), { x: 5, y: 5 });
});

test('pinLabel includes a short text summary when given one, alongside number and lost/done', () => {
  const open = { id: 'a_1', seq: 3, done: false, lost: false };
  assert.match(pinLabel(open, 'Fix this button'), /\b3\b/);
  assert.match(pinLabel(open, 'Fix this button'), /Fix this button/);

  const lost = { id: 'a_2', seq: 5, done: false, lost: true };
  assert.match(pinLabel(lost, 'Gone now'), /Gone now/);
  assert.match(pinLabel(lost, 'Gone now'), /moved|lost/i);
});

test('pinDescriptor glyph shows the number plus a visible check for done and a hint for lost', () => {
  const openPin = { id: 'a_1', seq: 7, done: false, lost: false, box: { x: 1, y: 2, w: 3, h: 4 } };
  assert.equal(pinDescriptor(openPin).glyph, '7');

  const donePin = { ...openPin, done: true };
  assert.match(pinDescriptor(donePin).glyph, /7/);
  assert.notEqual(pinDescriptor(donePin).glyph, '7');

  const lostPin = { ...openPin, lost: true };
  assert.match(pinDescriptor(lostPin).glyph, /7/);
  assert.match(pinDescriptor(lostPin).glyph, /\?/);
});

test('pinDescriptor forwards an optional text summary into its ariaLabel', () => {
  const pin = { id: 'a_1', seq: 2, done: false, lost: false, box: { x: 0, y: 0, w: 1, h: 1 } };
  assert.match(pinDescriptor(pin, 'Align the header').ariaLabel, /Align the header/);
});

test('liveOverlayScript repositions pins on scroll/resize with passive, rAF-throttled listeners', () => {
  const script = liveOverlayScript();
  assert.match(script, /addEventListener\('scroll',\s*\w+,\s*\{\s*passive:\s*true\s*\}\)/);
  assert.match(script, /addEventListener\('resize',\s*\w+,\s*\{\s*passive:\s*true\s*\}\)/);
  assert.match(script, /requestAnimationFrame/);
});

test('liveOverlayScript positions pins from a live getBoundingClientRect when the selector resolves', () => {
  const script = liveOverlayScript();
  assert.match(script, /getBoundingClientRect/);
  assert.match(script, /pageBoxToViewport/);
});

test('scroll/resize reposition cached pins in place instead of rebuilding the pin buttons', () => {
  const script = liveOverlayScript();
  assert.match(script, /addEventListener\('scroll',\s*repositionPins,\s*\{\s*passive:\s*true\s*\}\)/);
  assert.match(script, /addEventListener\('resize',\s*repositionPins,\s*\{\s*passive:\s*true\s*\}\)/);
  assert.match(script, /pinCache/);

  const start = script.indexOf('function updatePinPositions');
  assert.ok(start >= 0, 'updatePinPositions must exist');
  const nextFn = script.indexOf('function ', start + 'function updatePinPositions'.length);
  const body = script.slice(start, nextFn);
  assert.doesNotMatch(body, /pinsForCurrentPage/, 'reposition must not recompute the pin set every frame');
  assert.doesNotMatch(body, /pinsLayer\.innerHTML/, 'reposition must not recreate pin buttons');
  assert.match(body, /pinCache/);
  assert.match(body, /isConnected/, 're-resolves a selector only once its cached element is disconnected');
});

test('renderPins rebuilds buttons and caches each pin\'s resolved element for cheap repositioning', () => {
  const script = liveOverlayScript();
  const start = script.indexOf('function renderPins');
  assert.ok(start >= 0, 'renderPins must exist');
  const nextFn = script.indexOf('function ', start + 'function renderPins'.length);
  const body = script.slice(start, nextFn);
  assert.match(body, /pinsForCurrentPage/);
  assert.match(body, /pinsLayer\.innerHTML/);
  assert.match(body, /pinCache\.set/);
});

test('liveOverlayScript renders the row seq number in each list row', () => {
  const script = liveOverlayScript();
  assert.match(script, /row-number/);
});

test('liveOverlayScript moves focus to the row when its pin is activated', () => {
  const script = liveOverlayScript();
  const pinClick = script.slice(script.indexOf("pinBtn.addEventListener('click'"));
  assert.match(pinClick.slice(0, pinClick.indexOf(';') + 200), /focusRowBySeq/);
  assert.match(script, /rowEl\.focus\(\)/);
});

test('liveOverlayScript disables the done checkbox while in flight and restores it with an error on failure', () => {
  const script = liveOverlayScript();
  assert.match(script, /checkbox\.disabled = true/);
  assert.match(script, /checkbox\.disabled = false/);
  assert.match(script, /response\.ok/);
});

test('liveOverlayScript announces loading/refresh/error state through a polite live region', () => {
  const script = liveOverlayScript();
  assert.match(script, /aria-live/);
  assert.match(script, /'polite'/);
});
