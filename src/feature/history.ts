import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDoc, type DocType } from './doc.ts';
import { approvalMessage } from './stages.ts';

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
