import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const RENDERABLE_EXTENSIONS = new Set(['.html', '.htm', '.txt', '.ansi']);
const DIGEST_VERSION = Buffer.from('maestro-renderables-v1\0', 'utf8');

export type RenderableFile = { path: string; sha256: string };
export type RenderableHashes = { files: RenderableFile[]; digest: string };
export type IndexFinding = { path: string; line: number; message: string };

function isRenderable(path: string): boolean {
  const extension = path.slice(path.lastIndexOf('.'));
  return RENDERABLE_EXTENSIONS.has(extension);
}

function walk(directory: string, root: string, strict: boolean, files: string[]): void {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (!strict && error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) return;
    throw error;
  }
  for (const entry of entries) {
    const absolute = join(directory, entry.name);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      if (strict) throw new Error(`refusing symlink in renderables: ${absolute}`);
      continue;
    }
    if (stat.isDirectory()) walk(absolute, root, strict, files);
    else if (stat.isFile()) {
      const path = relative(root, absolute).split(sep).join('/');
      if (isRenderable(path)) files.push(path);
    }
  }
}

/** Return lowercase-extension renderables in sorted, mockups-relative POSIX form. */
export function listRenderables(mockupsDir: string): string[] {
  let rootStat;
  try { rootStat = lstatSync(mockupsDir); }
  catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) return [];
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const files: string[] = [];
  walk(mockupsDir, mockupsDir, false, files);
  return files.sort();
}

function aggregateDigest(files: RenderableFile[]): string {
  const hash = createHash('sha256');
  hash.update(DIGEST_VERSION);
  for (const file of files) {
    const path = Buffer.from(file.path, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(path.length);
    hash.update(length);
    hash.update(path);
    hash.update(Buffer.from(file.sha256, 'hex'));
  }
  return hash.digest('hex');
}

/** SHA-256 of a file's bytes, read in fixed chunks so a large mockup is never buffered whole (#388). */
function hashFile(path: string): string {
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(64 * 1024);
  const fd = openSync(path, 'r');
  try {
    for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) hash.update(chunk.subarray(0, read));
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

/** Hash exact file bytes; a missing root is zero renderables, unsafe or unreadable trees fail closed. */
export function hashRenderables(mockupsDir: string): RenderableHashes {
  let rootStat;
  try { rootStat = lstatSync(mockupsDir); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { files: [], digest: aggregateDigest([]) };
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`unsafe mockups directory: ${mockupsDir}`);
  const paths: string[] = [];
  walk(mockupsDir, mockupsDir, true, paths);
  paths.sort();
  const files = paths.map((path) => ({
    path,
    sha256: hashFile(join(mockupsDir, ...path.split('/'))),
  }));
  return { files, digest: aggregateDigest(files) };
}

function symlinkedComponent(root: string, parts: string[]): boolean {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) return true; }
    catch (error) {
      if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) return false;
      throw error;
    }
  }
  return false;
}

/** Compare two per-file records and return sorted, user-facing mockups paths. */
export function diffRenderables(recorded: RenderableFile[], current: RenderableFile[]): { added: string[]; changed: string[]; removed: string[] } {
  const before = new Map(recorded.map((file) => [file.path, file.sha256]));
  const after = new Map(current.map((file) => [file.path, file.sha256]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [path, digest] of after) {
    const prior = before.get(path);
    if (prior === undefined) added.push(`mockups/${path}`);
    else if (prior !== digest) changed.push(`mockups/${path}`);
  }
  for (const path of before.keys()) if (!after.has(path)) removed.push(`mockups/${path}`);
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

/** Validate each mockups reference in the supplied index without following symlinks. */
export function validateIndexRefs(mockupsDir: string, index: string): IndexFinding[] {
  const findings: IndexFinding[] = [];
  let rootIsSymlink = false;
  try { rootIsSymlink = lstatSync(mockupsDir).isSymbolicLink(); }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code)))) throw error;
  }
  const lines = index.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const match of line.matchAll(/`?(mockups\/[^\s`),;]+)`?/g)) {
      const path = match[1]!;
      const relativePath = path.slice('mockups/'.length);
      const parts = relativePath.split('/');
      let message: string | undefined;
      if (!relativePath || relativePath.includes('\\') || isAbsolute(relativePath) || parts.some((part) => part === '' || part === '.' || part === '..')) {
        message = `invalid mockup path: ${path}`;
      } else if (!isRenderable(relativePath)) {
        message = `mockup is not renderable: ${path}`;
      } else if (rootIsSymlink || symlinkedComponent(mockupsDir, parts)) {
        message = `mockup is a symlink: ${path}`;
      } else {
        try {
          const stat = lstatSync(join(mockupsDir, ...parts));
          if (!stat.isFile()) message = `mockup is not a regular file: ${path}`;
        } catch (error) {
          if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) message = `mockup does not exist: ${path}`;
          else throw error;
        }
      }
      if (message) findings.push({ path, line: i + 1, message });
    }
  }
  return findings;
}
