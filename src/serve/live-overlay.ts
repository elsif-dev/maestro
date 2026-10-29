import type { AnnotationInput } from '../ux/annotations.ts';
import { buildSelector, escapeCssIdent, type SelectorElement } from './overlay.ts';

export type Box = { x: number; y: number; w: number; h: number };

type DescribableElement = SelectorElement & {
  textContent: string | null;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
};

/**
 * Builds the pick-mode description of `el`: its `buildSelector` path, a
 * trimmed text snippet and its bounding box translated into page
 * coordinates with the current scroll offset.
 */
export function describeElement(
  el: DescribableElement,
  scroll: { x: number; y: number },
  isUniqueId: (id: string) => boolean,
): { selector: string; snippet: string; box: Box } {
  const rect = el.getBoundingClientRect();
  return {
    selector: buildSelector(el, isUniqueId),
    snippet: (el.textContent ?? '').trim().slice(0, 200),
    box: { x: rect.left + scroll.x, y: rect.top + scroll.y, w: rect.width, h: rect.height },
  };
}

type RegionCandidate = { el: unknown; box: Box; depth: number };

function intersects(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function boxContains(outer: Box, inner: Box): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

/**
 * Picks the top-level elements intersecting `rect`: shallowest first, then
 * dropping any candidate already covered by a chosen ancestor's box, capped
 * at 10.
 */
export function elementsInRegion(rect: Box, candidates: RegionCandidate[]): unknown[] {
  const hits = candidates.filter((c) => intersects(rect, c.box)).sort((a, b) => a.depth - b.depth);
  const chosen: RegionCandidate[] = [];
  for (const candidate of hits) {
    if (chosen.length >= 10) break;
    if (chosen.some((kept) => boxContains(kept.box, candidate.box))) continue;
    chosen.push(candidate);
  }
  return chosen.map((c) => c.el);
}

/** Builds the POST body for `/__maestro/annotations` from pick/region state. */
export function annotationPayload(o: {
  clientId: string;
  slug: string;
  kind: 'element' | 'region';
  location: { pathname: string; search: string; hash: string };
  title: string;
  viewport: AnnotationInput['viewport'];
  target: AnnotationInput['target'];
  text: string;
}): AnnotationInput {
  return {
    client_id: o.clientId,
    slug: o.slug,
    kind: o.kind,
    url: `${o.location.pathname}${o.location.search}${o.location.hash}`,
    title: o.title,
    viewport: o.viewport,
    target: o.target,
    text: o.text,
  };
}

const INITIAL_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30000;

/** Exponential backoff for the annotation retry queue: doubles, capped at 30s. */
export function nextRetryDelay(current: number): number {
  return Math.min(current * 2, MAX_RETRY_DELAY_MS);
}

export type AnchorTarget = {
  selector?: string;
  snippet?: string;
  box: Box;
  elements?: { selector: string; snippet?: string }[];
};

export type OverlayRow = {
  id: string;
  seq: number;
  state: 'queued' | 'delivered' | 'addressed';
  done: boolean;
  done_by: 'agent' | 'user' | null;
  reply: string | null;
  text: string;
  url: string;
  kind: 'element' | 'region';
  target: AnchorTarget;
};

export type Pin = { id: string; seq: number; done: boolean; lost: boolean; box: Box };

function sortOpenBeforeDone(rows: OverlayRow[]): OverlayRow[] {
  return rows.slice().sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    return a.seq - b.seq;
  });
}

/**
 * Splits `items` into the current-page group (open rows before done, by
 * `seq`) and other-URL groups in first-seen order, each sorted the same way.
 */
export function groupByUrl(
  items: OverlayRow[],
  currentUrl: string,
): { current: OverlayRow[]; otherGroups: { url: string; items: OverlayRow[] }[] } {
  const current = sortOpenBeforeDone(items.filter((r) => r.url === currentUrl));
  const otherUrls: string[] = [];
  const byUrl = new Map<string, OverlayRow[]>();
  for (const r of items) {
    if (r.url === currentUrl) continue;
    if (!byUrl.has(r.url)) {
      byUrl.set(r.url, []);
      otherUrls.push(r.url);
    }
    byUrl.get(r.url)!.push(r);
  }
  const otherGroups = otherUrls.map((url) => ({ url, items: sortOpenBeforeDone(byUrl.get(url)!) }));
  return { current, otherGroups };
}

