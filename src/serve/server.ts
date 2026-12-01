import { createServer, type Server, type ServerResponse } from 'node:http';
import { Worker } from 'node:worker_threads';
import { createReadStream, existsSync, fstatSync, lstatSync, opendirSync, readFileSync, readdirSync, realpathSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { renderMarkdown } from './markdown.ts';
import { terminalPage } from './ansi.ts';
import { overlay } from './overlay.ts';
import { escapeHtml, page } from './page.ts';
import { uxComparePage, uxIndexPage } from './ux-pages.ts';
import { buildDocsIndex, listDocPaths, listRepoDocPaths, resolveRepoDocPath, safeRepoDocsRoots, scanRepoDocs, type DocRow, type DocsIndex, type RepoDocRow } from './docs-index.ts';
import { breadcrumb, docUrl, resolveRelativeLink, siblings, type Crumb, type DocsBase, type SiblingEntry } from './docs-nav.ts';
import { parseDoc } from '../feature/doc.ts';
import { listFeatures, listPrds, resolveRef, type FeatureRef } from '../feature/ref.ts';
import { openStore } from '../store/sqlite.ts';
import { featureRoot } from '../feature/surface.ts';
import { featureCredentialsKey, readSignoff, rebuildSignoff, renderSignoff, scenarios, setVerdict, signoffHeading, type SignoffRow } from '../feature/signoff.ts';
import { branchSignoffPath, readCredentials, readReadiness, readReadinessState, readinessFor, signoffKey } from '../feature/signoff.ts';
import { expandEnvFile } from './expand.ts';
import { assertSafeUxDir, uxPaths, validSlug } from '../ux/paths.ts';
import { readRounds } from '../ux/versions.ts';
import { findMainCheckout } from '../config/checkout.ts';
import { UsageError } from '../dispatch/launch.ts';
import { checkNavigate, checkNavigated } from './navigate.ts';
import { listRenderables } from '../ux/renderables.ts';

export type ServerOpts = { root: string; env: Record<string, string>; signoffUrl?: string; docsPaths?: string[]; navigateAckTimeoutMs?: number; configError?: Error };

const csp = "default-src 'self' 'unsafe-inline'; connect-src 'self'";
// Only text that is buffered and inlined (markdown, HTML, terminal captures)
// is capped. Binary assets stream straight from disk, so neither a single
// image nor a folder full of screenshots counts against these limits (#371).
// A request reads its documents one at a time and keeps only small rows, so
// the per-document cap bounds what it buffers whatever the tree's size;
// there is no whole-tree entry or byte total (#388). Stage checks on `/`
// hash mockups in fixed chunks (hashRenderables), so they buffer nothing.
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_WALK_DEPTH = 16;
const STAGE_WORKER_TIMEOUT_MS = 60_000;

/** A served limit was hit; the response names the limit, its value and the path. */
class ServeLimitError extends Error {
  readonly limit: string;
  readonly value: string;
  readonly path: string;
  readonly actual: string;
  constructor(limit: string, value: string, path: string, actual: string) {
    super(`${limit} is ${value}; ${path} ${actual}`);
    this.limit = limit;
    this.value = value;
    this.path = path;
    this.actual = actual;
  }
}

function readBounded(path: string): string {
  const size = statSync(path).size;
  if (size > MAX_DOCUMENT_BYTES) throw new ServeLimitError('document size limit', `${MAX_DOCUMENT_BYTES} bytes`, path, `is ${size} bytes`);
  return readFileSync(path, 'utf8');
}

/**
 * Checks a tree a route walks before the route reads it: no directory is
 * nested deeper than `MAX_WALK_DEPTH` and, when the route buffers every
 * document in it (`'documents'`), no markdown or `.jsonl` file is over
 * `MAX_DOCUMENT_BYTES`. A route that only lists paths passes `'depth'`.
 * Other files (svg, fonts, html, css, images) are streamed, hashed in
 * chunks, or read through `readBounded` on their own request, so they never
 * count (#371, #388).
 */
function boundTree(root: string, reads: 'documents' | 'depth' = 'documents'): void {
  if (!existsSync(root)) return;
  const stat = lstatSync(root);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) throw new Error(`expected directory: ${root}`);
  const visit = (dir: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH) throw new ServeLimitError('directory depth limit', `${MAX_WALK_DEPTH} levels`, dir, 'is nested deeper');
    const handle = opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (entry.isSymbolicLink()) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { visit(path, depth + 1); continue; }
        if (reads === 'depth' || !entry.isFile() || !(entry.name.endsWith('.md') || entry.name.endsWith('.jsonl'))) continue;
        const size = statSync(path).size;
        if (size > MAX_DOCUMENT_BYTES) throw new ServeLimitError('document size limit', `${MAX_DOCUMENT_BYTES} bytes`, path, `is ${size} bytes`);
      }
    } finally { handle.closeSync(); }
  };
  visit(root, 0);
}

/** Streamed (never buffered) asset types; html, htm, txt and ansi are rendered pages instead. */
const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf',
};
const pageExtensions = new Set(['.html', '.htm', '.txt', '.ansi']);
const servable = (extension: string): boolean => pageExtensions.has(extension) || contentTypes[extension] !== undefined;

function streamAsset(res: ServerResponse, path: string, extension: string): void {
  const stream = createReadStream(path);
  stream.once('open', (fd) => {
    res.writeHead(200, { 'Content-Type': contentTypes[extension]!, 'Content-Length': String(fstatSync(fd).size) });
    stream.pipe(res);
  });
  stream.once('error', (error) => {
    if (res.headersSent) { res.destroy(error); return; }
    res.writeHead(isMissingPath(error) ? 404 : 500).end();
  });
  res.once('close', () => stream.destroy());
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR');
}

