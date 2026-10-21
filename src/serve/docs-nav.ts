import { posix } from 'node:path';

export type DocsBase = 'docs' | 'docs-repo';
export type Crumb = { label: string; url: string | null };
export type SiblingEntry = { name: string; url: string; current: boolean };

function dirOf(relPath: string): string {
  const index = relPath.lastIndexOf('/');
  return index === -1 ? '' : relPath.slice(0, index);
}

function nameOf(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1);
}

export function docUrl(base: DocsBase, relPath: string): string {
  return `/${base}/${relPath.split('/').map(encodeURIComponent).join('/')}`;
}

export function breadcrumb(base: DocsBase, relPath: string): Crumb[] {
  const crumbs: Crumb[] = [{ label: 'Docs index', url: '/docs/' }];
  const segments = relPath.split('/');
  if (base === 'docs-repo') {
    crumbs.push({ label: 'Repo docs', url: '/docs/' });
  } else if (segments[0] === 'prd') {
    crumbs.push({ label: 'PRDs', url: null });
  } else if (segments[0] === 'features' && segments.length >= 3) {
    crumbs.push({ label: 'Features', url: null });
    crumbs.push({ label: segments.slice(1, -1).join('/'), url: null });
  } else if (segments[0] === 'ux' && segments.length >= 2) {
    crumbs.push({ label: 'UX reviews', url: null });
    crumbs.push({ label: segments[1]!, url: `/ux/${encodeURIComponent(segments[1]!)}/` });
  } else {
    crumbs.push({ label: 'Other', url: null });
  }
  crumbs.push({ label: nameOf(relPath), url: null });
  return crumbs;
}

export function siblings(base: DocsBase, allRelPaths: string[], relPath: string): SiblingEntry[] {
  const dir = dirOf(relPath);
  return allRelPaths.filter((candidate) => dirOf(candidate) === dir).sort()
    .map((candidate) => ({ name: nameOf(candidate), url: docUrl(base, candidate), current: candidate === relPath }));
}

/**
 * Resolves a markdown link's relative target against the doc's own
 * directory (posix-relative to its root — `.maestro/docs` or a repo root),
 * returning the resolved root-relative path (with any `?query#fragment`
 * kept, unencoded, after it) or `null` if it would escape the root. When
 * `allowedRoots` is given (the repo-doc roots for `/docs-repo/`), the
 * resolved path must additionally fall under one of them, or inside
 * `.maestro/docs` — otherwise this still returns `null` even though the
 * link stays within the repo. The caller prefixes a non-null result with
 * `/docs/` or `/docs-repo/`; this function knows nothing about that prefix.
 */
export function resolveRelativeLink(dir: string, href: string, allowedRoots?: string[]): string | null {
  const hashIndex = href.indexOf('#');
  const beforeHash = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : href.slice(hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  const pathPart = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : beforeHash.slice(queryIndex);
  if (pathPart === '') return null;
  const joined = dir ? `${dir}/${pathPart}` : pathPart;
  const resolved = posix.normalize(joined);
  if (resolved === '.' || resolved === '..' || resolved.startsWith('../') || posix.isAbsolute(resolved)) return null;
  if (allowedRoots && !allowedRoots.some((root) => resolved === root || resolved.startsWith(`${root}/`))) return null;
  return `${resolved.split('/').map(encodeURIComponent).join('/')}${query}${fragment}`;
}
