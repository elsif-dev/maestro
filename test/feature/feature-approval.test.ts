import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { tempDir } from '../helpers/tmp.ts';
import { commitInit, makeProject, type Project } from '../helpers/project.ts';
import { main } from '../../src/cli/main.ts';
import { approvalCommit } from '../../src/feature/history.ts';
import { resolveRef } from '../../src/feature/ref.ts';
import { deriveStage } from '../../src/feature/stage.ts';
import { featureApprove } from '../../src/feature/surface.ts';

const MCP_ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'helpers', 'mcp-entry.ts');
const env = { PATH: process.env.PATH ?? '' };

test('F10 S1 feature approval artifacts retain mockups, frames, and version snapshots', async () => {
  const { listRenderables } = await import('../../src/ux/renderables.ts');
  const root = tempDir('maestro-f10-artifacts-');
  const mockups = join(root, 'mockups');
  mkdirSync(join(mockups, 'nested'), { recursive: true });
  mkdirSync(join(root, 'versions/v1'), { recursive: true });
  writeFileSync(join(mockups, 'nested/ui.html'), '<h1>UI</h1>');
  writeFileSync(join(mockups, 'nested/cli-success.txt'), 'done');
  writeFileSync(join(mockups, 'nested/cli-error.ansi'), '\u001b[31mfailed\u001b[0m');
  writeFileSync(join(root, 'versions/v1/snapshot.html'), '<h1>old</h1>');
  try {
    assert.deepEqual(listRenderables(mockups), ['nested/cli-error.ansi', 'nested/cli-success.txt', 'nested/ui.html']);
    assert.equal((await import('node:fs')).existsSync(join(root, 'versions/v1/snapshot.html')), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const f13QaPlan = '# QA\n**Status:** Draft\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Works | F13 | automated | n | test |\n## Risk areas\nNone\n';
const f13ProseUx = '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n\nProse only.\n\n## Accessibility\nKeyboard.\n';

function f13Setup(): Project {
  const p = makeProject();
  const prd = '# Demo\n**Status:** Draft\n\n## Problem\nP\n## Who it serves\nU\n## Outcomes\nO\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F9 | Prose | E1 | U | | |\n| F10 | Rendered | E1 | U | | |\n## Out of scope\nN\n## Risks and open questions\nR\n### F9. Prose\n- Given x When y Then z\n### F10. Rendered\n- Given x When y Then z\n';
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  mkdirSync(join(p.root, '.maestro/docs/features/demo/F9-prose'), { recursive: true });
  mkdirSync(join(p.root, '.maestro/docs/features/demo/F10-rendered'), { recursive: true });
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-10-20-demo.md'), prd);
  writeFileSync(join(p.root, '.maestro/docs/features/demo/F9-prose/qa-plan.md'), f13QaPlan);
  writeFileSync(join(p.root, '.maestro/docs/features/demo/F10-rendered/qa-plan.md'), f13QaPlan);
  commitInit(p.root);
  return p;
}

async function invoke(p: Project, ...args: string[]) {
  let stdout = '', stderr = '';
  const stream = (f: (s: string) => void) => new Writable({ write(c, _e, done) { f(c.toString()); done(); } });
  const code = await main(['feature', ...args], {
    cwd: p.root,
    env: { ...p.ctx().env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    stdout: stream(s => stdout += s), stderr: stream(s => stderr += s),
  });
  return { code, stdout: stdout.trim(), stderr };
}

class Client {
  child: ChildProcessWithoutNullStreams; n = 0; pending = new Map<number, (v: any) => void>();
  constructor(p: { root: string; env: Record<string, string> }) {
    this.child = spawn(process.execPath, [MCP_ENTRY, p.root], { cwd: p.root, env: { ...process.env, MCP_TEST_ENV: JSON.stringify({ ...p.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }) } });
    let b = '';
    this.child.stdout.on('data', d => { b += d; for (let i; (i = b.indexOf('\n')) >= 0;) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); this.pending.get(m.id)?.(m); } });
  }
  req(method: string, params: unknown) { const id = ++this.n; return new Promise<any>(r => { this.pending.set(id, r); this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }); }
  async init() { await this.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } }); this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); }
  call(name: string, args: unknown) { return this.req('tools/call', { name, arguments: args }); }
  close() { return new Promise<void>(r => { this.child.once('exit', () => r()); this.child.stdin.end(); }); }
}