/** Pure display filter: drops done rows when `hideDone`, never mutates. */
export function visibleRows(rows: OverlayRow[], o: { hideDone: boolean }): OverlayRow[] {
  return o.hideDone ? rows.filter((r) => !r.done) : rows.slice();
}

/**
 * Resolves an anchor target's lost/box state. Element targets are lost when
 * `resolve(selector)` is falsy; region targets are never lost and always use
 * their stored box, since the region was computed at creation time.
 */
export function resolveAnchor(target: AnchorTarget, resolve: (selector: string) => boolean): { lost: boolean; box: Box } {
  if (typeof target.selector === 'string') {
    return { lost: !resolve(target.selector), box: target.box };
  }
  return { lost: false, box: target.box };
}

/** One pin per row, numbered by the row's stable `seq`, never array position. */
export function pinsForCurrentPage(currentGroupRows: OverlayRow[], resolve: (selector: string) => boolean): Pin[] {
  return currentGroupRows.map((r) => {
    const anchor = resolveAnchor(r.target, resolve);
    return { id: r.id, seq: r.seq, done: r.done, lost: anchor.lost, box: anchor.box };
  });
}

/** "Addressed by agent" / "Done by you" / `null` when the row is open. */
export function doneBadgeLabel(row: { done_by: 'agent' | 'user' | null }): string | null {
  if (row.done_by === 'agent') return 'Addressed by agent';
  if (row.done_by === 'user') return 'Done by you';
  return null;
}

/** Accessible label for a pin button: its number, an optional text summary, and a lost/done indication. */
export function pinLabel(pin: { seq: number; done: boolean; lost: boolean }, text?: string): string {
  const parts = [`Annotation ${pin.seq}`];
  if (text) parts.push(text);
  if (pin.lost) parts.push('moved?');
  else if (pin.done) parts.push('done');
  return parts.join(', ');
}

/** Converts a stored page-coordinate box to viewport coordinates for a `position: fixed` pin. */
export function pageBoxToViewport(box: Box, scroll: { x: number; y: number }): { x: number; y: number } {
  return { x: box.x - scroll.x, y: box.y - scroll.y };
}

/**
 * The plain data a list row renders, derived straight from `row`. Lost-anchor
 * detection only applies to rows on the current page: `resolve` queries the
 * live document, which has no bearing on a row saved against another URL, so
 * `onCurrentPage: false` always reports its saved location with no
 * found/lost judgement.
 */
export function rowDescriptor(
  row: OverlayRow,
  resolve: (selector: string) => boolean,
  onCurrentPage = true,
): { seq: number; text: string; location: string; state: OverlayRow['state']; doneLabel: string | null; notFound: boolean; savedLocation: string | null } {
  const anchor = onCurrentPage ? resolveAnchor(row.target, resolve) : { lost: false, box: row.target.box };
  const location =
    row.kind === 'element'
      ? (row.target.selector ?? '')
      : (row.target.elements ?? []).map((e) => e.selector).join(', ') || 'Region';
  return {
    seq: row.seq,
    text: row.text,
    location,
    state: row.state,
    doneLabel: doneBadgeLabel(row),
    notFound: anchor.lost,
    savedLocation: anchor.lost ? `(${anchor.box.x}, ${anchor.box.y})` : null,
  };
}

/**
 * The plain data a pin button renders: its classes, inline position
 * (`pin.box` is expected to already be in the coordinate space the caller
 * positions pins in, e.g. viewport coordinates for a `position: fixed` pin),
 * a visible glyph (number plus a check/moved-hint) and an accessible label.
 */
