import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseDoc, type Doc } from '../feature/doc.ts';

export type DocRow = { relPath: string; title: string; status: string | null; issues: string[] };
export type FeatureGroup = { feature: string; docs: DocRow[] };
export type UxGroup = { slug: string; docs: DocRow[] };
export type DocsIndex = { prds: DocRow[]; features: FeatureGroup[]; ux: UxGroup[]; other: DocRow[]; all: string[] };
export type RepoDocRow = DocRow & { historical: boolean };

const FEATURE_DOC_ORDER = ['architecture.md', 'qa-plan.md', 'signoff.md', 'ux.md'];

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR' || (error as NodeJS.ErrnoException).code === 'EISDIR');
}

function nameOf(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1);
}

/** Lists every `*.md` under `base`, posix-relative to it. Dotfiles, dot-directories and any symlinked entry (file or directory) are skipped outright, so a symlink is never followed. */
function walk(base: string, dir: string, out: string[]): void {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) { walk(base, full, out); continue; }
    if (entry.isFile() && entry.name.endsWith('.md')) out.push(relative(base, full).split(sep).join('/'));
  }
}

function issueRefs(doc: Doc): string[] {
  const refs = new Set<string>();
  for (const field of Object.values(doc.fields)) for (const match of field.value.matchAll(/#(\d+)/g)) refs.add(`#${match[1]}`);
  return [...refs];
}

function readRow(root: string, relPath: string): DocRow {
  const path = join(root, ...relPath.split('/'));
  const doc = parseDoc(path, readFileSync(path, 'utf8'));
  return { relPath, title: doc.title ?? nameOf(relPath), status: doc.status, issues: issueRefs(doc) };
}

function orderDocs(docs: DocRow[]): DocRow[] {
  return docs.slice().sort((a, b) => {
    const ia = FEATURE_DOC_ORDER.indexOf(nameOf(a.relPath));
    const ib = FEATURE_DOC_ORDER.indexOf(nameOf(b.relPath));
    if (ia !== -1 || ib !== -1) return (ia === -1 ? FEATURE_DOC_ORDER.length : ia) - (ib === -1 ? FEATURE_DOC_ORDER.length : ib);
    return nameOf(a.relPath).localeCompare(nameOf(b.relPath));
  });
}

/** Whether every component from `root` down through `.maestro/docs` is symlink-free — consistent with `assertSafeUxDir`'s walk, so a symlinked `.maestro` or `.maestro/docs` can't redirect the whole index (or a doc route) out of the worktree. */
function docsRootIsSafe(root: string): boolean {
  let current = root;
  for (const part of ['.maestro', 'docs']) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) return false; }
    catch (error) { if (isMissingPath(error)) return false; throw error; }
  }
  return true;
}

const EMPTY_DOCS_INDEX: DocsIndex = { prds: [], features: [], ux: [], other: [], all: [] };

/** Every `*.md` path under `.maestro/docs`, posix-relative and sorted, without reading any file (#388): doc pages need only the paths for sibling navigation. */
export function listDocPaths(root: string): string[] {
  if (!docsRootIsSafe(root)) return [];
  const docsRoot = join(root, '.maestro', 'docs');
  const all: string[] = [];
  walk(docsRoot, docsRoot, all);
  return all.sort();
}

export function buildDocsIndex(root: string): DocsIndex {
  if (!docsRootIsSafe(root)) return EMPTY_DOCS_INDEX;
  const docsRoot = join(root, '.maestro', 'docs');
  const all: string[] = [];
  walk(docsRoot, docsRoot, all);
  all.sort();
  const prds: DocRow[] = [];
  const featureMap = new Map<string, DocRow[]>();
  const uxMap = new Map<string, DocRow[]>();
  const other: DocRow[] = [];
  for (const relPath of all) {
    const parts = relPath.split('/');
    if (parts[0] === 'prd') { prds.push(readRow(docsRoot, relPath)); continue; }
    if (parts[0] === 'features' && parts.length >= 4) {
      const feature = parts.slice(1, -1).join('/');
      const list = featureMap.get(feature) ?? [];
      list.push(readRow(docsRoot, relPath));
      featureMap.set(feature, list);
      continue;
    }
    if (parts[0] === 'ux' && parts.length >= 2) {
      const slug = parts[1]!;
      const list = uxMap.get(slug) ?? [];
      list.push(readRow(docsRoot, relPath));
      uxMap.set(slug, list);
      continue;
    }
    other.push(readRow(docsRoot, relPath));
  }
  return {
    prds,
    features: [...featureMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([feature, docs]) => ({ feature, docs: orderDocs(docs) })),
    ux: [...uxMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([slug, docs]) => ({ slug, docs: orderDocs(docs) })),
    other,
    all,
  };
}

