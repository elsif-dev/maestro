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
    '.toolbar, .notebox, .panel { pointer-events: auto; }',
    '.toolbar { position: fixed; right: 1rem; bottom: 1rem; display: flex; gap: .4rem; background: #222; padding: .4rem; border-radius: .4rem; }',
    '.toolbar button { cursor: pointer; color: #eee; background: #333; border: 1px solid #555; border-radius: .3rem; }',
    '.toolbar button[aria-pressed="true"] { outline: 2px solid #e4572e; }',
    '.notebox { position: fixed; right: 1rem; bottom: 4rem; width: 20rem; background: white; border: 1px solid #888; padding: .6rem; box-shadow: 0 2px 12px #0004; }',
    '.notebox textarea { display: block; width: 100%; height: 5rem; margin-bottom: .4rem; }',
    '.panel { position: fixed; right: 1rem; top: 1rem; width: 22rem; max-height: 70vh; overflow: auto; background: white; border: 1px solid #888; padding: .4rem; }',
    '.panel .item { border-bottom: 1px solid #ddd; padding: .3rem 0; }',
    '.badge { font-size: .8em; padding: .1rem .4rem; border-radius: .3rem; color: white; }',
    '.badge.queued { background: #999; }',
    '.badge.delivered { background: #3a7bd5; }',
    '.badge.addressed { background: #2e7d32; }',
    '.not-found { color: #b00020; font-size: .85em; }',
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

  let picking = false;
  let regioning = false;
  let hovered = null;
  let hoveredOutline = null;
  let hoveredOutlineOffset = null;
  let pendingTarget = null;
  let regionStart = null;
  let panelItems = [];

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

  function loadPanel() {
    fetch('/__maestro/annotations?url=' + encodeURIComponent(currentUrl()))
      .then((response) => response.json())
      .then((items) => {
        panelItems = items.slice().sort((a, b) => b.seq - a.seq);
        renderPanel();
      });
  }

  function renderPanel() {
    panel.innerHTML = '';
    panelItems.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'item';
      const badge = document.createElement('span');
      badge.className = 'badge ' + item.state;
      badge.textContent = item.state;
      const text = document.createElement('div');
      text.textContent = item.text;
      row.append(badge, text);
      if (item.reply) {
        const reply = document.createElement('div');
        reply.textContent = 'Reply: ' + item.reply;
        row.appendChild(reply);
      }
      if (item.notFound) {
        const notFound = document.createElement('div');
        notFound.className = 'not-found';
        notFound.textContent = 'element not found';
        row.appendChild(notFound);
      }
      row.addEventListener('mouseenter', () => highlightItem(item));
      row.addEventListener('mouseleave', () => clearHover());
      panel.appendChild(row);
    });
  }

  function highlightItem(item) {
    clearHover();
    const selector = item.target && item.target.selector;
    if (!selector) return;
    let el = null;
    try { el = document.querySelector(selector); } catch (error) { el = null; }
    if (!el) {
      if (!item.notFound) { item.notFound = true; renderPanel(); }
      return;
    }
    setHover(el);
  }

  function updateFromEvent(data) {
    const item = panelItems.find((candidate) => candidate.id === data.id);
    if (!item) return;
    item.state = data.state;
    if (data.reply !== undefined) item.reply = data.reply;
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
