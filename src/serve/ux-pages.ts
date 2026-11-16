import type { Round } from '../ux/versions.ts';
import { escapeHtml, page } from './page.ts';

/** Encodes a `/`-joined relative path (e.g. a nested mockup `settings/profile.html`) segment by segment, so the `/`s stay literal path separators rather than becoming `%2F`. */
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function uxIndexPage(slug: string, screens: { file: string; label: string }[], rounds: Round[], references: string[], versions: number[]): string {
  const base = `/ux/${encodeURIComponent(slug)}`;
  const screenItems = screens.map((s) => `<li><a href="${base}/${encodePath(s.file)}">${escapeHtml(s.label)}</a></li>`).join('');
  const versionSet = new Set(versions);
  const roundItems = rounds.map((round) => {
    // A revert round never has its own versions/v<n> snapshot (it just
    // replaces mockups/ from an existing one), so it's listed as a plain
    // event, never as a `v<n>` link. A snapshot round whose versions/v<n>
    // directory doesn't exist (removed, or a symlink — never trusted here)
    // is listed without a Compare link too, since there's nothing to compare.
    if (round.kind === 'revert') return `<li>round ${round.round}: revert to v${round.from}</li>`;
    if (!versionSet.has(round.round)) return `<li>v${round.round}: ${escapeHtml(round.summary)}</li>`;
    const first = screens[0];
    const compare = first ? ` <a href="${base}/compare?file=${encodeURIComponent(first.file)}&a=v${round.round}&b=current">Compare</a>` : '';
    return `<li>v${round.round}: ${escapeHtml(round.summary)}${compare}</li>`;
  }).join('');
  const referenceItems = references.map((file) => `<li><img src="${base}/reference/${encodePath(file)}" alt="${escapeHtml(file)}"></li>`).join('');
  const referenceSection = references.length > 0 ? `<h2>Reference</h2><ul>${referenceItems}</ul>` : '';
  const screenSection = screens.length
    ? `<ul>${screenItems}</ul>`
    : '<p>No renderables are available. Add a renderable file and rerun the check.</p>';
  return page(`Review: ${slug}`, `<h1>Review: ${escapeHtml(slug)}</h1><h2>Screens</h2>${screenSection}<h2>Versions</h2><ul>${roundItems}</ul>${referenceSection}`);
}

function uxFrameSrc(slug: string, file: string, token: string): string {
  const base = `/ux/${encodeURIComponent(slug)}`;
  if (token === 'current') return `${base}/${encodePath(file)}`;
  if (token === 'reference') return `${base}/reference/${encodePath(file.replace(/\.html?$/i, ''))}.png`;
  return `${base}/${token}/${encodePath(file)}`;
}

export function uxComparePage(slug: string, file: string, a: string, b: string): string {
  const frame = (token: string) => `<iframe title="${escapeHtml(token)}" src="${escapeHtml(uxFrameSrc(slug, file, token))}" style="flex:1;height:80vh;border:1px solid #888"></iframe>`;
  return page(`Compare: ${slug}`, `<h1>Compare: ${escapeHtml(slug)} — ${escapeHtml(file)}</h1><div style="display:flex;gap:1rem">${frame(a)}${frame(b)}</div>`);
}