function hasUnsafeComponent(parts: string[]): boolean {
  return parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..' || part.startsWith('.'));
}

/**
 * The `<dir>` of every `docsPaths` entry of the plain form `<dir>/**`,
 * excluding `.maestro/docs` (already served under `/docs`). An entry with
 * any other wildcard (e.g. `**\/*.md`) doesn't count, and neither does one
 * whose `<dir>` is absolute or has a `.`/`..`/empty/dot-prefixed component —
 * this is purely syntactic; `safeRepoDocsRoots` additionally checks the
 * filesystem.
 */
export function repoDocsRoots(docsPaths: string[]): string[] {
  const dirs: string[] = [];
  for (const entry of docsPaths) {
    const match = entry.match(/^([^*]+)\/\*\*$/);
    if (!match) continue;
    const dir = match[1]!.replace(/\/+$/, '');
    if (dir === '.maestro/docs' || dir.startsWith('/') || hasUnsafeComponent(dir.split('/'))) continue;
    dirs.push(dir);
  }
  return dirs;
}

/** Whether every component of `dir`, walked from `repoRoot` with `lstat`, is symlink-free, and `dir`'s realpath is still contained in `repoRoot`'s. */
function rootIsSafe(repoRoot: string, dir: string): boolean {
  let current = repoRoot;
  for (const part of dir.split('/')) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) return false; }
    catch (error) { if (isMissingPath(error)) return false; throw error; }
  }
  try {
    const realRoot = realpathSync(repoRoot);
    const realCandidate = realpathSync(current);
    const rel = relative(realRoot, realCandidate);
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

/** `repoDocsRoots` filtered to roots that are also safe on disk right now (no symlink component, realpath contained in `repoRoot`). Shared by `scanRepoDocs` and `resolveRepoDocPath` so both apply the same root guard. */
export function safeRepoDocsRoots(repoRoot: string, docsPaths: string[]): string[] {
  return repoDocsRoots(docsPaths).filter((dir) => rootIsSafe(repoRoot, dir));
}

/** Every `*.md` path under the safe repo-doc roots, repo-relative, deduplicated and sorted, without reading any file (#388). */
export function listRepoDocPaths(repoRoot: string, docsPaths: string[]): string[] {
  const seen = new Set<string>();
  for (const dir of safeRepoDocsRoots(repoRoot, docsPaths)) {
    const abs = join(repoRoot, ...dir.split('/'));
    const found: string[] = [];
    walk(abs, abs, found);
    for (const rel of found) seen.add(`${dir}/${rel}`);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

export function scanRepoDocs(repoRoot: string, docsPaths: string[]): RepoDocRow[] {
  return listRepoDocPaths(repoRoot, docsPaths)
    .map((relPath) => ({ ...readRow(repoRoot, relPath), historical: relPath.startsWith('docs/superpowers/') }));
}

/**
 * Resolves `within` (a decoded-or-not, `/`-joined path like `docs/guide.md`)
 * to an absolute path, but only when it falls under one of `docsPaths`'
 * repo-doc roots, ends in `.md`, has no dotfile/dot-dir component, and no
 * component anywhere from `repoRoot` down is a symlink — mirroring the
 * guards `resolveDocsPath` applies to `.maestro/docs`.
 */
export function resolveRepoDocPath(repoRoot: string, docsPaths: string[], within: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(within); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\') || /%(?:2e|2f|5c|00)/i.test(within)) return null;
  if (!decoded.endsWith('.md')) return null;
  const parts = decoded.split('/');
  if (hasUnsafeComponent(parts)) return null;
  const dirs = safeRepoDocsRoots(repoRoot, docsPaths);
  if (!dirs.some((dir) => decoded === dir || decoded.startsWith(`${dir}/`))) return null;

  let current = repoRoot;
  for (const part of parts) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) return null; }
    catch (error) { if (isMissingPath(error)) return null; throw error; }
  }
  try {
    const realRoot = realpathSync(repoRoot);
    const realCandidate = realpathSync(current);
    const rel = relative(realRoot, realCandidate);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
  return current;
}
