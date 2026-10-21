const controls = `<div id="maestro-feedback"><button type="button" id="maestro-feedback-toggle">Feedback</button><form id="maestro-feedback-form" hidden><textarea name="text" aria-label="Feedback" required></textarea><button type="submit">Send</button></form></div>
<style>
#maestro-feedback { position: fixed; right: 1rem; bottom: 1rem; z-index: 2147483647; font: 14px system-ui, sans-serif; color: #111; }
#maestro-feedback button { cursor: pointer; padding: .5rem .8rem; }
#maestro-feedback form { margin-top: .4rem; padding: .6rem; background: white; border: 1px solid #888; box-shadow: 0 2px 12px #0004; }
#maestro-feedback textarea { display: block; width: 20rem; height: 6rem; margin-bottom: .4rem; }
@media (prefers-color-scheme: dark) { #maestro-feedback { color: #eee; } #maestro-feedback form { background: #222; } }
</style>
<script>
const maestroEvents = new EventSource("/events");
const reloadScope = ${reloadScope.toString()}
const shouldReload = ${shouldReload.toString()}
const maestroScope = reloadScope(location.pathname);
maestroEvents.onmessage = (event) => { if (shouldReload(maestroScope, event.data)) location.reload(); };
const maestroToggle = document.getElementById('maestro-feedback-toggle');
const maestroForm = document.getElementById('maestro-feedback-form');
maestroToggle.addEventListener('click', () => { maestroForm.hidden = !maestroForm.hidden; });
maestroForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = maestroForm.elements.namedItem('text').value;
  const response = await fetch('/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: location.pathname, text }) });
  if (response.ok) { maestroForm.reset(); maestroForm.hidden = true; }
});
</script>`;

/**
 * Which SSE-changed path should trigger a reload of a page at `pathname`.
 * `null` means "reload on every change", today's behaviour for non-`/ux/` pages.
 */
export function reloadScope(pathname: string): string | null {
  const match = pathname.match(/^\/ux\/([^/]+)\/(.*)$/);
  if (match) {
    const slug = match[1];
    const rest = match[2] ?? '';
    const version = rest.match(/^(v\d+)(?:\/|$)/);
    if (version) return `ux/${slug}/versions/${version[1]}/`;
    if (rest === 'reference' || rest.startsWith('reference/')) return `ux/${slug}/reference/`;
    return `ux/${slug}/mockups/`;
  }
  if (pathname === '/docs' || pathname === '/docs/') return '*.md';
  const doc = pathname.match(/^\/docs\/(.+\.md)$/);
  if (doc) { try { return decodeURIComponent(doc[1]!); } catch { return doc[1]!; } }
  const repoDoc = pathname.match(/^\/docs-repo\/(.+\.md)$/);
  if (repoDoc) { try { return `docs-repo:${decodeURIComponent(repoDoc[1]!)}`; } catch { return `docs-repo:${repoDoc[1]!}`; } }
  return null;
}

/**
 * `scope` is `null` to reload on every event except a `docs-repo:` one
 * (every page other than the `/docs/` index or a `/docs-repo/` page itself
 * — mockups, ux pages, signoff — has nothing to do with repo docs), `'*.md'`
 * to reload on any changed `.md` path including a `docs-repo:` one (the
 * docs index), a trailing-`/` prefix to reload within a folder (the `/ux/`
 * convention — never matches a `docs-repo:` event), or an exact path to
 * reload only when that one file changes (a single doc or repo-doc page).
 */
export function shouldReload(scope: string | null, changed: string): boolean {
  if (scope === null) return !changed.startsWith('docs-repo:');
  if (scope === '*.md') return changed.endsWith('.md');
  return scope.endsWith('/') ? changed.startsWith(scope) : changed === scope;
}

/** Minimal shape of a DOM element the selector builder needs; a real `Element` satisfies it. */
export type SelectorElement = { id: string; tagName: string; parentElement: SelectorElement | null; children: ArrayLike<SelectorElement> };

/**
 * A simplified version of the CSSOM `CSS.escape` algorithm, reimplemented
 * (rather than called) so it behaves identically whether inlined into a
 * browser page or imported directly in a Node test.
 */
export function escapeCssIdent(value: string): string {
  let result = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (code === 0) { result += '�'; continue; }
    if ((code >= 0x1 && code <= 0x1f) || code === 0x7f) { result += `\\${code.toString(16)} `; continue; }
    if (i === 0 && code >= 0x30 && code <= 0x39) { result += `\\${code.toString(16)} `; continue; }
    if (i === 1 && code >= 0x30 && code <= 0x39 && value.charCodeAt(0) === 0x2d) { result += `\\${code.toString(16)} `; continue; }
    if (i === 0 && value.length === 1 && code === 0x2d) { result += `\\${ch}`; continue; }
    if (code >= 0x80 || code === 0x2d || code === 0x5f || (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) { result += ch; continue; }
    result += `\\${ch}`;
  }
  return result;
}

/**
 * Builds a CSS selector for `el`: `#id` only when `isUniqueId` confirms that
 * id resolves to exactly one element (the caller backs this with
 * `document.querySelectorAll`); otherwise a `tag:nth-of-type(k)` path joined
 * with `>` up to the nearest unique-id ancestor or `body`.
 */