export function pinDescriptor(
  pin: Pin,
  text?: string,
): { classes: string[]; style: { left: string; top: string }; ariaLabel: string; glyph: string } {
  const classes: string[] = [];
  if (pin.lost) classes.push('lost');
  else if (pin.done) classes.push('done');
  const glyph = pin.lost ? `${pin.seq}?` : pin.done ? `${pin.seq}✓` : `${pin.seq}`;
  return {
    classes,
    style: { left: `${pin.box.x}px`, top: `${pin.box.y}px` },
    ariaLabel: pinLabel(pin, text),
    glyph,
  };
}

/**
 * Pure reducer applying an incoming SSE/poll event to `rows`: returns a new
 * array with the matching row's `state`/`reply`/`done`/`done_by` replaced.
 * Rows and the input array are never mutated; an unknown `id` still returns
 * a new (but `deepEqual`) array so callers can always re-render from the result.
 */
export function applyEvent(
  rows: OverlayRow[],
  event: { id: string; state: OverlayRow['state']; reply: string | null; done: boolean; done_by: 'agent' | 'user' | null },
): OverlayRow[] {
  return rows.map((r) =>
    r.id === event.id ? { ...r, state: event.state, reply: event.reply, done: event.done, done_by: event.done_by } : r,
  );
}

/** The matching pin/row selector pair for `seq`, used for bidirectional focus wiring. */
export function focusTargets(seq: number): { pinSelector: string; rowSelector: string } {
  return { pinSelector: `.pin[data-maestro-seq="${seq}"]`, rowSelector: `.item[data-maestro-seq="${seq}"]` };
}

/**
 * The self-contained overlay bundle served from `/__maestro/overlay.js`. It
 * inlines the helpers above plus `buildSelector`/`escapeCssIdent` with
 * `fn.toString()`, the same pattern `overlay.ts` uses for the static-mockup
 * controls, so the browser never needs a module loader.
 */