function isSymlinkPath(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch (error) { if (isMissingPath(error)) return false; throw error; }
}

/**
 * The version numbers that actually have a versions/v<n> snapshot on disk —
 * from the directory listing itself, not from rounds.jsonl, so a revert
 * round (which never creates its own snapshot) or a round whose snapshot
 * was later removed never gets treated as a real version. A symlinked
 * versions/ dir is treated the same as a missing one.
 */
function existingVersions(versionsDir: string): number[] {
  if (!existsSync(versionsDir) || isSymlinkPath(versionsDir)) return [];
  return readdirSync(versionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^v\d+$/.test(entry.name))
    .map((entry) => Number(entry.name.slice(1)))
    .sort((x, y) => x - y);
}

function withinRealpath(base: string, candidate: string): string | null {
  try {
    const realBase = realpathSync(base);
    const realCandidate = realpathSync(candidate);
    const rel = relative(realBase, realCandidate);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : realCandidate;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

/**
 * Whether any component from `base` down through `parts` is a symlink.
 * Unlike a realpath comparison, this rejects a redirect to anywhere —
 * including another, otherwise-valid folder under the same docs root —
 * not just a redirect outside it. A missing component can't be a symlink;
 * the caller's own existence/realpath checks handle that case as 404.
 */
function hasSymlinkComponent(base: string, parts: string[]): boolean {
  let current = base;
  for (const part of parts) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if (isMissingPath(error)) return false;
      throw error;
    }
  }
  return false;
}

export function resolveDocsPath(root: string, urlPath: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\') || /%(?:2e|2f|5c|00)/i.test(decoded)) return null;
  const parts = decoded.split('/');
  if (parts[0] !== '' || parts.slice(1).some((part) => part === '..' || part === '.' || part === '')) return null;
  const docs = join(root, '.maestro', 'docs');
  let within: string;
  // `base` is the specific folder a /ux request is scoped to: the review's
  // mockups, a versions/v<n> snapshot, or reference. Its containment is
  // checked below against `docs` and, separately, no component on the way
  // down to it may be a symlink — so a /ux request can never be redirected,
  // via any symlink anywhere in that chain, to another review's or
  // feature's files elsewhere under .maestro/docs/.
  let base = docs;
  if (parts[1] === 'docs' && parts.length > 2) {
    const rest = parts.slice(2);
    // Every /docs/ lookup (a rendered doc, its raw view, or an internal
    // qa-plan/signoff/ux.md/mockups-dir read) refuses a dotfile or
    // dot-directory component and a symlink anywhere on the way down —
    // the latter can't be caught by withinRealpath alone, since a symlink
    // may redirect to another, otherwise-valid folder still under docs/.
    // The walk starts at `root`, not `docs`, so a symlinked `.maestro` or
    // `.maestro/docs` is caught too — consistent with assertSafeUxDir.
    if (rest.some((part) => part.startsWith('.')) || hasSymlinkComponent(root, ['.maestro', 'docs', ...rest])) return null;
    within = rest.join('/');
  }
  else if (parts[1] === 'mockups' && parts.length > 4 && /^[FT]\d+-/.test(parts[3] ?? ''))
    within = join('features', parts[2]!, parts[3]!, 'mockups', ...parts.slice(4));
  else if (parts[1] === 'ux' && parts.length > 3) {
    let slug: string;
    try { slug = validSlug(parts[2]!); } catch { return null; }
    // assertSafeUxDir walks root -> .maestro -> docs -> ux -> <slug>, so a
    // symlinked .maestro or .maestro/docs (above where hasSymlinkComponent
    // below starts walking) is caught too, not just a redirect within docs.
    try { assertSafeUxDir(root, slug); } catch { return null; }
    const rest = parts.slice(3);
    let scoped: string[];
    if (rest[0] === 'reference') {
      if (rest.length < 2) return null;
      within = join('ux', slug, 'reference', ...rest.slice(1));
      scoped = ['ux', slug, 'reference'];
    } else if (rest[0] !== undefined && /^v\d+$/.test(rest[0])) {
      if (rest.length < 2) return null;
      within = join('ux', slug, 'versions', rest[0], ...rest.slice(1));
      scoped = ['ux', slug, 'versions', rest[0]];
    } else {
      within = join('ux', slug, 'mockups', ...rest);
      scoped = ['ux', slug, 'mockups'];
    }
    if (hasSymlinkComponent(docs, scoped)) return null;
    base = join(docs, ...scoped);
  }
  else return null;
  if (isAbsolute(within)) return null;
  const candidate = resolve(docs, within);
  return withinRealpath(base, candidate);
}