export function buildSelector(el: SelectorElement, isUniqueId: (id: string) => boolean): string {
  const idSelector = (node: SelectorElement): string | null => node.id && isUniqueId(node.id) ? `#${escapeCssIdent(node.id)}` : null;
  const direct = idSelector(el);
  if (direct) return direct;
  const parts: string[] = [];
  let node: SelectorElement | null = el;
  while (node && node.tagName !== 'BODY') {
    const sel = idSelector(node);
    if (sel) { parts.unshift(sel); break; }
    const parentEl: SelectorElement | null = node.parentElement;
    if (!parentEl) { parts.unshift(node.tagName.toLowerCase()); break; }
    const current = node;
    const siblings = Array.prototype.filter.call(parentEl.children, (c: SelectorElement) => c.tagName === current.tagName) as SelectorElement[];
    const index = siblings.indexOf(node) + 1;
    parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${index})`);
    node = parentEl;
  }
  return parts.join(' > ');
}

function uxControls(ux: { slug: string; version: string; versions: number[] }): string {
  return `<div id="maestro-ux-bar"></div>
<style>
#maestro-ux-bar { position: fixed; left: 0; top: 0; right: 0; z-index: 2147483646; font: 14px system-ui, sans-serif; padding: .4rem .8rem; background: #222; color: #eee; }
#maestro-ux-bar a { color: #8bbcff; margin-right: .6rem; }
#maestro-pin[aria-pressed="true"] { outline: 2px solid #e4572e; }
</style>
<script>
(function () {
  const reloadScope = ${reloadScope.toString()}
  const shouldReload = ${shouldReload.toString()}
  const maestroScope = reloadScope(location.pathname);
  maestroEvents.onmessage = (event) => { if (shouldReload(maestroScope, event.data)) location.reload(); };

  const slug = ${JSON.stringify(ux.slug)};
  const versions = ${JSON.stringify(ux.versions)};
  const version = ${JSON.stringify(ux.version)};
  // The full path after /ux/<slug>/[v<n>|reference/] — preserved whole (not
  // just its last segment) so nested mockups (settings/profile.html) and
  // names needing percent-decoding keep working in the links below.
  function currentFile() {
    const segments = location.pathname.split('/').filter((s) => s !== '');
    const rest = segments.slice(2);
    const marker = rest[0];
    const fileSegments = (marker === 'reference' || /^v\\d+$/.test(marker || '')) ? rest.slice(1) : rest;
    return fileSegments.map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).join('/');
  }
  function encodePath(path) { return path.split('/').map(encodeURIComponent).join('/'); }
  const file = currentFile();
  const encodedFile = encodePath(file);
  const bar = document.getElementById('maestro-ux-bar');
  const links = ['<a href="/ux/' + encodeURIComponent(slug) + '/' + encodedFile + '">current</a>']
    .concat(versions.map((n) => '<a href="/ux/' + encodeURIComponent(slug) + '/v' + n + '/' + encodedFile + '">v' + n + '</a>'))
    .concat(['<a href="/ux/' + encodeURIComponent(slug) + '/compare?file=' + encodeURIComponent(file) + '&a=v' + (versions[versions.length - 1] ?? 0) + '&b=current">Compare</a>']);
  bar.innerHTML = links.join(' ') + (version !== 'current' ? ' <strong id="maestro-ux-banner">viewing ' + version + '</strong>' : '');

  const pinButton = document.createElement('button');
  pinButton.type = 'button'; pinButton.id = 'maestro-pin'; pinButton.textContent = 'Pin'; pinButton.setAttribute('aria-pressed', 'false');
  maestroToggle.insertAdjacentElement('afterend', pinButton);

  const selectorInput = document.createElement('input');
  selectorInput.type = 'hidden'; selectorInput.name = 'selector';
  const snippetInput = document.createElement('input');
  snippetInput.type = 'hidden'; snippetInput.name = 'snippet';
  maestroForm.append(selectorInput, snippetInput);

  let picking = false;
  let hovered = null;
  pinButton.addEventListener('click', () => {
    picking = !picking;
    pinButton.setAttribute('aria-pressed', String(picking));
    if (!picking && hovered) { hovered.style.outline = ''; hovered = null; }
  });
  document.addEventListener('mouseover', (event) => {
    if (!picking) return;
    if (hovered) hovered.style.outline = '';
    hovered = event.target;
    hovered.style.outline = '2px solid #e4572e';
  });
  const escapeCssIdent = ${escapeCssIdent.toString()}
  const buildSelector = ${buildSelector.toString()}
  document.addEventListener('click', (event) => {
    if (!picking) return;
    if (event.target.closest && event.target.closest('#maestro-feedback, #maestro-ux-bar')) return;
    event.preventDefault();
    event.stopPropagation();
    const el = event.target.nodeType === 1 ? event.target : event.target.parentElement;
    if (!el) return;
    const isUniqueId = (id) => document.querySelectorAll('#' + escapeCssIdent(id)).length === 1;
    selectorInput.value = buildSelector(el, isUniqueId);
    snippetInput.value = (el.textContent || '').trim().slice(0, 200);
    picking = false;
    pinButton.setAttribute('aria-pressed', 'false');
    if (hovered) { hovered.style.outline = ''; hovered = null; }
    maestroForm.hidden = false;
  }, true);

  document.addEventListener('submit', (event) => {
    if (event.target !== maestroForm) return;
    event.preventDefault();
    event.stopPropagation();
    const text = maestroForm.elements.namedItem('text').value;
    const payload = { page: location.pathname, text, version };
    if (selectorInput.value) payload.selector = selectorInput.value;
    if (snippetInput.value) payload.snippet = snippetInput.value;
    fetch('/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).then((response) => {
      if (response.ok) { maestroForm.reset(); maestroForm.hidden = true; selectorInput.value = ''; snippetInput.value = ''; }
    });
  }, true);
})();
</script>`;
}

export function overlay(page: string, o?: { ux?: { slug: string; version: string; versions: number[] } }): string {
  const bodyEnd = /<\/body\s*>/i;
  const injected = o?.ux ? controls + uxControls(o.ux) : controls;
  return bodyEnd.test(page) ? page.replace(bodyEnd, `${injected}</body>`) : page + injected;
}