test('F13 S2 CLI ux-start reports prose with created false and no startedAt', async () => {
  const p = f13Setup();
  try {
    writeFileSync(join(p.root, '.maestro/docs/features/demo/F9-prose/ux.md'), f13ProseUx);
    const result = await invoke(p, 'ux-start', 'demo F9');
    assert.equal(result.code, 0, result.stderr);
    const started = JSON.parse(result.stdout);
    assert.equal(started.feature.key, 'demo/F9-prose');
    assert.equal(started.stage, 'ux');
    assert.equal(started.path, 'prose');
    assert.equal(started.created, false);
    assert.equal(Object.hasOwn(started, 'startedAt'), false);
  } finally { p.store.close(); }
});

test('F13 S2 CLI ux-start reports rendered with ISO startedAt for a new feature', async () => {
  const p = f13Setup();
  try {
    const result = await invoke(p, 'ux-start', 'demo F10');
    assert.equal(result.code, 0, result.stderr);
    const started = JSON.parse(result.stdout);
    assert.equal(started.feature.key, 'demo/F10-rendered');
    assert.equal(started.path, 'rendered');
    assert.equal(started.created, true);
    assert.equal(new Date(started.startedAt).toISOString(), started.startedAt);
  } finally { p.store.close(); }
});

test('F13 unsafe mockups root blocks CLI ux-start without recording gate_start', async () => {
  const p = f13Setup();
  const folder = '.maestro/docs/features/demo/F10-rendered';
  try {
    mkdirSync(join(p.root, 'outside'));
    symlinkSync(join(p.root, 'outside'), join(p.root, folder, 'mockups'));
    const result = await invoke(p, 'ux-start', 'demo F10');
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /blocked:.*mockups/i);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.error, 'ux_mockups_unavailable');
    assert.equal(parsed.stage, 'ux');
    assert.equal(parsed.started, false);
    assert.match(parsed.reason, /mockups/);
    assert.deepEqual(p.store.gateEvents.forGate('demo/F10-rendered', 'ux', `${folder}/ux.md`), []);
  } finally { p.store.close(); }
});