function mockupTitles(ux: string): Map<string, string> {
  const titles = new Map<string, string>();
  let heading = '';
  for (const line of ux.split(/\r?\n/)) {
    const match = line.match(/^\s*#{1,6}\s+(.+)/);
    if (match) heading = match[1]?.trim() ?? '';
    for (const file of line.matchAll(/((?:mockups\/)?[\w./-]+\.(?:html|htm|txt|ansi))\b/g)) {
      const sameLine = line.slice(0, file.index).replace(/^\s*#+\s*/, '').replace(/^\s*[-*>]+\s*/, '').replace(/\b(?:mockup|file)\s*:\s*/i, '').replace(/[`:\s]+$/, '').trim();
      const path = (file[1] ?? '').replace(/^mockups\//, '');
      titles.set(path, sameLine || heading || path);
    }
  }
  return titles;
}

/** A well-formed `tasks/T<n>-<slug>` key for a standalone task folder that `listFeatures` can't see — it only walks PRD "Sub-features" tables, never bare task folders with no PRD. */
const TASK_KEY_RE = /^tasks\/(t[1-9]\d*)-([a-z0-9][a-z0-9-]*)$/i;

function featureRouteRef(root: string, featurePath: string): FeatureRef | undefined {
  const normalized = featurePath.replace(/^\/+|\/+$/g, '');
  const found = listFeatures(root).find((ref) => ref.folder?.replace(/^\.maestro\/docs\/features\//, '') === normalized);
  if (found) return found;
  const match = TASK_KEY_RE.exec(normalized);
  if (!match) return undefined;
  const id = match[1]!.toUpperCase();
  const slug = match[2]!;
  const folder = `.maestro/docs/features/tasks/${id}-${slug}`;
  const abs = join(root, folder);
  if (!existsSync(abs) || isSymlinkPath(abs) || !statSync(abs).isDirectory()) return undefined;
  return { kind: 'feature', prd: 'tasks', prdPath: '', id, title: slug.replaceAll('-', ' '), slug,
    key: normalized, folder, branch: `feat/tasks-${id.toLowerCase()}-${slug}`, issue: `#${id.slice(1)}` };
}

export function signoffData(root: string, featurePath: string) {
  if (featurePath.startsWith('branch/')) {
    const slug = featurePath.slice(7);
    if (!/^[A-Za-z0-9._-]+$/.test(slug) || slug === '..') return null;
    const path = join(root, '.maestro/signoff', `${slug}.md`);
    if (!existsSync(path) || isSymlinkPath(path)) return null;
    const text = readBounded(path);
    return { path, text, plan: parseDoc(path, text), rows: readSignoff(text), key: slug, legacyKey: undefined,
      title: `# Sign-off: ${slug}`, headerLine: `**Feature:** ${slug}` };
  }
  const ref = featureRouteRef(root, featurePath);
  if (!ref?.folder) return null;
  const folder = ref.folder.replace(/^\.maestro\/docs\//, '');
  const qaPath = resolveDocsPath(root, `/docs/${folder}/qa-plan.md`);
  if (!qaPath) return null;
  const path = resolveDocsPath(root, `/docs/${folder}/signoff.md`) ?? join(dirname(qaPath), 'signoff.md');
  if (isSymlinkPath(path)) return null;
  const plan = parseDoc(qaPath, readBounded(qaPath));
  const text = existsSync(path) ? readBounded(path) : '';
  return { path, text, plan, rows: rebuildSignoff(scenarios(plan), readSignoff(text)), key: featureCredentialsKey(ref), legacyKey: ref.id!, ...signoffHeading(ref) };
}

function renderSignoffPage(root: string, title: string, key: string, legacyKey: string | undefined, rows: SignoffRow[], plan: ReturnType<typeof parseDoc>, verified: boolean, signoffUrl?: string): string {
  const visible = rows.filter((row) => row.userFacing);
  const readiness = readReadiness(plan);
  const accounts = readCredentials(root, key, legacyKey).accounts;
  const items = visible.map((row) => {
    const entry = readinessFor(readiness, row.id);
    const url = entry ? expandEnvFile(entry.url, root) : signoffUrl ?? '';
    const login = entry?.login ?? '';
    const account = login.startsWith('account:') ? accounts[login.slice(8)] : undefined;
    const loginText = login === 'none' ? 'no login' : account ? `${account.username} / ${account.password}` : 'MISSING: run setup';
    return `<tr><td>${escapeHtml(row.id)}</td><td>${escapeHtml(row.scenario)}</td><td>${escapeHtml(row.qa)}</td><td>${verified ? `<label><input type="radio" name="${escapeHtml(row.id)}" value="Works"${row.user === 'Works' ? ' checked' : ''}> Works</label> <label><input type="radio" name="${escapeHtml(row.id)}" value="Broken"${row.user === 'Broken' ? ' checked' : ''}> Broken</label>` : ''}</td><td>${verified ? `<input name="note-${escapeHtml(row.id)}" value="${escapeHtml(row.note)}">` : ''}</td><td>${url ? `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>` : 'MISSING: run setup'}</td><td>${escapeHtml(entry?.steps ?? 'MISSING: run setup')}</td><td>${escapeHtml(loginText)}</td><td>${escapeHtml(entry?.data ?? 'none')}</td></tr>`;
  }).join('');
  return page(title.replace(/^# /, ''), `<h1>${escapeHtml(title.replace(/^# /, ''))}</h1>${verified ? '' : '<p role="alert">Not ready for sign-off</p>'}${signoffUrl ? `<p><a href="${escapeHtml(signoffUrl)}">Details</a></p>` : ''}${readiness.setupCommand ? `<p>Setup command: ${escapeHtml(readiness.setupCommand)}</p>` : ''}${verified ? '<form id="signoff">' : ''}<table><thead><tr><th>Id</th><th>Scenario</th><th>QA</th><th>Your verdict</th><th>Note</th><th>URL</th><th>Steps</th><th>Login</th><th>Data</th></tr></thead><tbody>${items}</tbody></table>${verified ? '<button type="submit">Save</button></form>' : ''}<p id="result" role="status"></p>${verified ? `<script>document.getElementById('signoff').addEventListener('submit', async (event) => { event.preventDefault(); const verdicts = {}; const notes = {}; for (const row of document.querySelectorAll('tbody tr')) { const id = row.cells[0].textContent; const selected = row.querySelector('input[type=radio]:checked'); if (selected) verdicts[id] = selected.value; const note = row.querySelector('input[name^="note-"]'); if (note.value) notes[id] = note.value; } const response = await fetch(location.pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ verdicts, notes }) }); document.getElementById('result').textContent = response.ok ? 'Saved.' : 'Could not save.'; });</script>` : ''}`);
}

function renderDocsNav(crumbs: Crumb[], sibs: SiblingEntry[], rawUrl: string): string {
  const crumbHtml = crumbs.map((c) => c.url ? `<a href="${escapeHtml(c.url)}">${escapeHtml(c.label)}</a>` : escapeHtml(c.label)).join(' &rsaquo; ');
  const sibHtml = sibs.length > 1 ? `<ul class="docs-siblings">${sibs.map((s) => s.current ? `<li><strong>${escapeHtml(s.name)}</strong></li>` : `<li><a href="${escapeHtml(s.url)}">${escapeHtml(s.name)}</a></li>`).join('')}</ul>` : '';
  return `<nav class="docs-nav"><p class="docs-breadcrumb">${crumbHtml}</p>${sibHtml}<p><a href="${escapeHtml(rawUrl)}">View source</a></p></nav>`;
}

function docRowHtml(base: DocsBase, row: DocRow): string {
  const status = row.status ? ` <span class="doc-status">${escapeHtml(row.status)}</span>` : '';
  const issues = row.issues.length ? ` <span class="doc-issues">${row.issues.map((i) => escapeHtml(i)).join(' ')}</span>` : '';
  return `<li><a href="${escapeHtml(docUrl(base, row.relPath))}">${escapeHtml(row.title)}</a>${status}${issues}</li>`;
}

function renderDocsIndexPage(index: DocsIndex, repoRows: RepoDocRow[]): string {
  const featureItems = index.features.map((f) => `<li><strong>${escapeHtml(f.feature)}</strong><ul>${f.docs.map((d) => docRowHtml('docs', d)).join('')}</ul></li>`).join('');
  const uxItems = index.ux.map((u) => `<li><strong><a href="/ux/${encodeURIComponent(u.slug)}/">${escapeHtml(u.slug)}</a></strong><ul>${u.docs.map((d) => docRowHtml('docs', d)).join('')}</ul></li>`).join('');
  const repoNormal = repoRows.filter((r) => !r.historical).map((r) => docRowHtml('docs-repo', r)).join('');
  const repoHistorical = repoRows.filter((r) => r.historical).map((r) => docRowHtml('docs-repo', r)).join('');
  const repoSection = repoRows.length
    ? `<h2>Repo docs</h2><ul>${repoNormal}</ul>${repoHistorical ? `<details><summary>Historical (superpowers)</summary><ul>${repoHistorical}</ul></details>` : ''}`
    : '';
  return page('Docs index', `<h1>Docs index</h1>
<h2>PRDs</h2><ul>${index.prds.map((d) => docRowHtml('docs', d)).join('')}</ul>
<h2>Features</h2><ul>${featureItems}</ul>
<h2>UX reviews</h2><ul>${uxItems}</ul>
<h2>Other</h2><ul>${index.other.map((d) => docRowHtml('docs', d)).join('')}</ul>
${repoSection}`);
}

function readRequestJson(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, callback: (value: unknown) => void): void {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') { res.writeHead(400).end(); req.resume(); return; }
  if (Number(req.headers['content-length'] ?? 0) > 64 * 1024) { res.writeHead(413).end(); req.resume(); return; }
  const chunks: Buffer[] = [];
  let size = 0;
  let rejected = false;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 64 * 1024) { rejected = true; res.writeHead(413).end(); req.destroy(); }
    else chunks.push(chunk);
  });
  req.on('end', () => {
    if (rejected || res.writableEnded) return;
    try { callback(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { if (!res.headersSent) res.writeHead(400).end(); }
  });
}

type ServedPage =
  | { kind: 'mockup-index'; path: string; feature: string }
  | { kind: 'mockup'; path: string; extension: string }
  | { kind: 'unsupported'; path: string; extension: string }
  | { kind: 'doc'; path: string }
  | { kind: 'ux-index'; slug: string }
  | { kind: 'ux-file'; path: string; extension: string; slug: string; version: 'current' | `v${number}` | 'reference' }
  | { kind: 'ux-compare'; slug: string; file: string; a: string; b: string };

export function resolveUxFile(root: string, urlPath: string): ServedPage | null {
  const match = urlPath.match(/^\/ux\/([^/]+)\/(.+)$/);
  if (!match) return null;
  let slug: string;
  try { slug = validSlug(decodeURIComponent(match[1]!)); } catch { return null; }
  const path = resolveDocsPath(root, urlPath);
  if (!path || !statSync(path).isFile()) return null;
  const extension = extname(path).toLowerCase();
  if (!servable(extension)) return { kind: 'unsupported', path, extension };
  let rest: string[];
  try { rest = decodeURIComponent(match[2]!).split('/'); } catch { return null; }
  const version: 'current' | `v${number}` | 'reference' =
    rest[0] === 'reference' ? 'reference'
    : rest[0] !== undefined && /^v\d+$/.test(rest[0]) ? (rest[0] as `v${number}`)
    : 'current';
  return { kind: 'ux-file', path, extension, slug, version };
}

export function resolveServedPage(root: string, urlPath: string): ServedPage | null {
  const index = urlPath.match(/^\/mockups\/([^/]+\/[^/]+)\/$/);
  if (index) {
    const path = resolveDocsPath(root, `/docs/features/${index[1]}/mockups`);
    return path && statSync(path).isDirectory() ? { kind: 'mockup-index', path, feature: index[1]! } : null;
  }
  if (/^\/mockups\/[^/]+\/[^/]+\/.+/.test(urlPath)) {
    const path = resolveDocsPath(root, urlPath);
    if (!path || !statSync(path).isFile()) return null;
    const extension = extname(path).toLowerCase();
    return servable(extension) ? { kind: 'mockup', path, extension } : { kind: 'unsupported', path, extension };
  }
  if (/^\/docs\/.+\.md$/.test(urlPath)) {
    const path = resolveDocsPath(root, urlPath);
    return path && statSync(path).isFile() ? { kind: 'doc', path } : null;
  }
  const uxIndex = urlPath.match(/^\/ux\/([^/]+)\/$/);
  if (uxIndex) {
    let slug: string;
    try { slug = validSlug(decodeURIComponent(uxIndex[1]!)); } catch { return null; }
    try { assertSafeUxDir(root, slug); } catch { return null; }
    const paths = uxPaths(root, slug);
    if (!existsSync(paths.ux) || isSymlinkPath(paths.ux)) return null;
    return { kind: 'ux-index', slug };
  }
  if (/^\/ux\/[^/]+\/.+/.test(urlPath)) return resolveUxFile(root, urlPath);
  return null;
}

/**
 * Mirrors `resolveDocsPath`'s traversal guards for `.maestro/runs/(ideas|issues)/<file>.md`,
 * resolved against `main` (the main checkout) rather than the docs server's own root.
 */
export function resolveRunsPath(main: string, urlPath: string): string | null {
  const match = urlPath.match(/^\/runs\/(ideas|issues)\/(.+)$/);
  if (!match) return null;
  const sub = match[1]!;
  let decoded: string;
  try { decoded = decodeURIComponent(match[2]!); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\') || /%(?:2e|2f|5c|00)/i.test(decoded)) return null;
  const parts = decoded.split('/');
  if (parts.length !== 1 || parts[0] === '' || parts[0]!.startsWith('.') || !parts[0]!.endsWith('.md')) return null;
  const runsDir = join(main, '.maestro', 'runs');
  if (hasSymlinkComponent(main, ['.maestro', 'runs', sub, parts[0]!])) return null;
  const candidate = resolve(runsDir, sub, parts[0]!);
  return withinRealpath(join(runsDir, sub), candidate);
}

export function createDocsServer(o: ServerOpts): Server {
  const docs = join(o.root, '.maestro', 'docs');
  const displayPath = (path: string): string => {
    const rel = relative(o.root, path);
    return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? path : rel.split(sep).join('/');
  };
  let stageStore: ReturnType<typeof openStore> | undefined;
  try { stageStore = openStore(join(findMainCheckout(o.root), '.maestro', 'maestro.db')); } catch { /* Status displays unknown if the shared store cannot open. */ }
  const stageWorkers = new Set<Worker>();
  const deriveStages = (base: string, refs: FeatureRef[], response: ServerResponse): Promise<string[]> => new Promise((resolveStages) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL(import.meta.url.endsWith('.ts') ? './stage-worker.ts' : './stage-worker.js', import.meta.url), {
        workerData: { root: o.root, base, refs, env: o.env, storePath: join(findMainCheckout(o.root), '.maestro', 'maestro.db') },
      });
    } catch { resolveStages(refs.map(() => 'unknown')); return; }
    stageWorkers.add(worker);
    let settled = false;
    const timeout = setTimeout(() => finish(refs.map(() => 'unknown')), STAGE_WORKER_TIMEOUT_MS);
    const finish = (stages: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      response.off('close', disconnected);
      stageWorkers.delete(worker);
      void worker.terminate();
      resolveStages(stages);
    };
    const disconnected = () => finish(refs.map(() => 'unknown'));
    response.once('close', disconnected);
    worker.once('message', (stages: string[]) => finish(Array.isArray(stages) ? stages : refs.map(() => 'unknown')));
    worker.once('error', () => finish(refs.map(() => 'unknown')));
    worker.once('exit', (code) => { if (code !== 0) finish(refs.map(() => 'unknown')); });
  });
  const streams = new Set<import('node:http').ServerResponse>();
  const navigateWaiters = new Map<string, { settle: (acked: boolean) => void; timeout: ReturnType<typeof setTimeout> }>();
  let watcher: FSWatcher | undefined;
  const repoWatchers = new Map<string, FSWatcher>();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const changedPaths = new Set<string>();
  const scheduleFlush = () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      for (const path of changedPaths) for (const stream of streams) stream.write(`data: ${path}\n\n`);
      changedPaths.clear();
      debounce = undefined;
    }, 100);
  };
  const server = createServer(async (req, res) => {
    try {
      const address = server.address();
      const port = address && typeof address !== 'string' ? address.port : 0;
      if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
        res.writeHead(403).end(); req.resume(); return;
      }
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      if (o.configError && urlPath !== '/__maestro') throw o.configError;
      const query = new URL(req.url ?? '', 'http://ignored').searchParams;
      const boundRepoTrees = (reads: 'documents' | 'depth') => {
        for (const dir of safeRepoDocsRoots(o.root, o.docsPaths ?? [])) boundTree(join(o.root, dir), reads);
      };
      const signoffMatch = urlPath.match(/^\/signoff\/(.+)$/);
      if (req.method === 'POST' && signoffMatch) {
        const address = server.address();
        const expectedOrigin = address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';
        if (req.headers.origin !== expectedOrigin) { res.writeHead(403).end(); req.resume(); return; }
        let featureName: string;
        try { featureName = decodeURIComponent(signoffMatch[1]!); } catch { res.writeHead(400).end(); req.resume(); return; }
        boundTree(join(docs, 'prd'));
        const data = signoffData(o.root, featureName);
        if (!data) { res.writeHead(404).end(); req.resume(); return; }
        if (data.rows.some(row => row.userFacing) && readReadinessState(data.text).readiness !== 'Verified') { res.writeHead(409).end(); req.resume(); return; }
        readRequestJson(req, res, (value) => {
          if (!value || typeof value !== 'object' || !('verdicts' in value) || !value.verdicts || typeof value.verdicts !== 'object' || Array.isArray(value.verdicts)
            || ('notes' in value && (!(value as Record<string, unknown>).notes || typeof (value as Record<string, unknown>).notes !== 'object' || Array.isArray((value as Record<string, unknown>).notes)))) { res.writeHead(400).end(); return; }
          const rows = data.rows;
          const payload = value as Record<string, unknown>;
          const verdicts = payload.verdicts as Record<string, unknown>;
          const notes = (payload.notes ?? {}) as Record<string, unknown>;
          if (Object.values(notes).some((note) => typeof note !== 'string')) { res.writeHead(400).end(); return; }
          try {
            const knownIds = new Set(rows.map((row) => row.id));
            const visibleIds = new Set(rows.filter((row) => row.userFacing).map((row) => row.id));
            if ([...Object.keys(verdicts), ...Object.keys(notes)].some((id) => !knownIds.has(id)) || Object.keys(verdicts).some((id) => !visibleIds.has(id))) { res.writeHead(400).end(); return; }
            let updated = rows;
            for (const [id, verdict] of Object.entries(verdicts)) {
              if (typeof verdict !== 'string') { res.writeHead(400).end(); return; }
              updated = setVerdict(updated, id, 'user', verdict);
            }
            updated = updated.map((row) => Object.hasOwn(notes, row.id) ? { ...row, note: notes[row.id] as string } : row);
            const readinessIndex = data.text.indexOf('## Sign-off readiness');
            const section = featureName.startsWith('branch/') && readinessIndex >= 0 ? data.text.slice(readinessIndex) : '';
            writeFileSync(data.path, renderSignoff(data.title, data.headerLine, updated, readReadinessState(data.text), section));
            res.writeHead(204).end();
          } catch { res.writeHead(400).end(); }
        });
        return;
      }
      if (req.method === 'POST' && (urlPath === '/__maestro/navigate' || urlPath === '/__maestro/navigated')) {
        const navAddress = server.address();
        const expectedOrigin = navAddress && typeof navAddress !== 'string' ? `http://127.0.0.1:${navAddress.port}` : '';
        if (req.headers.origin !== expectedOrigin) { res.writeHead(403).end(); req.resume(); return; }
        if (urlPath === '/__maestro/navigate') {
          readRequestJson(req, res, (value) => {
            const result = checkNavigate(value, expectedOrigin, (id) => navigateWaiters.has(id));
            if ('status' in result) { res.writeHead(result.status).end(); return; }
            const { id, url } = result;
            for (const stream of streams) stream.write(`event: navigate\ndata: ${JSON.stringify({ id, url })}\n\n`);
            let settled = false;
            let timeout!: ReturnType<typeof setTimeout>;
            const settle = (acked: boolean) => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              navigateWaiters.delete(id);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ acked }));
            };
            timeout = setTimeout(() => settle(false), o.navigateAckTimeoutMs ?? 1500);
            navigateWaiters.set(id, { settle, timeout });
          });
          return;
        }
        readRequestJson(req, res, (value) => {
          const result = checkNavigated(value);
          if ('status' in result) { res.writeHead(400).end(); return; }
          const { id } = result;
          navigateWaiters.get(id)?.settle(true);
          res.writeHead(204).end();
        });
        return;
      }
      if (req.method !== 'GET') { res.writeHead(404).end(); return; }
      if (urlPath === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(': connected\n\n');
        streams.add(res);
        res.on('close', () => streams.delete(res));
        // Each watcher is installed independently: a missing .maestro/docs
        // (watch() can throw synchronously, depending on platform) must
        // never stop the repo-doc watchers below from being attempted, and
        // the SSE stream itself stays open either way — it just won't carry
        // events for a root that failed to watch, until the next /events
        // connection retries it.
        if (!watcher) {
          try {
            const mainWatcher = watch(docs, { recursive: true }, (_event, filename) => {
              if (!filename) return;
              const changed = String(filename);
              changedPaths.add((isAbsolute(changed) ? relative(docs, changed) : changed).split(sep).join('/'));
              scheduleFlush();
            });
            mainWatcher.on('error', () => {
              mainWatcher.close();
              if (watcher === mainWatcher) watcher = undefined;
              for (const stream of streams) stream.end();
              streams.clear();
            });
            watcher = mainWatcher;
          } catch { /* .maestro/docs doesn't exist yet; the next /events connection retries it */ }
        }
        if (o.docsPaths) {
          // Tracked per-root (not as one combined list) so a root whose
          // watcher later errors is individually dropped from the map and
          // reinstalled on the next /events connection — the other,
          // still-healthy roots are left alone.
          for (const dir of safeRepoDocsRoots(o.root, o.docsPaths)) {
            if (repoWatchers.has(dir)) continue;
            const abs = join(o.root, ...dir.split('/'));
            try {
              const repoWatcher = watch(abs, { recursive: true }, (_event, filename) => {
                if (!filename) return;
                const changed = String(filename);
                const relFromRoot = (isAbsolute(changed) ? relative(abs, changed) : changed).split(sep).join('/');
                changedPaths.add(`docs-repo:${dir}/${relFromRoot}`);
                scheduleFlush();
              });
              repoWatcher.on('error', () => {
                repoWatcher.close();
                if (repoWatchers.get(dir) === repoWatcher) repoWatchers.delete(dir);
                for (const stream of streams) stream.end();
                streams.clear();
              });
              repoWatchers.set(dir, repoWatcher);
            } catch { /* this root doesn't exist (yet); the next /events connection retries it */ }
          }
        }
        return;
      }
      if (urlPath === '/__maestro') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, root: o.root, pid: process.pid }));
        return;
      }
      if (urlPath === '/') {
        // Reads every PRD and the stage docs of every feature.
        boundTree(join(docs, 'prd'));
        boundTree(join(docs, 'features'));
        const info = featureRoot(o.root, o.env);
        const refs = [...listPrds(o.root).flatMap(({ prd }) => { try { return [resolveRef(o.root, prd)]; } catch { return []; } }), ...listFeatures(o.root)];
        const stages = stageStore ? await deriveStages(info.base, refs, res) : refs.map(() => 'unknown');
        const entries = refs.map((ref, index) => {
          const stage = stages[index] ?? 'unknown';
          const folder = ref.folder;
          const featurePath = folder?.replace(/^\.maestro\/docs\/features\//, '') ?? '';
          const docHref = ref.kind === 'prd' ? `/docs/prd/${basename(ref.prdPath)}` : `/docs/${folder!.replace(/^\.maestro\/docs\//, '')}/architecture.md`;
          const links = [`<a href="${docHref}">Docs</a>`];
          if (ref.kind === 'feature') links.push(`<a href="/mockups/${featurePath.split('/').map(encodeURIComponent).join('/')}/">Mockups</a>`);
          if (ref.kind === 'feature') links.push(`<a href="/signoff/${featurePath.split('/').map(encodeURIComponent).join('/')}">Sign-off</a>`);
          return `<li><strong>${escapeHtml(ref.kind === 'prd' ? ref.title : `${ref.id} ${ref.title}`)}</strong> <span>${escapeHtml(stage)}</span> ${links.join(' · ')}</li>`;
        }).join('');
        const uxDir = join(docs, 'ux');
        const uxSlugs = existsSync(uxDir) ? readdirSync(uxDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
        const uxEntries = uxSlugs.map((slug) => `<li><a href="/ux/${encodeURIComponent(slug)}/">${escapeHtml(slug)}</a></li>`).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Maestro docs', `<h1>Maestro docs</h1><p><a href="/docs/">All docs</a></p><ul>${entries}</ul>${uxEntries ? `<h2>UX reviews</h2><ul>${uxEntries}</ul>` : ''}`));
        return;
      }
      if (urlPath === '/docs') { res.writeHead(302, { Location: '/docs/' }).end(); return; }
      if (urlPath === '/docs/') {
        boundTree(docs);
        boundRepoTrees('documents');
        const index = buildDocsIndex(o.root);
        const repoRows = o.docsPaths ? scanRepoDocs(o.root, o.docsPaths) : [];
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(overlay(renderDocsIndexPage(index, repoRows)));
        return;
      }
      const docsRepoMatch = urlPath.match(/^\/docs-repo\/(.+)$/);
      if (docsRepoMatch) {
        const docsPaths = o.docsPaths ?? [];
        const path = docsPaths.length ? resolveRepoDocPath(o.root, docsPaths, docsRepoMatch[1]!) : null;
        if (!path || !statSync(path).isFile()) { res.writeHead(404).end(); return; }
        const relPath = relative(o.root, path).split(sep).join('/');
        if (query.has('raw')) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(readBounded(path));
          return;
        }
        boundRepoTrees('depth');
        const allRepo = listRepoDocPaths(o.root, docsPaths);
        const repoRoots = safeRepoDocsRoots(o.root, docsPaths);
        const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
        const rendered = renderMarkdown(readBounded(path), {
          resolveLink: (href) => { const resolved = resolveRelativeLink(dir, href, repoRoots); return resolved ? `/docs-repo/${resolved}` : null; },
        });
        const nav = renderDocsNav(breadcrumb('docs-repo', relPath), siblings('docs-repo', allRepo, relPath), `${docUrl('docs-repo', relPath)}?raw`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(overlay(page(basename(path), nav + rendered)));
        return;
      }
      if (/^\/runs\/(?:ideas|issues)\/.+$/.test(urlPath)) {
        let main: string;
        try { main = findMainCheckout(o.root); } catch { res.writeHead(404).end(); return; }
        const path = resolveRunsPath(main, urlPath);
        if (!path || !statSync(path).isFile()) { res.writeHead(404).end(); return; }
        const source = readBounded(path);
        if (query.has('raw')) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(source);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(overlay(page(basename(path), renderMarkdown(source))));
        return;
      }
      const uxCompareMatch = urlPath.match(/^\/ux\/([^/]+)\/compare$/);
      if (uxCompareMatch) {
        let slug: string;
        try { slug = validSlug(decodeURIComponent(uxCompareMatch[1]!)); } catch { res.writeHead(404).end(); return; }
        try { assertSafeUxDir(o.root, slug); } catch { res.writeHead(404).end(); return; }
        const file = query.get('file');
        const a = query.get('a');
        const b = query.get('b');
        const uxPaths_ = uxPaths(o.root, slug);
        const validToken = (token: string | null): boolean => token === 'current' || token === 'reference' || (!!token && /^v\d+$/.test(token) && existsSync(join(uxPaths_.versions, token)));
        // `file` may name a nested mockup (e.g. settings/profile.html); each
        // segment is checked individually so a traversal attempt still 404s.
        const validFile = (value: string): boolean => value.length > 0 && value.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && !seg.includes('\\') && !seg.includes('\0'));
        if (!file || !validFile(file) || !validToken(a) || !validToken(b)) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
        res.end(uxComparePage(slug, file, a!, b!));
        return;
      }
      if (req.method === 'GET' && signoffMatch) {
        boundTree(join(docs, 'prd'));
        let featureName: string;
        try { featureName = decodeURIComponent(signoffMatch[1]!); } catch { res.writeHead(404).end(); return; }
        const data = signoffData(o.root, featureName);
        if (!data) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(overlay(renderSignoffPage(o.root, data.title, data.key, data.legacyKey, data.rows, data.plan, readReadinessState(data.text).readiness === 'Verified', o.signoffUrl)));
        return;
      }
      const target = resolveServedPage(o.root, urlPath);
      if (target?.kind === 'mockup-index') {
        boundTree(target.path, 'depth');
        const files = listRenderables(target.path).filter((file) =>
          resolveServedPage(o.root, `/mockups/${target.feature}/${file.split('/').map(encodeURIComponent).join('/')}`)?.kind === 'mockup');
        let ux = '';
        const uxPath = resolveDocsPath(o.root, `/docs/features/${target.feature}/ux.md`);
        if (uxPath) ux = readBounded(uxPath);
        const labels = mockupTitles(ux);
        const links = files.map((file) => `<li><a href="/mockups/${target.feature.split('/').map(encodeURIComponent).join('/')}/${file.split('/').map(encodeURIComponent).join('/')}">${labels.get(file) ? `${escapeHtml(labels.get(file)!)} ${escapeHtml(file)}` : escapeHtml(file)}</a></li>`).join('');
        const listing = files.length ? `<ul>${links}</ul>` : '<p>No renderables are available. Add a renderable file and rerun the check.</p>';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
        res.end(overlay(page('Mockups', `<h1>Mockups</h1>${listing}`)));
        return;
      }
      if (target?.kind === 'mockup') {
        if (target.extension === '.html' || target.extension === '.htm') {
          const body = overlay(readBounded(target.path));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
          res.end(body);
        } else if (target.extension === '.txt' || target.extension === '.ansi') {
          const body = overlay(terminalPage(basename(target.path), readBounded(target.path)));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
          res.end(body);
        } else {
          streamAsset(res, target.path, target.extension);
        }
        return;
      }
      if (target?.kind === 'doc') {
        const source = readBounded(target.path);
        if (query.has('raw')) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(source);
          return;
        }
        const relPath = relative(docs, target.path).split(sep).join('/');
        boundTree(docs, 'depth');
        const allDocs = listDocPaths(o.root);
        const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
        const rendered = renderMarkdown(source, {
          resolveLink: (href) => { const resolved = resolveRelativeLink(dir, href); return resolved ? `/docs/${resolved}` : null; },
        });
        const nav = renderDocsNav(breadcrumb('docs', relPath), siblings('docs', allDocs, relPath), `${docUrl('docs', relPath)}?raw`);
        const body = overlay(page(basename(target.path), nav + rendered));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(body);
        return;
      }
      if (target?.kind === 'ux-index') {
        const paths = uxPaths(o.root, target.slug);
        boundTree(join(docs, 'ux', target.slug));
        const ux = readBounded(paths.ux);
        const labels = mockupTitles(ux);
        const screens = listRenderables(paths.mockups).map((file) => ({ file, label: labels.get(file) ?? file }));
        // rounds.jsonl is supplementary metadata; a symlinked file is refused
        // (never followed) rather than failing the whole index page.
        const rounds = isSymlinkPath(paths.rounds) ? [] : readRounds(o.root, target.slug);
        // A symlinked reference/ dir is treated as absent, same as a missing one.
        const references = existsSync(paths.reference) && !isSymlinkPath(paths.reference)
          ? readdirSync(paths.reference, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name) : [];
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
        res.end(overlay(uxIndexPage(target.slug, screens, rounds, references, existingVersions(paths.versions))));
        return;
      }
      if (target?.kind === 'ux-file') {
        if (target.extension === '.html' || target.extension === '.htm') {
          const paths = uxPaths(o.root, target.slug);
          const versions = existingVersions(paths.versions);
          const body = overlay(readBounded(target.path), { ux: { slug: target.slug, version: target.version, versions } });
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
          res.end(body);
        } else if (target.extension === '.txt' || target.extension === '.ansi') {
          const versions = existingVersions(uxPaths(o.root, target.slug).versions);
          const body = overlay(terminalPage(basename(target.path), readBounded(target.path)), { ux: { slug: target.slug, version: target.version, versions } });
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
          res.end(body);
        } else {
          streamAsset(res, target.path, target.extension);
        }
        return;
      }
      if (target?.kind === 'unsupported') {
        res.writeHead(415, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`maestro serve has no content type for "${target.extension}" files, so it cannot serve ${displayPath(target.path)}.\n`);
        return;
      }
      res.writeHead(404).end();
    } catch (error) {
      // An invalid sign-off doc (#200) is the user's to fix, so show why instead of a bare 500.
      if (error instanceof UsageError && !res.headersSent) { res.writeHead(422, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(escapeHtml(error.message)); req.resume(); return; }
      if (!isMissingPath(error)) process.stderr.write(`[${o.root}] docs request failed: ${String(error)}\n`);
      if (error instanceof ServeLimitError && !res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`maestro serve refused this request: the ${error.limit} is ${error.value}, and ${displayPath(error.path)} ${error.actual}.\n`);
        return;
      }
      if (!res.headersSent) res.writeHead(isMissingPath(error) ? 404 : 500);
      res.end();
    }
  });
  server.on('error', (error) => process.stderr.write(`[${o.root}] docs listener failed: ${String(error)}\n`));
  server.on('clientError', (error, socket) => {
    process.stderr.write(`[${o.root}] docs client error: ${String(error)}\n`);
    if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  const close = server.close.bind(server);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { stageStore?.close(); }
    catch (error) { process.stderr.write(`[${o.root}] docs store close failed: ${String(error)}\n`); }
    stageStore = undefined;
    for (const worker of stageWorkers) void worker.terminate();
    stageWorkers.clear();
    watcher?.close();
    watcher = undefined;
    for (const repoWatcher of repoWatchers.values()) repoWatcher.close();
    repoWatchers.clear();
    if (debounce) clearTimeout(debounce);
    for (const stream of streams) stream.end();
    streams.clear();
    for (const waiter of [...navigateWaiters.values()]) { clearTimeout(waiter.timeout); waiter.settle(false); }
  };
  server.once('close', cleanup);
  server.close = ((callback?: (error?: Error) => void) => {
    cleanup();
    return close(callback);
  }) as Server['close'];
  return server;
}
