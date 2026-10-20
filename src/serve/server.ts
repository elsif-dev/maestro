import { createServer, type Server } from 'node:http';
import { appendFileSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { renderMarkdown } from './markdown.ts';
import { overlay } from './overlay.ts';
import { escapeHtml, page } from './page.ts';
import { parseDoc, section, tableIn } from '../feature/doc.ts';
import { listPrds, resolveRef, type FeatureRef } from '../feature/ref.ts';
import { deriveStage } from '../feature/stage.ts';
import { featureRoot } from '../feature/surface.ts';
import { readSignoff, rebuildSignoff, renderSignoff, scenarios, setVerdict, type SignoffRow } from '../feature/signoff.ts';

export type ServerOpts = { root: string; env: Record<string, string>; signoffUrl?: string; now?: () => number };

const csp = "default-src 'self' 'unsafe-inline'; connect-src 'self'";
const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
};

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR');
}

export function resolveDocsPath(root: string, urlPath: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\') || /%(?:2e|2f|5c|00)/i.test(decoded)) return null;
  const parts = decoded.split('/');
  if (parts[0] !== '' || parts.slice(1).some((part) => part === '..' || part === '.' || part === '')) return null;
  let within: string;
  if (parts[1] === 'docs' && parts.length > 2) within = parts.slice(2).join('/');
  else if (parts[1] === 'mockups' && parts.length > 3) {
    const feature = parts.slice(2, parts.at(-1) === '' ? undefined : -1);
    within = join('features', ...feature, 'mockups', ...(parts.at(-1) === '' ? [] : [parts.at(-1)!]));
  }
  else return null;
  if (isAbsolute(within)) return null;
  const docs = join(root, '.maestro', 'docs');
  const candidate = resolve(docs, within);
  try {
    const realDocs = realpathSync(docs);
    const realCandidate = realpathSync(candidate);
    const rel = relative(realDocs, realCandidate);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : realCandidate;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

function mockupTitles(ux: string): Map<string, string> {
  const titles = new Map<string, string>();
  let heading = '';
  for (const line of ux.split(/\r?\n/)) {
    const match = line.match(/^\s*#{1,6}\s+(.+)/);
    if (match) heading = match[1]?.trim() ?? '';
    for (const file of line.matchAll(/([\w.-]+\.html)\b/g)) {
      const sameLine = line.replace(file[0], '').replace(/^\s*#+\s*/, '').replace(/\b(?:mockup|file)\s*:\s*/i, '').trim().replace(/[-:–]\s*$/, '').trim();
      titles.set(file[1] ?? '', sameLine || heading || file[1] || '');
    }
  }
  return titles;
}

function featureRefs(root: string): FeatureRef[] {
  return listPrds(root).flatMap(({ prd }) => {
    try {
      const ref = resolveRef(root, prd);
      const doc = parseDoc(ref.prdPath, readFileSync(ref.prdPath, 'utf8'));
      const subfeatures = section(doc, 'Sub-features');
      const table = subfeatures && tableIn(doc, subfeatures);
      const idColumn = table?.header.findIndex((cell) => cell.trim().toLowerCase() === 'id') ?? -1;
      return idColumn < 0 ? [] : (table?.rows ?? []).flatMap(({ cells }) => {
        const id = cells[idColumn]?.trim();
        if (!id || !/^F\d+$/i.test(id)) return [];
        try { return [resolveRef(root, `${prd} ${id}`)]; } catch { return []; }
      });
    } catch { return []; }
  });
}

function featureRouteRef(root: string, featurePath: string): FeatureRef | undefined {
  const normalized = featurePath.replace(/^\/+|\/+$/g, '');
  return featureRefs(root).find((ref) => ref.folder?.replace(/^\.maestro\/docs\/features\//, '') === normalized);
}

function signoffRows(root: string, ref: FeatureRef): SignoffRow[] | null {
  if (!ref.folder) return null;
  const folder = ref.folder.replace(/^\.maestro\/docs\//, '');
  const qaPath = resolveDocsPath(root, `/docs/${folder}/qa-plan.md`);
  if (!qaPath) return null;
  const signoffPath = resolveDocsPath(root, `/docs/${folder}/signoff.md`);
  const qa = parseDoc(qaPath, readFileSync(qaPath, 'utf8'));
  return rebuildSignoff(scenarios(qa), signoffPath ? readSignoff(readFileSync(signoffPath, 'utf8')) : []);
}

function renderSignoffPage(ref: FeatureRef, rows: SignoffRow[], signoffUrl?: string): string {
  const visible = rows.filter((row) => row.userFacing);
  const items = visible.map((row) => `<tr><td>${escapeHtml(row.id)}</td><td>${escapeHtml(row.scenario)}</td><td>${escapeHtml(row.qa)}</td><td><label><input type="radio" name="${escapeHtml(row.id)}" value="Works"${row.user === 'Works' ? ' checked' : ''}> Works</label> <label><input type="radio" name="${escapeHtml(row.id)}" value="Broken"${row.user === 'Broken' ? ' checked' : ''}> Broken</label></td><td><input name="note-${escapeHtml(row.id)}" value="${escapeHtml(row.note)}"></td>${signoffUrl ? `<td><a href="${escapeHtml(signoffUrl)}">Details</a></td>` : ''}</tr>`).join('');
  const linkHeader = signoffUrl ? '<th>Link</th>' : '';
  return page(`Sign-off: ${ref.id} ${ref.title}`, `<h1>Sign-off: ${escapeHtml(ref.id ?? '')} ${escapeHtml(ref.title)}</h1><form id="signoff"><table><thead><tr><th>Id</th><th>Scenario</th><th>QA</th><th>Your verdict</th><th>Note</th>${linkHeader}</tr></thead><tbody>${items}</tbody></table><button type="submit">Save</button></form><p id="result" role="status"></p><script>document.getElementById('signoff').addEventListener('submit', async (event) => { event.preventDefault(); const verdicts = {}; const notes = {}; for (const row of document.querySelectorAll('tbody tr')) { const id = row.cells[0].textContent; const selected = row.querySelector('input[type=radio]:checked'); if (selected) verdicts[id] = selected.value; const note = row.querySelector('input[name^="note-"]'); if (note.value) notes[id] = note.value; } const response = await fetch(location.pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ verdicts, notes }) }); document.getElementById('result').textContent = response.ok ? 'Saved.' : 'Could not save.'; });</script>`);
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
  | { kind: 'doc'; path: string };

function resolveServedPage(root: string, urlPath: string): ServedPage | null {
  const index = urlPath.match(/^\/mockups\/(.+)\/$/);
  if (index) {
    const path = resolveDocsPath(root, `/docs/features/${index[1]}/mockups`);
    return path && statSync(path).isDirectory() ? { kind: 'mockup-index', path, feature: index[1]! } : null;
  }
  if (/^\/mockups\/[^/]+\/.+/.test(urlPath)) {
    const path = resolveDocsPath(root, urlPath);
    if (!path || !statSync(path).isFile()) return null;
    const extension = extname(path).toLowerCase();
    return extension === '.html' || contentTypes[extension] ? { kind: 'mockup', path, extension } : null;
  }
  if (/^\/docs\/.+\.md$/.test(urlPath)) {
    const path = resolveDocsPath(root, urlPath);
    return path && statSync(path).isFile() ? { kind: 'doc', path } : null;
  }
  return null;
}

export function createDocsServer(o: ServerOpts): Server {
  const docs = join(o.root, '.maestro', 'docs');
  const streams = new Set<import('node:http').ServerResponse>();
  let watcher: FSWatcher | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const changedPaths = new Set<string>();
  const server = createServer((req, res) => {
    try {
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      const signoffMatch = urlPath.match(/^\/signoff\/(.+)$/);
      if (req.method === 'POST' && signoffMatch) {
        const address = server.address();
        const expectedOrigin = address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';
        if (req.headers.origin !== expectedOrigin) { res.writeHead(403).end(); req.resume(); return; }
        readRequestJson(req, res, (value) => {
          if (!value || typeof value !== 'object' || !('verdicts' in value) || !value.verdicts || typeof value.verdicts !== 'object' || Array.isArray(value.verdicts)
            || ('notes' in value && (!(value as Record<string, unknown>).notes || typeof (value as Record<string, unknown>).notes !== 'object' || Array.isArray((value as Record<string, unknown>).notes)))) { res.writeHead(400).end(); return; }
          let featureName: string;
          try { featureName = decodeURIComponent(signoffMatch[1]!); } catch { res.writeHead(400).end(); return; }
          const ref = featureRouteRef(o.root, featureName);
          const rows = ref && signoffRows(o.root, ref);
          if (!ref || !rows) { res.writeHead(404).end(); return; }
          const payload = value as Record<string, unknown>;
          const verdicts = payload.verdicts as Record<string, unknown>;
          const notes = (payload.notes ?? {}) as Record<string, unknown>;
          if (Object.values(notes).some((note) => typeof note !== 'string')) { res.writeHead(400).end(); return; }
          try {
            const knownIds = new Set(rows.map((row) => row.id));
            if ([...Object.keys(verdicts), ...Object.keys(notes)].some((id) => !knownIds.has(id))) { res.writeHead(400).end(); return; }
            let updated = rows;
            for (const [id, verdict] of Object.entries(verdicts)) {
              if (typeof verdict !== 'string') { res.writeHead(400).end(); return; }
              updated = setVerdict(updated, id, 'user', verdict);
            }
            updated = updated.map((row) => Object.hasOwn(notes, row.id) ? { ...row, note: notes[row.id] as string } : row);
            const qaPath = resolveDocsPath(o.root, `/docs/${ref.folder!.replace(/^\.maestro\/docs\//, '')}/qa-plan.md`);
            if (!qaPath) { res.writeHead(404).end(); return; }
            const relSignoff = `/docs/${ref.folder!.replace(/^\.maestro\/docs\//, '')}/signoff.md`;
            const resolvedSignoff = resolveDocsPath(o.root, relSignoff);
            const path = resolvedSignoff ?? join(dirname(qaPath), 'signoff.md');
            try { lstatSync(path); if (!resolvedSignoff) { res.writeHead(400).end(); return; } }
            catch (error) { if (!isMissingPath(error)) throw error; }
            writeFileSync(path, renderSignoff(`# Sign-off: ${ref.id} ${ref.title}`, `**Feature:** ${ref.id} ${ref.title}${ref.issue ? ` (#${ref.issue})` : ''}`, updated));
            res.writeHead(204).end();
          } catch { res.writeHead(400).end(); }
        });
        return;
      }
      if (req.method === 'POST' && urlPath === '/feedback') {
        const address = server.address();
        const expectedOrigin = address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';
        if (req.headers.origin !== expectedOrigin) { res.writeHead(403).end(); req.resume(); return; }
        if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') { res.writeHead(400).end(); req.resume(); return; }
        const declaredLength = Number(req.headers['content-length'] ?? 0);
        if (declaredLength > 64 * 1024) { res.writeHead(413).end(); req.resume(); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        let rejected = false;
        req.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 64 * 1024) {
            rejected = true;
            res.writeHead(413).end();
            req.destroy();
          } else chunks.push(chunk);
        });
        req.on('end', () => {
          if (rejected || res.writableEnded) return;
          let value: unknown;
          try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400).end(); return; }
          if (!value || typeof value !== 'object' || !('page' in value) || !('text' in value) || typeof value.page !== 'string' || typeof value.text !== 'string' || value.text.length === 0 || Buffer.byteLength(value.text) > 8 * 1024) { res.writeHead(400).end(); return; }
          const target = resolveServedPage(o.root, value.page);
          if (!target) { res.writeHead(400).end(); return; }
          const record = JSON.stringify({ at: new Date((o.now ?? Date.now)()).toISOString(), page: value.page, text: value.text });
          const folder = target.kind === 'mockup' ? dirname(dirname(target.path)) : dirname(target.path);
          try { appendFileSync(join(folder, 'feedback.jsonl'), record + '\n'); }
          catch { res.writeHead(500).end(); return; }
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
        if (!watcher) {
          watcher = watch(docs, { recursive: true }, (_event, filename) => {
            if (!filename || basename(String(filename)) === 'feedback.jsonl') return;
            const changed = String(filename);
            changedPaths.add((isAbsolute(changed) ? relative(docs, changed) : changed).split(sep).join('/'));
            if (debounce) clearTimeout(debounce);
            debounce = setTimeout(() => {
              for (const path of changedPaths) for (const stream of streams) stream.write(`data: ${path}\n\n`);
              changedPaths.clear();
              debounce = undefined;
            }, 100);
          });
          watcher.on('error', () => { for (const stream of streams) stream.end(); streams.clear(); });
        }
        return;
      }
      if (urlPath === '/__maestro') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, root: o.root }));
        return;
      }
      if (urlPath === '/') {
        const info = featureRoot(o.root, o.env);
        const refs = [...listPrds(o.root).flatMap(({ prd }) => { try { return [resolveRef(o.root, prd)]; } catch { return []; } }), ...featureRefs(o.root)];
        const entries = refs.map((ref) => {
          let stage = 'unknown';
          try { stage = deriveStage(o.root, ref, info.base, o.env).stage; } catch { /* unresolved workflow state is shown as unknown */ }
          const folder = ref.folder;
          const featurePath = folder?.replace(/^\.maestro\/docs\/features\//, '') ?? '';
          const docHref = ref.kind === 'prd' ? `/docs/prd/${basename(ref.prdPath)}` : `/docs/${folder!.replace(/^\.maestro\/docs\//, '')}/architecture.md`;
          const links = [`<a href="${docHref}">Docs</a>`];
          if (ref.kind === 'feature') links.push(`<a href="/mockups/${featurePath.split('/').map(encodeURIComponent).join('/')}/">Mockups</a>`);
          if (ref.kind === 'feature') links.push(`<a href="/signoff/${featurePath.split('/').map(encodeURIComponent).join('/')}">Sign-off</a>`);
          return `<li><strong>${escapeHtml(ref.kind === 'prd' ? ref.title : `${ref.id} ${ref.title}`)}</strong> <span>${escapeHtml(stage)}</span> ${links.join(' · ')}</li>`;
        }).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Maestro docs', `<h1>Maestro docs</h1><ul>${entries}</ul>`));
        return;
      }
      if (req.method === 'GET' && signoffMatch) {
        let featureName: string;
        try { featureName = decodeURIComponent(signoffMatch[1]!); } catch { res.writeHead(404).end(); return; }
        const ref = featureRouteRef(o.root, featureName);
        const rows = ref && signoffRows(o.root, ref);
        if (!ref || !rows) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderSignoffPage(ref, rows, o.signoffUrl));
        return;
      }
      const target = resolveServedPage(o.root, urlPath);
      if (target?.kind === 'mockup-index') {
        const files = readdirSync(target.path, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.html') && resolveServedPage(o.root, `/mockups/${target.feature}/${encodeURIComponent(entry.name)}`)?.kind === 'mockup')
          .map((entry) => entry.name);
        let ux = '';
        const uxPath = resolveDocsPath(o.root, `/docs/features/${target.feature}/ux.md`);
        if (uxPath) ux = readFileSync(uxPath, 'utf8');
        const labels = mockupTitles(ux);
        const links = files.map((file) => `<li><a href="/mockups/${encodeURIComponent(target.feature)}/${encodeURIComponent(file)}">${escapeHtml(labels.get(file) ?? file)}</a></li>`).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
        res.end(overlay(page('Mockups', `<h1>Mockups</h1><ul>${links}</ul>`)));
        return;
      }
      if (target?.kind === 'mockup') {
        if (target.extension === '.html') {
          const body = overlay(readFileSync(target.path, 'utf8'));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
          res.end(body);
        } else {
          const body = readFileSync(target.path);
          res.writeHead(200, { 'Content-Type': contentTypes[target.extension]! });
          res.end(body);
        }
        return;
      }
      if (target?.kind === 'doc') {
        const body = overlay(page(basename(target.path), renderMarkdown(readFileSync(target.path, 'utf8'))));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(body);
        return;
      }
      res.writeHead(404).end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(isMissingPath(error) ? 404 : 500);
      res.end();
    }
  });
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    watcher?.close();
    watcher = undefined;
    if (debounce) clearTimeout(debounce);
    for (const stream of streams) stream.end();
    streams.clear();
    return close(callback);
  }) as Server['close'];
  return server;
}
