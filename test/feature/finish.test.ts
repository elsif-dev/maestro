import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { main as cli } from '../../src/cli/main.ts';
import { finishFeature, finishDeps } from '../../src/feature/finish.ts';
import { approvalMessage } from '../../src/feature/stages.ts';
import { namedWorktreePath } from '../../src/worktree/manage.ts';
import { commitInit, makeProject } from '../helpers/project.ts';

const prdPath = '.maestro/docs/prd/2026-10-20-demo.md';
const folder = '.maestro/docs/features/demo/F3-workflow';
const branch = 'feat/demo-f3-workflow';
const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
function git(root: string, ...args: string[]) { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...env } }).trim(); }
function write(root: string, path: string, text: string) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); }
function commit(root: string, message: string) { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); }
function setup(kind: 'feature' | 'prd' = 'feature') {
  const p = makeProject();
  write(p.root, '.gitignore', '.maestro/worktrees/\n.maestro/*.db*\n');
  write(p.root, '.maestro/docs/prd/2026-10-20-demo.notes.md', '# Notes\n');
  write(p.root, prdPath, '# Demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F3 | Workflow | E1 | users | | #42 |\n\n### F3. Workflow\n');
  commitInit(p.root);
  const name = kind === 'prd' ? 'prd/demo' : branch;
  const path = namedWorktreePath(p.root, name);
  git(p.root, 'worktree', 'add', '-b', name, path);
  if (kind === 'feature') {
    const key = 'demo/F3-workflow';
    for (const [file, body] of [
      ['architecture', '# Architecture\n**Status:** Approved\n**User-visible:** no\n'],
      ['qa-plan', '# QA\n**Status:** Approved\n'],
      ['plan', '# Plan\n**Status:** Approved\n'],
    ]) { write(path, `${folder}/${file}.md`, body); commit(path, approvalMessage(file as 'architecture' | 'qa-plan' | 'plan', key)); }
    write(path, `${folder}/signoff.md`, '# Sign-off\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Works | automated | n | Pass | | |\n');
    commit(path, 'signoff');
  } else {
    write(path, prdPath, readFileSync(join(path, prdPath), 'utf8') + '\nReady.\n');
    commit(path, approvalMessage('prd', 'demo'));
  }
  return { p, path, name, ctx: () => p.ctx({ env: { ...p.ctx().env, ...env } }) };
}