export function liveOverlayScript(): string {
  return `(function () {
  const buildSelector = ${buildSelector.toString()}
  const escapeCssIdent = ${escapeCssIdent.toString()}
  const describeElement = ${describeElement.toString()}
  const elementsInRegion = ${elementsInRegion.toString()}
  const nextRetryDelay = ${nextRetryDelay.toString()}
  const annotationPayload = ${annotationPayload.toString()}
  const sortOpenBeforeDone = ${sortOpenBeforeDone.toString()}
  const groupByUrl = ${groupByUrl.toString()}
  const visibleRows = ${visibleRows.toString()}
  const resolveAnchor = ${resolveAnchor.toString()}
  const pinsForCurrentPage = ${pinsForCurrentPage.toString()}
  const doneBadgeLabel = ${doneBadgeLabel.toString()}
  const pinLabel = ${pinLabel.toString()}
  const pageBoxToViewport = ${pageBoxToViewport.toString()}
  const rowDescriptor = ${rowDescriptor.toString()}
  const pinDescriptor = ${pinDescriptor.toString()}
  const applyEvent = ${applyEvent.toString()}
  const focusTargets = ${focusTargets.toString()}

  const scriptEl = document.currentScript;
  let slug = scriptEl && scriptEl.dataset ? scriptEl.dataset.maestroSlug : '';
  function resolveSlug() {
    if (slug) return Promise.resolve(slug);
    const fallbackEl = document.querySelector('script[src^="/__maestro/overlay.js"][data-maestro-slug]');
    if (fallbackEl && fallbackEl.dataset && fallbackEl.dataset.maestroSlug) {
      slug = fallbackEl.dataset.maestroSlug;
      return Promise.resolve(slug);
    }
    return fetch('/__maestro/health').then((response) => response.json()).then((health) => {
      slug = health.slug;
      return slug;
    });
  }
  const slugReady = resolveSlug();
  const isUniqueId = (id) => document.querySelectorAll('#' + escapeCssIdent(id)).length === 1;

  const host = document.createElement('maestro-annotate');
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'closed' });

  const sheet = new CSSStyleSheet();
  sheet.replaceSync([
    ':host { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font: 14px system-ui, sans-serif; }',
    '.toolbar, .notebox, .panel, .pin { pointer-events: auto; }',
    '.toolbar { position: fixed; right: 1rem; bottom: 1rem; display: flex; gap: .4rem; background: #222; padding: .4rem; border-radius: .4rem; }',
    '.toolbar button { cursor: pointer; color: #eee; background: #333; border: 1px solid #555; border-radius: .3rem; }',
    '.toolbar button[aria-pressed="true"] { outline: 2px solid #e4572e; }',
    '.notebox { position: fixed; right: 1rem; bottom: 4rem; width: 20rem; background: white; border: 1px solid #888; padding: .6rem; box-shadow: 0 2px 12px #0004; }',
    '.notebox textarea { display: block; width: 100%; height: 5rem; margin-bottom: .4rem; }',
    '.panel { position: fixed; right: 1rem; top: 1rem; width: 22rem; max-height: 70vh; overflow: auto; background: white; border: 1px solid #888; padding: .4rem; }',
    '.panel .filters { display: flex; gap: .8rem; padding: .3rem 0; border-bottom: 1px solid #ddd; }',
    '.panel .loading { font-size: .85em; color: #666; padding: .2rem 0; }',
    '.panel .group-title { font-weight: 600; font-size: .85em; color: #555; margin-top: .4rem; }',
    '.panel .item { border-bottom: 1px solid #ddd; padding: .3rem 0; }',
    '.panel .item.focused { outline: 2px solid #e4572e; outline-offset: 2px; }',
    '.panel .done-label { font-size: .8em; color: #2e7d32; }',
    '.row-number { font-weight: 600; margin-right: .3rem; }',
    '.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }',
    '.badge { font-size: .8em; padding: .1rem .4rem; border-radius: .3rem; color: white; }',
    '.badge.queued { background: #999; }',
    '.badge.delivered { background: #3a7bd5; }',
    '.badge.addressed { background: #2e7d32; }',
    '.not-found { color: #b00020; font-size: .85em; }',
    '.pin { position: fixed; width: 1.4rem; height: 1.4rem; border-radius: 50%; background: #e4572e; color: white; border: 1px solid #a6391b; font-size: .75em; cursor: pointer; padding: 0; }',
    '.pin.done { background: #2e7d32; border-color: #1b5e20; opacity: .6; }',
    '.pin.lost { background: transparent; border: 2px dashed #888; color: #888; }',
    '.pin.focused { outline: 2px solid #222; outline-offset: 2px; }',
  ].join('\\n'));
  shadow.adoptedStyleSheets = [sheet];

  const toolbar = document.createElement('div');
  toolbar.className = 'toolbar';
  const pickBtn = document.createElement('button');
  pickBtn.type = 'button'; pickBtn.textContent = 'Pick'; pickBtn.setAttribute('aria-pressed', 'false');
  const regionBtn = document.createElement('button');
  regionBtn.type = 'button'; regionBtn.textContent = 'Region'; regionBtn.setAttribute('aria-pressed', 'false');
  const panelBtn = document.createElement('button');
  panelBtn.type = 'button'; panelBtn.textContent = 'Panel'; panelBtn.setAttribute('aria-pressed', 'false');
  toolbar.append(pickBtn, regionBtn, panelBtn);
  shadow.appendChild(toolbar);

  const notebox = document.createElement('div');
  notebox.className = 'notebox';
  notebox.hidden = true;
  const textarea = document.createElement('textarea');
  const sendBtn = document.createElement('button'); sendBtn.type = 'button'; sendBtn.textContent = 'Send';
  const cancelBtn = document.createElement('button'); cancelBtn.type = 'button'; cancelBtn.textContent = 'Cancel';
  notebox.append(textarea, sendBtn, cancelBtn);
  shadow.appendChild(notebox);

  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.hidden = true;
  shadow.appendChild(panel);

  const filters = document.createElement('div');
  filters.className = 'filters';
  const hideDoneLabel = document.createElement('label');
  const hideDoneCheckbox = document.createElement('input');
  hideDoneCheckbox.type = 'checkbox';
  hideDoneLabel.append(hideDoneCheckbox, ' Hide done');
  const otherPagesLabel = document.createElement('label');
  const otherPagesCheckbox = document.createElement('input');
  otherPagesCheckbox.type = 'checkbox';
  otherPagesCheckbox.checked = true;
  otherPagesLabel.append(otherPagesCheckbox, ' Other pages');
  filters.append(hideDoneLabel, otherPagesLabel);
  panel.appendChild(filters);

  const loadingEl = document.createElement('div');
  loadingEl.className = 'loading';
  loadingEl.hidden = true;
  loadingEl.textContent = 'Loading…';
  panel.appendChild(loadingEl);

  const statusEl = document.createElement('div');
  statusEl.className = 'sr-only';
  statusEl.setAttribute('aria-live', 'polite');
  panel.appendChild(statusEl);

  function announce(message) {
    statusEl.textContent = message;
  }

  const list = document.createElement('div');
  panel.appendChild(list);

  const pinsLayer = document.createElement('div');
  pinsLayer.className = 'pins';
  shadow.appendChild(pinsLayer);

  hideDoneCheckbox.addEventListener('change', () => { hideDone = hideDoneCheckbox.checked; renderPanel(); });
  otherPagesCheckbox.addEventListener('change', () => { showOtherPages = otherPagesCheckbox.checked; renderPanel(); });

  let picking = false;
  let regioning = false;
  let hovered = null;
  let hoveredOutline = null;
  let hoveredOutlineOffset = null;
  let pendingTarget = null;
  let regionStart = null;
  let panelItems = [];
  let hideDone = false;
  let showOtherPages = true;

  function setHover(el) {
    hovered = el;
    hoveredOutline = el.style.outline;
    hoveredOutlineOffset = el.style.outlineOffset;
    el.style.outline = '2px solid #e4572e';
    el.style.outlineOffset = '0px';
  }

  function clearHover() {
    if (!hovered) return;
    hovered.style.outline = hoveredOutline;
    hovered.style.outlineOffset = hoveredOutlineOffset;
    hovered = null;
    hoveredOutline = null;
    hoveredOutlineOffset = null;
  }

  function currentUrl() {
    return location.pathname + location.search + location.hash;
  }

  pickBtn.addEventListener('click', () => {
    picking = !picking;
    regioning = false;
    regionBtn.setAttribute('aria-pressed', 'false');
    pickBtn.setAttribute('aria-pressed', String(picking));
    clearHover();
  });

  regionBtn.addEventListener('click', () => {
    regioning = !regioning;
    picking = false;
    pickBtn.setAttribute('aria-pressed', 'false');
    regionBtn.setAttribute('aria-pressed', String(regioning));
    clearHover();
  });

  panelBtn.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    panelBtn.setAttribute('aria-pressed', String(!panel.hidden));
    if (!panel.hidden) loadPanel();
  });

  document.addEventListener('mouseover', (event) => {
    if (!picking || host.contains(event.target)) return;
    clearHover();
    setHover(event.target);
  }, true);

  window.addEventListener('click', (event) => {
    if (!picking || host.contains(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const el = event.target.nodeType === 1 ? event.target : event.target.parentElement;
    picking = false;
    pickBtn.setAttribute('aria-pressed', 'false');
    clearHover();
    if (!el) return;
    const described = describeElement(el, { x: window.scrollX, y: window.scrollY }, isUniqueId);
    pendingTarget = { kind: 'element', target: described };
    openNote();
  }, true);

  window.addEventListener('mousedown', (event) => {
    if (!regioning || host.contains(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    regionStart = { x: event.pageX, y: event.pageY };
  }, true);

  window.addEventListener('mousemove', (event) => {
    if (!regioning || !regionStart) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  window.addEventListener('mouseup', (event) => {
    if (!regioning || !regionStart) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const rect = {
      x: Math.min(regionStart.x, event.pageX),
      y: Math.min(regionStart.y, event.pageY),
      w: Math.abs(event.pageX - regionStart.x),
      h: Math.abs(event.pageY - regionStart.y),
    };
    regionStart = null;
    regioning = false;
    regionBtn.setAttribute('aria-pressed', 'false');
    const candidates = Array.prototype.slice.call(document.querySelectorAll('body *')).map((candidateEl, depth) => {
      const box = candidateEl.getBoundingClientRect();
      return { el: candidateEl, depth: depth, box: { x: box.left + window.scrollX, y: box.top + window.scrollY, w: box.width, h: box.height } };
    });
    const picked = elementsInRegion(rect, candidates);
    const elements = picked.map((pickedEl) => {
      const described = describeElement(pickedEl, { x: window.scrollX, y: window.scrollY }, isUniqueId);
      return { selector: described.selector, snippet: described.snippet };
    });
    pendingTarget = { kind: 'region', target: { box: rect, elements: elements } };
    openNote();
  }, true);

  function openNote() {
    notebox.hidden = false;
    textarea.value = '';
    textarea.focus();
  }

  cancelBtn.addEventListener('click', () => {
    notebox.hidden = true;
    pendingTarget = null;
  });

  sendBtn.addEventListener('click', () => {
    const text = textarea.value.trim();
    if (!text || !pendingTarget) return;
    const kind = pendingTarget.kind;
    const target = pendingTarget.target;
    notebox.hidden = true;
    pendingTarget = null;
    slugReady.then((resolvedSlug) => {
      const payload = annotationPayload({
        clientId: crypto.randomUUID(),
        slug: resolvedSlug,
        kind: kind,
        location: { pathname: location.pathname, search: location.search, hash: location.hash },
        title: document.title,
        viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio, scrollX: window.scrollX, scrollY: window.scrollY },
        target: target,
        text: text,
      });
      submitAnnotation(payload);
    });
  });

  const retryQueue = new Map();
  const retryDelays = new Map();

  function submitAnnotation(payload) {
    retryQueue.set(payload.client_id, payload);
    retryDelays.set(payload.client_id, ${INITIAL_RETRY_DELAY_MS});
    attemptSend(payload);
  }

  function attemptSend(payload) {
    fetch('/__maestro/annotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((response) => {
      if (response.ok) {
        retryQueue.delete(payload.client_id);
        retryDelays.delete(payload.client_id);
        if (!panel.hidden) loadPanel();
      } else {
        scheduleRetry(payload);
      }
    }).catch(() => scheduleRetry(payload));
  }

  function scheduleRetry(payload) {
    if (!retryQueue.has(payload.client_id)) return;
    const delay = retryDelays.get(payload.client_id) || ${INITIAL_RETRY_DELAY_MS};
    setTimeout(() => {
      if (retryQueue.has(payload.client_id)) attemptSend(payload);
    }, delay);
    retryDelays.set(payload.client_id, nextRetryDelay(delay));
  }

  function resolveSelector(selector) {
    try { return !!document.querySelector(selector); } catch (error) { return false; }
  }

  let currentGroupRows = [];
  let pinsRafScheduled = false;

  function loadPanel() {
    loadingEl.hidden = false;
    loadingEl.textContent = 'Loading…';
    announce('Loading annotations…');
    fetch('/__maestro/annotations')
      .then((response) => {
        if (!response.ok) throw new Error('load failed');
        return response.json();
      })
      .then((items) => {
        panelItems = items;
        loadingEl.hidden = true;
        renderPanel();
        announce('Loaded ' + items.length + ' annotations.');
      })
      .catch(() => {
        loadingEl.hidden = false;
        loadingEl.textContent = 'Could not load annotations.';
        announce('Could not load annotations.');
      });
  }

  function highlightItem(item) {
    clearHover();
    const selector = item.target && item.target.selector;
    if (!selector) return;
    let el = null;
    try { el = document.querySelector(selector); } catch (error) { el = null; }
    if (!el) return;
    setHover(el);
  }

  function emphasizeSeq(seq) {
    const targets = focusTargets(seq);
    const previouslyFocusedRow = list.querySelector('.item.focused');
    if (previouslyFocusedRow) previouslyFocusedRow.classList.remove('focused');
    const previouslyFocusedPin = pinsLayer.querySelector('.pin.focused');
    if (previouslyFocusedPin) previouslyFocusedPin.classList.remove('focused');
    const rowEl = list.querySelector(targets.rowSelector);
    if (rowEl) { rowEl.classList.add('focused'); rowEl.scrollIntoView({ block: 'nearest' }); }
    const pinEl = pinsLayer.querySelector(targets.pinSelector);
    if (pinEl) pinEl.classList.add('focused');
  }

  function focusRowBySeq(seq) {
    const targets = focusTargets(seq);
    const rowEl = list.querySelector(targets.rowSelector);
    if (rowEl) rowEl.focus();
    else emphasizeSeq(seq);
  }

  function renderRowGroup(groupTitle, rows, onCurrentPage) {
    if (groupTitle) {
      const header = document.createElement('div');
      header.className = 'group-title';
      header.textContent = groupTitle;
      list.appendChild(header);
    }
    rows.forEach((item) => {
      const d = rowDescriptor(item, resolveSelector, onCurrentPage);
      const rowEl = document.createElement('div');
      rowEl.className = 'item';
      rowEl.tabIndex = 0;
      rowEl.setAttribute('data-maestro-seq', String(d.seq));
      const number = document.createElement('span');
      number.className = 'row-number';
      number.textContent = String(d.seq);
      const badge = document.createElement('span');
      badge.className = 'badge ' + d.state;
      badge.textContent = d.state;
      const text = document.createElement('div');
      text.textContent = d.text;
      const location = document.createElement('div');
      location.textContent = d.location;
      rowEl.append(number, badge, text, location);
      if (item.reply) {
        const reply = document.createElement('div');
        reply.textContent = 'Reply: ' + item.reply;
        rowEl.appendChild(reply);
      }
      if (d.doneLabel) {
        const doneLabel = document.createElement('span');
        doneLabel.className = 'done-label';
        doneLabel.textContent = d.doneLabel;
        rowEl.appendChild(doneLabel);
      }
      if (d.notFound) {
        const notFound = document.createElement('div');
        notFound.className = 'not-found';
        notFound.textContent = 'Anchor not found (' + d.savedLocation + ')';
        rowEl.appendChild(notFound);
      }
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = item.done;
      checkbox.setAttribute('aria-label', (item.done ? 'Reopen annotation ' : 'Mark annotation ') + d.seq + (item.done ? '' : ' done'));
      let doneErrorEl = null;
      checkbox.addEventListener('click', (event) => { event.stopPropagation(); });
      checkbox.addEventListener('change', () => {
        const done = checkbox.checked;
        checkbox.disabled = true;
        if (doneErrorEl) { doneErrorEl.remove(); doneErrorEl = null; }
        fetch('/__maestro/annotations/' + item.id + '/done', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ done }),
        }).then((response) => {
          if (!response.ok) throw new Error('done request failed');
          return response.json();
        }).then((updated) => {
          panelItems = applyEvent(panelItems, updated);
          renderPanel();
        }).catch(() => {
          checkbox.checked = !done;
          checkbox.disabled = false;
          doneErrorEl = document.createElement('div');
          doneErrorEl.className = 'not-found';
          doneErrorEl.textContent = 'Could not update — try again.';
          rowEl.appendChild(doneErrorEl);
        });
      });
      rowEl.appendChild(checkbox);
      rowEl.addEventListener('mouseenter', () => highlightItem(item));
      rowEl.addEventListener('mouseleave', () => clearHover());
      rowEl.addEventListener('focus', () => emphasizeSeq(d.seq));
      list.appendChild(rowEl);
    });
  }

  let pinCache = new Map();

  function tryQuerySelector(selector) {
    try { return document.querySelector(selector); } catch (error) { return null; }
  }

  function resolveLiveEl(row) {
    if (!row || row.kind !== 'element' || !row.target || typeof row.target.selector !== 'string') return null;
    return tryQuerySelector(row.target.selector);
  }

  function pinBoxFromLiveEl(liveEl, storedBox) {
    if (liveEl) {
      const rect = liveEl.getBoundingClientRect();
      return { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
    }
    const viewport = pageBoxToViewport(storedBox, { x: window.scrollX, y: window.scrollY });
    return { x: viewport.x, y: viewport.y, w: storedBox.w, h: storedBox.h };
  }

  // Rebuilds the pin buttons from the current annotation set/state. Caches
  // each pin's resolved live element (or null) and selector so scroll/resize
  // reposition work (updatePinPositions) never re-queries the DOM for a
  // still-connected element and never recreates buttons, which would drop
  // keyboard focus mid-scroll.
  function renderPins() {
    pinsLayer.innerHTML = '';
    pinCache = new Map();
    const rowsById = new Map(currentGroupRows.map((r) => [r.id, r]));
    const pins = pinsForCurrentPage(currentGroupRows, resolveSelector);
    pins.forEach((pin) => {
      const row = rowsById.get(pin.id);
      const liveEl = resolveLiveEl(row);
      const box = pinBoxFromLiveEl(liveEl, pin.box);
      const d = pinDescriptor({ ...pin, box: box }, row ? row.text : undefined);
      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = ['pin'].concat(d.classes).join(' ');
      pinBtn.style.left = d.style.left;
      pinBtn.style.top = d.style.top;
      pinBtn.setAttribute('aria-label', d.ariaLabel);
      pinBtn.setAttribute('data-maestro-seq', String(pin.seq));
      pinBtn.textContent = d.glyph;
      pinBtn.addEventListener('click', () => focusRowBySeq(pin.seq));
      pinsLayer.appendChild(pinBtn);
      pinCache.set(pin.id, { pinBtn: pinBtn, liveEl: liveEl, storedBox: pin.box, selector: row && row.target ? row.target.selector : null });
    });
  }

  // Scroll/resize handler: moves each already-rendered pin in place by
  // updating its style.left/style.top from the cached live element's
  // getBoundingClientRect() (or the stored box). Re-resolves a selector
  // only when the cached element has become disconnected; never recreates
  // buttons, never calls pinsForCurrentPage/querySelector per pin
  // otherwise, so keyboard focus on a pin survives scrolling.
  function updatePinPositions() {
    pinCache.forEach((entry) => {
      if (entry.liveEl && !entry.liveEl.isConnected) {
        entry.liveEl = entry.selector ? tryQuerySelector(entry.selector) : null;
      }
      const box = pinBoxFromLiveEl(entry.liveEl, entry.storedBox);
      entry.pinBtn.style.left = box.x + 'px';
      entry.pinBtn.style.top = box.y + 'px';
    });
  }

  function repositionPins() {
    if (pinsRafScheduled) return;
    pinsRafScheduled = true;
    requestAnimationFrame(() => {
      pinsRafScheduled = false;
      updatePinPositions();
    });
  }

  window.addEventListener('scroll', repositionPins, { passive: true });
  window.addEventListener('resize', repositionPins, { passive: true });

  function renderPanel() {
    list.innerHTML = '';
    const grouped = groupByUrl(panelItems, currentUrl());
    currentGroupRows = grouped.current;

    renderRowGroup('Current page', visibleRows(grouped.current, { hideDone: hideDone }), true);
    if (showOtherPages) {
      grouped.otherGroups.forEach((group) => {
        renderRowGroup(group.url, visibleRows(group.items, { hideDone: hideDone }), false);
      });
    }

    renderPins();
  }

  function updateFromEvent(data) {
    panelItems = applyEvent(panelItems, data);
    renderPanel();
  }

  const events = new EventSource('/__maestro/events');
  events.addEventListener('navigate', (event) => {
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    const { id, url } = payload || {};
    if (typeof id !== 'string' || typeof url !== 'string') return;
    let target;
    try { target = new URL(url, location.href); } catch { return; }
    if (target.origin !== location.origin) return;
    fetch('/__maestro/navigated', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
      keepalive: true,
    }).catch(() => {});
    location.href = target.href;
  });
  events.onmessage = (event) => {
    try { updateFromEvent(JSON.parse(event.data)); } catch (error) { /* malformed event, ignore */ }
  };

  const originalPushState = history.pushState;
  const originalReplaceState = history.replaceState;
  history.pushState = function () {
    const result = originalPushState.apply(this, arguments);
    if (!panel.hidden) loadPanel();
    return result;
  };
  history.replaceState = function () {
    const result = originalReplaceState.apply(this, arguments);
    if (!panel.hidden) loadPanel();
    return result;
  };
  window.addEventListener('popstate', () => { if (!panel.hidden) loadPanel(); });
})();`;
}
