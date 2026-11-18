import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ClassificationError, checkHistoricalDoc, type SnapshotReader } from './check.ts';
import { parseDoc, type DocType } from './doc.ts';
import { approvalMessage } from './stages.ts';

export { ClassificationError };

/** Injectable git boundary for historical scans, separate from the approval helpers below. */
export type GitHistory = {
  log(root: string, relPath: string, env: Record<string, string>): Array<{ sha: string; at: number }>;
  show(root: string, sha: string, relPath: string, env: Record<string, string>): string | null;
};

export type HistoryCommit = { sha: string; at: number; text: string; read: SnapshotReader };

function gitFailure(operation: string, result: { error?: Error; status: number | null; stderr?: string | Buffer }): never {
  const detail = result.error?.message ?? result.stderr?.toString().trim() ?? String(result.status);
  throw new ClassificationError(`git ${operation} failed: ${detail}`);
}

function requireFullHistory(root: string, env: Record<string, string>): void {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--is-shallow-repository'], {
    encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) gitFailure('rev-parse --is-shallow-repository', result);
  if (result.stdout.trim() === 'true')
    throw new ClassificationError('shallow clone: full history required; run git fetch --unshallow');
}

export const gitHistory: GitHistory = {
  log(root, relPath, env) {
    const result = spawnSync('git', ['-C', root, 'log', '--format=%H%x00%ct', '--topo-order', '--reverse', '--', relPath], { encoding: 'utf8', env });
    if (result.error || result.status !== 0) gitFailure('log', result);
    return result.stdout.split('\n').filter(Boolean).flatMap((line) => {
      const [sha, seconds] = line.split('\0');
      return sha && seconds && /^\d+$/.test(seconds) ? [{ sha, at: Number(seconds) * 1000 }] : [];
    });
  },
  show(root, sha, relPath, env) {
    const commit = spawnSync('git', ['-C', root, 'cat-file', '-e', `${sha}^{commit}`], { env });
    if (commit.error || commit.status !== 0) gitFailure('cat-file', commit);
    const result = spawnSync('git', ['-C', root, 'show', `${sha}:${relPath}`], { encoding: 'utf8', env });
    if (result.error) gitFailure('show', result);
    if (result.status === 0) return result.stdout;
    const listed = spawnSync('git', ['-C', root, 'ls-tree', '-r', '--name-only', sha, '--', relPath], { encoding: 'utf8', env });
    if (listed.error || listed.status !== 0) gitFailure('ls-tree', listed);
    if (!listed.stdout.trim()) return null;
    throw new ClassificationError(`git object unavailable: ${sha}:${relPath}`);
  },
};

function historyPath(relPath: string): string {
  const normalized = posix.normalize(relPath.replaceAll('\\', '/'));
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized === '..' || normalized.startsWith('../')) {
    throw new ClassificationError(`invalid history path ${relPath}`);
  }
  return normalized;
}

function* historyCommitStream(root: string, relPath: string, env: Record<string, string>, git: GitHistory): Generator<HistoryCommit> {
  requireFullHistory(root, env);
  const path = historyPath(relPath);
  for (const { sha, at } of git.log(root, path, env)) {
    const text = git.show(root, sha, path, env);
    if (text === null) continue;
    yield { sha, at, text, read: (other) => git.show(root, sha, historyPath(other), env) };
  }
}

/**
 * Reachable commits touching a path in ancestry order, each with its committed bytes and a
 * reader bound to that commit. A failed scan throws; a path with no history returns [].
 */
export function historyCommits(root: string, relPath: string, env: Record<string, string>, git: GitHistory = gitHistory): HistoryCommit[] {
  return [...historyCommitStream(root, relPath, env, git)];
}

/**
 * Committer time of the first valid Draft snapshot in ancestry order, or null when no such
 * evidence exists. Later commits are not read, so a nonmonotonic committer clock cannot move
 * readiness backward.
 */
export function earliestReadyCommit(root: string, relPath: string, env: Record<string, string>, roles: string[], git: GitHistory = gitHistory): number | null {
  for (const commit of historyCommitStream(root, relPath, env, git)) {
    if (parseDoc(relPath, commit.text).status !== 'Draft') continue;
    if (checkHistoricalDoc(relPath, commit.text, commit.read, roles).length > 0) continue;
    return commit.at;
  }
  return null;
}

// Not path-limited: re-approving already committed content leaves an empty marker commit.
export function approvalCommit(root: string, relPath: string, type: DocType, key: string, env: Record<string, string>): string | null {
  const message = approvalMessage(type, key);
  const commits = execFileSync('git', ['-C', root, 'log', '--format=%H%x00%s', '--fixed-strings', `--grep=${message}`], { encoding: 'utf8', env });
  for (const line of commits.split('\n')) {
    const separator = line.indexOf('\0');
    if (separator >= 0 && line.slice(separator + 1) === message) return line.slice(0, separator);
  }
  return null;
}

export function changedSinceApproval(root: string, relPath: string, type: DocType, key: string, env: Record<string, string>): boolean {
  const doc = parseDoc(relPath, readFileSync(join(root, relPath), 'utf8'));
  if (doc.status !== 'Approved') return false;
  const sha = approvalCommit(root, relPath, type, key, env);
  if (!sha) return true;
  const result = spawnSync('git', ['-C', root, 'diff', '--quiet', sha, '--', relPath], { env });
  if (result.error) throw result.error;
  if (result.status === 0) return false;
  if (result.status === 1) return true;
  throw new Error(`git diff failed: ${result.stderr?.toString().trim() || result.status}`);
}

export function taskCommits(root: string, base: string, env: Record<string, string>): Set<number> {
  const subjects = execFileSync('git', ['-C', root, 'log', '--format=%s', `${base}..HEAD`], { encoding: 'utf8', env });
  const tasks = new Set<number>();
  for (const subject of subjects.split('\n')) {
    for (const match of subject.matchAll(/\bplan task (\d+)\b/gi)) tasks.add(Number(match[1]));
  }
  return tasks;
}