test('finish merges with two parents, stops serving, removes worktree, then calls hook', async () => {
  const f = setup(); const calls: string[] = [];
  f.p.store.ports.insert([{ branch, service: 'web', port: 24567 }], Date.now());
  assert.equal(f.p.store.ports.list(branch).length, 1);
  const stop = finishDeps.stopServe, remove = finishDeps.removeNamedWorktree;
  finishDeps.stopServe = async (...args) => { calls.push('stop'); return stop(...args); };
  finishDeps.removeNamedWorktree = async (...args) => { calls.push('remove'); return remove(...args); };
  try {
    const out = await finishFeature(f.ctx(), { cwd: f.path, hooks: { onMerged: async (_ref, sha) => { calls.push('hook'); assert.equal(sha, git(f.p.root, 'rev-parse', 'HEAD')); return null; } } });
    assert.equal(out.into, git(f.p.root, 'branch', '--show-current'));
    assert.equal(out.merge, git(f.p.root, 'rev-parse', 'HEAD'));
    assert.equal(git(f.p.root, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3);
    assert.equal(git(f.p.root, 'log', '-1', '--format=%s'), `Merge ${branch}: Workflow`);
    assert.equal(out.removed, true); assert.equal(existsSync(f.path), false);
    assert.deepEqual(f.p.store.ports.list(branch), []);
    assert.deepEqual(calls, ['stop', 'remove', 'hook']);
  } finally { finishDeps.stopServe = stop; finishDeps.removeNamedWorktree = remove; f.p.store.close(); }
});

test('finish merges when main has moved on without a conflict', async () => {
  const f = setup(); try {
    write(f.p.root, 'main-only.txt', 'main\n'); commit(f.p.root, 'main moved');
    const oldMain = git(f.p.root, 'rev-parse', 'HEAD');
    const out = await finishFeature(f.ctx(), { cwd: f.path });
    assert.equal(git(f.p.root, 'rev-parse', 'HEAD^1'), oldMain);
    assert.equal(out.removed, true);
  } finally { f.p.store.close(); }
});

test('finish accepts an unchanged legacy approved UX document without gateEvents', async () => {
  const f = setup();
  try {
    write(f.path, `${folder}/architecture.md`, '# Architecture\n**Status:** Approved\n**User-visible:** yes\n');
    commit(f.path, approvalMessage('architecture', 'demo/F3-workflow'));
    write(f.path, `${folder}/ux.md`, '# UX\n**Status:** Approved\n');
    commit(f.path, approvalMessage('ux', 'demo/F3-workflow'));
    const out = await finishFeature(f.ctx(), { cwd: f.path });
    assert.equal(out.removed, true);
  } finally { f.p.store.close(); }
});

test('conflict aborts merge and leaves main HEAD and tree unchanged', async () => {
  const f = setup(); try {
    write(f.path, 'collision.txt', 'branch\n'); commit(f.path, 'branch change');
    write(f.p.root, 'collision.txt', 'main\n'); commit(f.p.root, 'main change');
    const head = git(f.p.root, 'rev-parse', 'HEAD');
    await assert.rejects(finishFeature(f.ctx(), { cwd: f.path }), /merge conflicts with main; merge main into/);
    assert.equal(git(f.p.root, 'rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(join(f.p.root, 'collision.txt'), 'utf8'), 'main\n');
    assert.equal(git(f.p.root, 'status', '--porcelain'), '');
  } finally { f.p.store.close(); }
});

test('non-conflict merge failure aborts and reports git stderr', async () => {
  const f = setup(); try {
    const hook = join(f.p.root, '.git/hooks/pre-merge-commit');
    writeFileSync(hook, '#!/bin/sh\necho merge hook refused >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const head = git(f.p.root, 'rev-parse', 'HEAD');
    await assert.rejects(finishFeature(f.ctx(), { cwd: f.path }), /merge failed: merge hook refused/);
    assert.equal(git(f.p.root, 'rev-parse', 'HEAD'), head);
    assert.equal(git(f.p.root, 'status', '--porcelain'), '');
    assert.equal(existsSync(join(f.p.root, '.git/MERGE_HEAD')), false);
    assert.equal(existsSync(f.path), true);
  } finally { f.p.store.close(); }
});

test('stage, worktree dirty and main dirty gates refuse before merge', async () => {
  const f = setup(); try {
    write(f.path, `${folder}/signoff.md`, '# Sign-off\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Works | automated | n | Fail | | |\n'); commit(f.path, 'incomplete signoff');
    await assert.rejects(finishFeature(f.ctx(), { cwd: f.path }), /stage is verify:/);
    write(f.path, `${folder}/signoff.md`, '# Sign-off\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Works | automated | n | Pass | | |\n'); commit(f.path, 'restore signoff');
    write(f.path, 'dirty.txt', 'dirty');
    await assert.rejects(finishFeature(f.ctx(), { cwd: f.path }), /commit or discard changes first: dirty.txt/);
    git(f.path, 'clean', '-fd');
    write(f.p.root, 'dirty-main.txt', 'dirty');
    await assert.rejects(finishFeature(f.ctx(), { cwd: f.path }), /main checkout must be clean and on a branch/);
  } finally { f.p.store.close(); }
});

test('untracked stray file keeps merged branch and reports cleanup failure', async () => {
  const f = setup(); const stop = finishDeps.stopServe;
  finishDeps.stopServe = async (...args) => {
    await stop(...args);
    write(f.path, 'stray.log', 'keep');
  };
  try {
    const out = await finishFeature(f.ctx(), { cwd: f.path });
    assert.equal(out.removed, false); assert.match(out.cleanup ?? '', /stray.log/);
    assert.equal(out.merge, git(f.p.root, 'rev-parse', 'HEAD'));
    assert.equal(existsSync(f.path), true);
  } finally { finishDeps.stopServe = stop; f.p.store.close(); }
});

test('ignored stray file does not block finish cleanup', async () => {
  const f = setup(); try {
    write(f.path, '.gitignore', 'stray.log\n'); commit(f.path, 'ignore log');
    write(f.path, 'stray.log', 'disposable');
    const out = await finishFeature(f.ctx(), { cwd: f.path });
    assert.equal(out.removed, true);
    assert.equal(existsSync(f.path), false);
  } finally { f.p.store.close(); }
});

test('PRD requires approval and Issue cells before merge', async () => {
  const f = setup('prd'); try {
    const out = await finishFeature(f.ctx(), { cwd: f.path });
    assert.equal(out.ref.kind, 'prd'); assert.equal(out.removed, true);
  } finally { f.p.store.close(); }
  const bad = setup('prd'); try {
    write(bad.path, prdPath, readFileSync(join(bad.path, prdPath), 'utf8').replace('#42', ''));
    commit(bad.path, approvalMessage('prd', 'demo'));
    await assert.rejects(finishFeature(bad.ctx(), { cwd: bad.path }), /stage is backlog:/);
  } finally { bad.p.store.close(); }
});

test('CLI finish returns merged result as JSON', async () => {
  const f = setup(); try {
    let stdout = '', stderr = '';
    const stream = (push: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { push(String(chunk)); done(); } });
    const code = await cli(['feature', 'finish'], { cwd: f.path, env: f.ctx().env, stdout: stream(s => stdout += s), stderr: stream(s => stderr += s) });
    assert.equal(code, 0, stderr); assert.equal(JSON.parse(stdout).removed, true);
  } finally { f.p.store.close(); }
});

test('MCP feature_finish returns the merged result', async () => {
  const f = setup();
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [join(process.cwd(), 'src/cli/main.ts'), 'mcp'], { cwd: f.path, env: f.ctx().env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map<number, (value: any) => void>();
  let buffer = '', next = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += String(chunk);
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
    }
  });
  const request = (method: string, params: unknown) => new Promise<any>((resolve) => {
    const id = ++next; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const result = await request('tools/call', { name: 'feature_finish', arguments: {} });
    assert.equal(result.result.isError, undefined);
    assert.equal(result.result.structuredContent.removed, true);
    assert.equal(result.result.structuredContent.merge, git(f.p.root, 'rev-parse', 'HEAD'));
  } finally {
    await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.stdin.end(); });
    f.p.store.close();
  }
});

test('detached main and unapproved PRD refuse before merging', async () => {
  const detached = setup(); try {
    git(detached.p.root, 'checkout', '--detach', '-q');
    await assert.rejects(finishFeature(detached.ctx(), { cwd: detached.path }), /main checkout must be clean and on a branch/);
  } finally { detached.p.store.close(); }
  const draft = setup('prd'); try {
    write(draft.path, prdPath, readFileSync(join(draft.path, prdPath), 'utf8').replace('Approved', 'Draft'));
    commit(draft.path, 'draft PRD');
    await assert.rejects(finishFeature(draft.ctx(), { cwd: draft.path }), /stage is review:/);
  } finally { draft.p.store.close(); }
});