test('F13 CLI approve reports unsafe mockups as structured UX failure', async () => {
  const p = f13Setup();
  const folder = '.maestro/docs/features/demo/F9-prose';
  const uxPath = `${folder}/ux.md`;
  try {
    mkdirSync(join(p.root, 'outside'));
    symlinkSync(join(p.root, 'outside'), join(p.root, folder, 'mockups'));
    writeFileSync(join(p.root, uxPath), f13ProseUx);
    const head = execFileSync('git', ['-C', p.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const result = await invoke(p, 'approve', uxPath);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /maestro: feature UX approval blocked: .*mockups/);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.error, 'ux_mockups_unavailable');
    assert.equal(parsed.stage, 'ux');
    assert.match(parsed.reason, /mockups/);
    assert.equal(readFileSync(join(p.root, uxPath), 'utf8'), f13ProseUx);
    assert.equal(execFileSync('git', ['-C', p.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), head);
  } finally { p.store.close(); }
});

test('F13 S6 feature UX approval returns store_unavailable when the store cannot open', async () => {
  const p = f13Setup();
  const uxPath = '.maestro/docs/features/demo/F9-prose/ux.md';
  writeFileSync(join(p.root, uxPath), f13ProseUx);
  const head = execFileSync('git', ['-C', p.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  p.store.close();
  const dbPath = join(p.root, '.maestro/maestro.db');
  rmSync(dbPath);
  mkdirSync(dbPath);

  const result = await featureApprove(p.root, p.ctx().env, uxPath, ['dev']);

  assert.deepEqual(result, { error: 'store_unavailable', stage: 'ux' });
  assert.equal(readFileSync(join(p.root, uxPath), 'utf8'), f13ProseUx);
  assert.equal(execFileSync('git', ['-C', p.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), head);
  assert.deepEqual((await import('node:fs')).readdirSync(dbPath), []);
});

test('F13 S2 MCP feature_ux_start reports prose without startedAt', async () => {
  const p = f13Setup();
  const c = new Client({ root: p.root, env: p.ctx().env });
  try {
    writeFileSync(join(p.root, '.maestro/docs/features/demo/F9-prose/ux.md'), f13ProseUx);
    await c.init();
    const result = await c.call('feature_ux_start', { ref: 'demo F9' });
    assert.equal(result.result.isError, undefined);
    const started = result.result.structuredContent;
    assert.equal(started.feature.key, 'demo/F9-prose');
    assert.equal(started.path, 'prose');
    assert.equal(started.created, false);
    assert.equal(Object.hasOwn(started, 'startedAt'), false);
  } finally { await c.close(); p.store.close(); }
});

test('F13 S2 MCP feature_ux_start reports rendered with ISO startedAt for a new feature', async () => {
  const p = f13Setup();
  const c = new Client({ root: p.root, env: p.ctx().env });
  try {
    await c.init();
    const result = await c.call('feature_ux_start', { ref: 'demo F10' });
    assert.equal(result.result.isError, undefined);
    const started = result.result.structuredContent;
    assert.equal(started.feature.key, 'demo/F10-rendered');
    assert.equal(started.path, 'rendered');
    assert.equal(started.created, true);
    assert.equal(new Date(started.startedAt).toISOString(), started.startedAt);
  } finally { await c.close(); p.store.close(); }
});

test('F13 S7 approval commits for UX and another stage keep their SHAs', async () => {
  const p = makeProject();
  try {
    const folder = '.maestro/docs/features/demo/F11-shapes';
    const prd = '# Demo\n**Status:** Draft\n\n## Problem\nP\n## Who it serves\nU\n## Outcomes\nO\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F11 | Shapes | E1 | U | | |\n## Out of scope\nN\n## Risks and open questions\nR\n### F11. Shapes\n- Given x When y Then z\n';
    mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
    mkdirSync(join(p.root, folder, 'mockups'), { recursive: true });
    writeFileSync(join(p.root, '.maestro/docs/prd/2026-10-20-demo.md'), prd);
    writeFileSync(join(p.root, `${folder}/qa-plan.md`), f13QaPlan);
    writeFileSync(join(p.root, `${folder}/ux.md`), f13ProseUx);
    const architecture = readFileSync(new URL('../fixtures/feature/architecture.md', import.meta.url), 'utf8');
    writeFileSync(join(p.root, `${folder}/architecture.md`), architecture);
    const base = commitInit(p.root);
    const ref = resolveRef(p.root, 'demo F11');
    const approveEnv = { ...p.ctx().env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    await featureApprove(p.root, approveEnv, `${folder}/ux.md`, ['dev']);
    await featureApprove(p.root, approveEnv, `${folder}/architecture.md`, ['dev']);
    const uxSha = approvalCommit(p.root, `${folder}/ux.md`, 'ux', ref.key, env);
    const archSha = approvalCommit(p.root, `${folder}/architecture.md`, 'architecture', ref.key, env);
    assert.ok(uxSha);
    assert.ok(archSha);
    deriveStage(p.root, ref, base, env, { forGate: () => [] });
    await featureApprove(p.root, approveEnv, `${folder}/ux.md`, ['dev']);
    assert.equal(approvalCommit(p.root, `${folder}/ux.md`, 'ux', ref.key, env), uxSha);
    assert.equal(approvalCommit(p.root, `${folder}/architecture.md`, 'architecture', ref.key, env), archSha);
  } finally { p.store.close(); }
});
