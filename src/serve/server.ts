import { createServer, type Server } from 'node:http';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { renderMarkdown } from './markdown.ts';
import { overlay } from './overlay.ts';
import { escapeHtml, page } from './page.ts';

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
  else if (parts[1] === 'mockups' && parts.length > 3) within = join('features', parts[2] ?? '', 'mockups', ...parts.slice(3));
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

export function createDocsServer(o: ServerOpts): Server {
  return createServer((req, res) => {
    try {
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      if (req.method !== 'GET') { res.writeHead(404).end(); return; }
      if (urlPath === '/__maestro') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, root: o.root }));
        return;
      }
      const index = urlPath.match(/^\/mockups\/([^/]+)\/$/);
      if (index) {
        const featureDir = resolveDocsPath(o.root, `/docs/features/${index[1]}/mockups`);
        if (!featureDir || !statSync(featureDir).isDirectory()) { res.writeHead(404).end(); return; }
        const files = readdirSync(featureDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.html') && resolveDocsPath(o.root, `/mockups/${index[1]}/${encodeURIComponent(entry.name)}`))
          .map((entry) => entry.name);
        let ux = '';
        const uxPath = resolveDocsPath(o.root, `/docs/features/${index[1]}/ux.md`);
        if (uxPath) ux = readFileSync(uxPath, 'utf8');
        const labels = mockupTitles(ux);
        const links = files.map((file) => `<li><a href="/mockups/${encodeURIComponent(index[1] ?? '')}/${encodeURIComponent(file)}">${escapeHtml(labels.get(file) ?? file)}</a></li>`).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
        res.end(overlay(page('Mockups', `<h1>Mockups</h1><ul>${links}</ul>`)));
        return;
      }
      if (/^\/mockups\/[^/]+\/.+/.test(urlPath)) {
        const path = resolveDocsPath(o.root, urlPath);
        if (!path || !statSync(path).isFile()) { res.writeHead(404).end(); return; }
        const extension = extname(path).toLowerCase();
        if (extension === '.html') {
          const body = overlay(readFileSync(path, 'utf8'));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
          res.end(body);
        } else if (contentTypes[extension]) {
          const body = readFileSync(path);
          res.writeHead(200, { 'Content-Type': contentTypes[extension] });
          res.end(body);
        } else res.writeHead(404).end();
        return;
      }
      if (/^\/docs\/.+\.md$/.test(urlPath)) {
        const path = resolveDocsPath(o.root, urlPath);
        if (!path || !statSync(path).isFile()) { res.writeHead(404).end(); return; }
        const body = overlay(page(basename(path), renderMarkdown(readFileSync(path, 'utf8'))));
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
}
