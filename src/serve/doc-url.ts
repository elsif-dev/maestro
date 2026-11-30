import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveDocsPath, resolveRunsPath, resolveServedPage, resolveUxFile, signoffData } from './server.ts';
import { resolveRepoDocPath } from './docs-index.ts';
import type { FeatureRef } from '../feature/ref.ts';
import { assertSafeUxDir, uxPaths, validSlug } from '../ux/paths.ts';

export type DocKind = 'prd' | 'architecture' | 'ux' | 'qa-plan' | 'plan' | 'signoff' | 'mockup';

/** Whether `path` (as given, before any resolution) contains a literal `.`/`..` segment. */
function hasDotComponent(path: string): boolean {
  return path.split(/[\\/]+/).some((part) => part === '..' || part === '.');
}

function samePath(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

function isSymlinkPath(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** True when `ref` is a slug with a real, non-symlinked UX review directory — the same check `resolveServedPage`'s `uxIndex` branch applies. */
export function isUxSlug(root: string, ref: string): boolean {
  let slug: string;
  try { slug = validSlug(ref); } catch { return false; }
  try { assertSafeUxDir(root, slug); } catch { return false; }
  const paths = uxPaths(root, slug);
  return existsSync(paths.ux) && !isSymlinkPath(paths.ux);
}

export function repoPathToUrlPath(root: string, filePath: string): string | null {
  if (hasDotComponent(filePath)) return null;
  const abs = isAbsolute(filePath) ? filePath : resolve(root, filePath);
  const docs = join(root, '.maestro', 'docs');
  const rel = relative(docs, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const parts = rel.split(sep);

  if (parts[0] === 'ux' && parts.length >= 3) {
    let slug: string;
    try { slug = validSlug(parts[1]!); } catch { return null; }
    try { assertSafeUxDir(root, slug); } catch { return null; }
    const rest = parts.slice(2);
    if (rest.length === 1 && rest[0] === 'ux.md') {
      const paths = uxPaths(root, slug);
      return !isSymlinkPath(paths.ux) && samePath(paths.ux, abs) ? `/ux/${encodeURIComponent(slug)}/` : null;
    }
    let urlPath: string;
    if (rest[0] === 'mockups' && rest.length > 1) urlPath = `/ux/${encodeURIComponent(slug)}/${rest.slice(1).map(encodeURIComponent).join('/')}`;
    else if (rest[0] === 'reference' && rest.length > 1) urlPath = `/ux/${encodeURIComponent(slug)}/reference/${rest.slice(1).map(encodeURIComponent).join('/')}`;
    else if (rest[0] === 'versions' && rest.length > 2 && /^v\d+$/.test(rest[1]!)) urlPath = `/ux/${encodeURIComponent(slug)}/${rest[1]}/${rest.slice(2).map(encodeURIComponent).join('/')}`;
    else return null;
    const resolved = resolveUxFile(root, urlPath);
    return resolved && resolved.kind === 'ux-file' && samePath(resolved.path, abs) ? urlPath : null;
  }

  if (parts[0] === 'features' && parts.length > 4 && parts[3] === 'mockups' && /^[FT]\d+-/.test(parts[2]!)) {
    const urlPath = `/mockups/${parts.slice(1, 3).map(encodeURIComponent).join('/')}/${parts.slice(4).map(encodeURIComponent).join('/')}`;
    const resolved = resolveServedPage(root, urlPath);
    return resolved?.kind === 'mockup' && samePath(resolved.path, abs) ? urlPath : null;
  }

  const urlPath = `/docs/${parts.map(encodeURIComponent).join('/')}`;
  const resolved = resolveServedPage(root, urlPath);
  return resolved?.kind === 'doc' && samePath(resolved.path, abs) ? urlPath : null;
}

export function repoDocPathToUrlPath(root: string, docsPaths: string[], filePath: string): string | null {
  const within = isAbsolute(filePath) ? relative(root, filePath).split(sep).join('/') : filePath;
  if (within === '' || within === '..' || within.startsWith('../') || isAbsolute(within) || hasDotComponent(within)) return null;
  if (!resolveRepoDocPath(root, docsPaths, within)) return null;
  return `/docs-repo/${within.split('/').map(encodeURIComponent).join('/')}`;
}

export function runsPathToUrlPath(main: string, filePath: string): string | null {
  if (hasDotComponent(filePath)) return null;
  const abs = isAbsolute(filePath) ? filePath : resolve(main, filePath);
  const runsRoot = join(main, '.maestro', 'runs');
  const rel = relative(runsRoot, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts.length !== 2) return null;
  const [sub, name] = parts as [string, string];
  if (sub !== 'ideas' && sub !== 'issues') return null;
  const urlPath = `/runs/${sub}/${encodeURIComponent(name)}`;
  const resolved = resolveRunsPath(main, urlPath);
  return resolved && samePath(resolved, abs) ? urlPath : null;
}

export function resolvePathToUrlPath(root: string, main: string, docsPaths: string[], filePath: string): string | null {
  return repoPathToUrlPath(root, filePath) ?? runsPathToUrlPath(main, filePath) ?? repoDocPathToUrlPath(root, docsPaths, filePath);
}

/**
 * Maps a `ref`/`kind` pair to the URL path the docs server actually serves, or `null` if it
 * doesn't. For every kind except a UX slug and a UX-slug `'mockup'`, `ref` must be an already-resolved
 * `FeatureRef` (from `refFor`, see `src/feature/surface.ts`) — this function does no ref resolution
 * of its own, since the sync `resolveRef` it used to call can't resolve task/issue refs or a key.
 */
export function refToUrlPath(
  root: string,
  ref: FeatureRef | string,
  kind: DocKind,
  extra?: { file?: string; version?: 'current' | `v${number}` | 'reference' },
): string | null {
  if (kind === 'ux') {
    if (typeof ref === 'string') return isUxSlug(root, ref) ? `/ux/${encodeURIComponent(validSlug(ref))}/` : null;
    if (ref.kind !== 'feature' || !ref.folder) return null;
    const featurePath = ref.folder.replace(/^\.maestro\/docs\/features\//, '');
    const urlPath = `/mockups/${featurePath.split('/').map(encodeURIComponent).join('/')}/`;
    return resolveServedPage(root, urlPath)?.kind === 'mockup-index' ? urlPath : null;
  }

  if (kind === 'mockup') {
    if (!extra?.file) return null;
    if (typeof ref === 'string') {
      if (!isUxSlug(root, ref)) return null;
      const slug = validSlug(ref);
      const version = extra.version;
      const urlPath = !version || version === 'current'
        ? `/ux/${encodeURIComponent(slug)}/${extra.file}`
        : version === 'reference'
        ? `/ux/${encodeURIComponent(slug)}/reference/${extra.file}`
        : `/ux/${encodeURIComponent(slug)}/${version}/${extra.file}`;
      return resolveUxFile(root, urlPath)?.kind === 'ux-file' ? urlPath : null;
    }
    if (ref.kind !== 'feature' || !ref.folder) return null;
    const featurePath = ref.folder.replace(/^\.maestro\/docs\/features\//, '');
    const urlPath = `/mockups/${featurePath}/${extra.file}`;
    return resolveServedPage(root, urlPath)?.kind === 'mockup' ? urlPath : null;
  }

  if (typeof ref === 'string') return null;

  if (kind === 'prd' || kind === 'architecture' || kind === 'qa-plan' || kind === 'plan') {
    const urlPath = kind === 'prd'
      ? `/docs/prd/${basename(ref.prdPath)}`
      : ref.folder ? `/docs/${ref.folder.replace(/^\.maestro\/docs\//, '')}/${kind}.md` : null;
    if (!urlPath) return null;
    return resolveDocsPath(root, urlPath) ? urlPath : null;
  }

  if (kind === 'signoff') {
    if (ref.kind !== 'feature' || !ref.folder) return null;
    const featurePath = ref.folder.replace(/^\.maestro\/docs\/features\//, '');
    return signoffData(root, featurePath) ? `/signoff/${featurePath}` : null;
  }

  return null;
}
