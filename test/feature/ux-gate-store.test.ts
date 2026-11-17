import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { GateError } from '../../src/feature/gate-error.ts';
import { resolveRef, type FeatureRef } from '../../src/feature/ref.ts';
import { featureUxStart } from '../../src/feature/surface.ts';
import { deriveStage } from '../../src/feature/stage.ts';
import { approvalMessage } from '../../src/feature/stages.ts';
import { gateEventsFromStore, gateReaderFromStore, recordUxApproval, startUx, uxReadiness, type GateEvent } from '../../src/feature/ux-gate.ts';
import { openStore } from '../../src/store/sqlite.ts';
import { hashRenderables } from '../../src/ux/renderables.ts';
import { initRepo } from '../helpers/git.ts';
import { commitInit, makeProject } from '../helpers/project.ts';
import { tempDir } from '../helpers/tmp.ts';

const key = 'demo/F1-feature';
const path = '.maestro/docs/features/demo/F1-feature/ux.md';

test('F10 S4-S5 S10 S15 UX gate replays from SQLite with first timestamps and normalized paths', () => {
  const db = join(tempDir('maestro-ux-gate-'), 'maestro.db');
  const first = openStore(db);
  try {
    const events = gateEventsFromStore(first)!;
    const started = startUx({ events, featureKey: key, docPath: `./${path}`, now: () => 1000 });
    assert.deepEqual(started, { created: true, startedAt: 1000 });
    assert.deepEqual(first.gateEvents.forGate(key, 'ux', path).map((event) => event.unique_key), ['gate_start']);
    const approved = recordUxApproval({ events, featureKey: key, docPath: `./${path}`, commit: 'abc', digest: 'first',
      files: [{ path: 'nested/screen.html', sha256: 'old' }], at: 2000 });
    assert.equal(approved.at, 2000);
    assert.equal(approved.path, path);
  } finally { first.close(); }

  const reopened = openStore(db);
  try {
    const events = gateEventsFromStore(reopened)!;
    assert.deepEqual(startUx({ events, featureKey: key, docPath: `./${path}`, now: () => 3000 }), { created: false, startedAt: 1000 });
    const repeated = recordUxApproval({ events, featureKey: key, docPath: path, commit: 'abc', digest: 'first',
      files: [{ path: 'nested/screen.html', sha256: 'old' }], at: 4000 });
    assert.equal(repeated.at, 2000);
    const rows = gateReaderFromStore(reopened)!.forGate(key, 'ux', path);
    assert.deepEqual(rows.map((event) => event.unique_key), ['gate_start', 'ux_approval:abc']);
    assert.equal(uxReadiness({ events, featureKey: key, docPath: path, currentDigest: 'first',
      files: [{ path: 'nested/screen.html', sha256: 'old' }] }).ready, true);
    const drift = uxReadiness({ events, featureKey: key, docPath: path, currentDigest: 'changed',
      files: [{ path: 'nested/screen.html', sha256: 'new' }, { path: 'added.txt', sha256: 'added' }] });
    assert.equal(drift.ready, false);
    assert.deepEqual(drift.mockupDrift, { added: ['mockups/added.txt'], changed: ['mockups/nested/screen.html'], removed: [] });
  } finally { reopened.close(); }
});

test('F10 S15 store errors retain the UX-start error contract', () => {
  for (const failure of [new GateError('store_busy', 'gate event store is busy or unavailable'), new Error('disk failed')]) {
    const result = startUx({ events: { forGate: () => { throw failure; }, appendOnce: (event) => event },
      featureKey: key, docPath: path, now: () => 1000 });
    assert.deepEqual(result.result, { error: 'store_unavailable', stage: 'ux', started: false });
    assert.equal(result.stderr, `maestro: feature UX start unavailable: ${failure.message}`);
  }
});

test('F10 S10 deriveStage reads reopened SQLite evidence and reopens UX for artifact drift', () => {
  const root = tempDir('maestro-ux-gate-stage-');
  initRepo(root);
  const folder = '.maestro/docs/features/demo/F1-feature';
  mkdirSync(join(root, folder, 'mockups'), { recursive: true });
  mkdirSync(join(root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(root, '.maestro/docs/prd/2026-10-20-demo.md'), '# Demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | Feature | #1 |\n');
  writeFileSync(join(root, folder, 'architecture.md'), '# Architecture\n**Status:** Draft\n**User-visible:** yes\n');
  const base = commitInit(root);
  writeFileSync(join(root, folder, 'ux.md'), '# UX\n**Status:** Approved\n');
  writeFileSync(join(root, folder, 'mockups/screen.html'), '<p>before</p>');
  execFileSync('git', ['-C', root, 'add', '--', `${folder}/ux.md`, `${folder}/mockups/screen.html`]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', approvalMessage('ux', key)]);
  const ref = resolveRef(root, 'demo F1');
  const hashes = hashRenderables(join(root, folder, 'mockups'));
  const db = join(root, '.maestro/maestro.db');
  const first = openStore(db);
  try {
    const events = gateEventsFromStore(first)!;
    startUx({ events, featureKey: ref.key, docPath: path, now: () => 1000 });
    recordUxApproval({ events, featureKey: ref.key, docPath: path, commit: 'abc', digest: hashes.digest, files: hashes.files, at: 2000 });
  } finally { first.close(); }
  const reopened = openStore(db);
  try {
    const reader = gateReaderFromStore(reopened)!;
    assert.equal(deriveStage(root, ref, base, { PATH: process.env.PATH ?? '' }, reader).stage, 'hld');
    writeFileSync(join(root, folder, 'mockups/screen.html'), '<p>after</p>');
    const report = deriveStage(root, ref, base, { PATH: process.env.PATH ?? '' }, reader);
    assert.equal(report.stage, 'ux');
    assert.deepEqual(report.mockupDrift, { added: [], changed: ['mockups/screen.html'], removed: [] });
  } finally { reopened.close(); }
});

const f13Folder = '.maestro/docs/features/demo/F9-demo';
const f13DocPath = `${f13Folder}/ux.md`;
const f13Prd = `# Demo
**Status:** Approved

## Sub-features
| Id | Sub-feature | Epic | Serves | Depends on | Issue |
|---|---|---|---|---|---|
| F9 | Demo | E1 | users | | #9 |

### F9. Demo
- Given a thing When approved Then ready
`;
const f13ProseUx = '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n\nProse only.\n\n## Accessibility\nKeyboard.\n';

function f13Ref(): FeatureRef {
  return { kind: 'feature', prd: 'demo', prdPath: '.maestro/docs/prd/2026-10-20-demo.md', id: 'F9', title: 'Demo', slug: 'demo',
    key: 'demo/F9-demo', folder: f13Folder, branch: 'feat/demo-f9', issue: '#9' };
}

function f13Row(type: string, n = 0): GateEvent {
  return { key: 'demo/F9-demo', stage: 'ux', path: f13DocPath, version: 1, type,
    unique_key: `${type}:${n}`, at: n + 1, data: {} };
}

function f13Events(initial: GateEvent[] = []) {
  const rows = [...initial];
  const port = {
    forGate: () => [...rows],
    appendOnce: (event: GateEvent) => {
      const prior = rows.find((row) => row.unique_key === event.unique_key);
      if (prior) return prior;
      rows.push(event);
      return event;
    },
  };
  return { rows, port };
}

function f13Project() {
  const p = makeProject();
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-10-20-demo.md'), f13Prd);
  mkdirSync(join(p.root, f13Folder), { recursive: true });
  commitInit(p.root);
  return p;
}

test('F13 S9 uxPath is a pure decision table that does not mutate its inputs', async () => {
  const { uxPath } = await import('../../src/feature/ux-gate.ts');
  const rows = (...types: string[]): GateEvent[] => types.map((type, i) => f13Row(type, i));
  assert.equal(uxPath({ rows: rows('gate_start'), hasUxDoc: false, hasRenderables: true }), 'rendered');
  assert.equal(uxPath({ rows: rows('gate_start', 'ux_approval'), hasUxDoc: true, hasRenderables: true }), 'rendered');
  assert.equal(uxPath({ rows: rows('ux_approval'), hasUxDoc: false, hasRenderables: false }), 'rendered');
  assert.equal(uxPath({ rows: [], hasUxDoc: true, hasRenderables: false }), 'prose');
  assert.equal(uxPath({ rows: [], hasUxDoc: false, hasRenderables: true }), 'prose');
  assert.equal(uxPath({ rows: [], hasUxDoc: false, hasRenderables: false }), 'new');
  const inputRows = rows('gate_start');
  const snapshot = JSON.stringify(inputRows);
  assert.equal(uxPath({ rows: inputRows, hasUxDoc: false, hasRenderables: false }), 'rendered');
  assert.equal(JSON.stringify(inputRows), snapshot);
});

test('F13 S1 classifyUxPath gives gate events precedence over stray mockups', async () => {
  const { classifyUxPath } = await import('../../src/feature/ux-gate.ts');
  const root = tempDir('maestro-f13-precedence-');
  const folder = join(root, f13Folder);
  mkdirSync(join(folder, 'mockups', 'nested'), { recursive: true });
  writeFileSync(join(folder, 'mockups', 'stray.html'), '<p>stray</p>');
  writeFileSync(join(folder, 'ux.md'), '# UX\n**Status:** Approved\n');
  const started = classifyUxPath({ root, ref: f13Ref(), docPath: f13DocPath, reader: { forGate: () => [f13Row('gate_start')] } });
  assert.equal(started.path, 'rendered');
  assert.deepEqual(started.rows.map((row) => row.type), ['gate_start']);
  const approved = classifyUxPath({ root, ref: f13Ref(), docPath: f13DocPath, reader: { forGate: () => [f13Row('ux_approval')] } });
  assert.equal(approved.path, 'rendered');
  assert.deepEqual(approved.rows.map((row) => row.type), ['ux_approval']);
});

test('F13 S1 classifyUxPath classifies prose and new from artifacts', async () => {
  const { classifyUxPath } = await import('../../src/feature/ux-gate.ts');
  const root = tempDir('maestro-f13-artifacts-');
  const folder = join(root, f13Folder);
  mkdirSync(folder, { recursive: true });
  const ref = f13Ref();
  const reader = { forGate: () => [] };
  for (const status of ['Draft', 'Approved']) {
    writeFileSync(join(folder, 'ux.md'), `# UX\n**Status:** ${status}\n`);
    assert.equal(classifyUxPath({ root, ref, docPath: f13DocPath, reader }).path, 'prose');
  }
  rmSync(join(folder, 'ux.md'));
  for (const extension of ['html', 'htm', 'txt', 'ansi']) {
    const nested = join(folder, 'mockups', 'nested');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, `screen.${extension}`), 'frame');
    assert.equal(classifyUxPath({ root, ref, docPath: f13DocPath, reader }).path, 'prose');
    rmSync(join(folder, 'mockups'), { recursive: true, force: true });
  }
  mkdirSync(join(folder, 'mockups'), { recursive: true });
  writeFileSync(join(folder, 'mockups', 'logo.png'), 'image');
  assert.equal(classifyUxPath({ root, ref, docPath: f13DocPath, reader }).path, 'new');
  rmSync(join(folder, 'mockups'), { recursive: true, force: true });
  assert.equal(classifyUxPath({ root, ref, docPath: f13DocPath, reader }).path, 'new');
});

test('F13 S1 classifyUxPath fails closed for unsafe mockups trees', async () => {
  const { classifyUxPath } = await import('../../src/feature/ux-gate.ts');
  const root = tempDir('maestro-f13-unsafe-');
  const folder = join(root, f13Folder);
  mkdirSync(folder, { recursive: true });
  const ref = f13Ref();
  const reader = { forGate: () => [] };
  const classify = () => classifyUxPath({ root, ref, docPath: f13DocPath, reader });
  mkdirSync(join(folder, 'mockups'), { recursive: true });
  assert.equal(classify().path, 'new');
  rmSync(join(folder, 'mockups'), { recursive: true, force: true });

  const outside = join(root, 'elsewhere');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'screen.html'), '<p>x</p>');
  symlinkSync(outside, join(folder, 'mockups'), 'dir');
  assert.throws(classify, /symlink/i);
  rmSync(join(folder, 'mockups'), { force: true });

  writeFileSync(join(folder, 'mockups'), 'not a directory');
  assert.throws(classify, /directory/i);
  rmSync(join(folder, 'mockups'), { force: true });

  mkdirSync(join(folder, 'mockups'), { recursive: true });
  symlinkSync(outside, join(folder, 'mockups', 'nested'), 'dir');
  assert.throws(classify, /symlink/i);
  rmSync(join(folder, 'mockups'), { recursive: true, force: true });

  if (process.getuid?.() === 0) {
    // As root, chmod cannot deny reads, so the EACCES/EPERM sub-case is skipped here.
  } else {
    mkdirSync(join(folder, 'mockups', 'locked'), { recursive: true });
    writeFileSync(join(folder, 'mockups', 'locked', 'screen.html'), 'frame');
    chmodSync(join(folder, 'mockups', 'locked'), 0o000);
    try {
      assert.throws(classify, /EACCES|EPERM|denied|permission/i);
    } finally {
      chmodSync(join(folder, 'mockups', 'locked'), 0o755);
    }
  }
});

test('F13 S9 classifyUxPath adapter normalizes gate identity and propagates reader errors', async () => {
  const { classifyUxPath } = await import('../../src/feature/ux-gate.ts');
  const root = tempDir('maestro-f13-identity-');
  const ref = f13Ref();
  const folder = join(root, f13Folder);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'ux.md'), '# UX\n**Status:** Draft\n');
  const rows = [f13Row('gate_start')];
  const calls: unknown[][] = [];
  const reader = { forGate: (...args: unknown[]) => { calls.push(args); return rows; } };
  const result = classifyUxPath({ root, ref, docPath: `./${f13DocPath}`, reader });
  assert.equal(result.path, 'rendered');
  assert.deepEqual(result.rows, rows);
  assert.deepEqual(calls, [[ref.key, 'ux', f13DocPath]]);
  assert.throws(() => classifyUxPath({ root, ref: { ...ref, folder: null }, docPath: f13DocPath, reader }));
  assert.throws(() => classifyUxPath({ root, ref, docPath: `..\\${f13DocPath}`, reader }));
  const boom = new Error('store offline');
  assert.throws(() => classifyUxPath({ root, ref, docPath: f13DocPath, reader: { forGate: () => { throw boom; } } }), /store offline/);
});

test('F13 S2 prose UX start reports prose with created false and no startedAt or event', async () => {
  const p = f13Project();
  try {
    writeFileSync(join(p.root, f13Folder, 'ux.md'), f13ProseUx);
    const events = f13Events();
    const first = await featureUxStart(p.root, p.ctx().env, 'demo F9', '2026-10-20', events.port, () => 1000);
    assert.equal(first.path, 'prose');
    assert.equal(first.stage, 'ux');
    assert.equal(first.created, false);
    assert.equal(first.feature.key, 'demo/F9-demo');
    assert.equal(Object.hasOwn(first, 'startedAt'), false);
    assert.deepEqual(events.rows, []);
    const repeat = await featureUxStart(p.root, p.ctx().env, 'demo F9', '2026-10-20', events.port, () => 2000);
    assert.equal(repeat.path, 'prose');
    assert.equal(Object.hasOwn(repeat, 'startedAt'), false);
    assert.deepEqual(repeat, first);
    assert.deepEqual(events.rows, []);
  } finally { p.store.close(); }
});

test('F13 S2 new UX start writes gate_start and preserves the first timestamp', async () => {
  const p = f13Project();
  try {
    const events = f13Events();
    const first = await featureUxStart(p.root, p.ctx().env, 'demo F9', '2026-10-20', events.port, () => 1000);
    assert.equal(first.path, 'rendered');
    assert.equal(first.created, true);
    assert.equal(first.startedAt, new Date(1000).toISOString());
    assert.deepEqual(events.rows.map((row) => row.type), ['gate_start']);
    const repeat = await featureUxStart(p.root, p.ctx().env, 'demo F9', '2026-10-20', events.port, () => 2000);
    assert.equal(repeat.path, 'rendered');
    assert.equal(repeat.created, false);
    assert.equal(repeat.startedAt, first.startedAt);
    assert.deepEqual(events.rows.map((row) => row.type), ['gate_start']);
  } finally { p.store.close(); }
});

test('F13 S2 a lone ux_approval start stays rendered and gains the idempotent gate_start', async () => {
  const p = f13Project();
  try {
    const events = f13Events([f13Row('ux_approval')]);
    const result = await featureUxStart(p.root, p.ctx().env, 'demo F9', '2026-10-20', events.port, () => 1000);
    assert.equal(result.path, 'rendered');
    assert.equal(result.created, true);
    assert.deepEqual(events.rows.map((row) => row.type), ['ux_approval', 'gate_start']);
  } finally { p.store.close(); }
});

test('F13 S6 UX start fails closed for a throwing reader even with a prose ux.md', async () => {
  const p = f13Project();
  try {
    writeFileSync(join(p.root, f13Folder, 'ux.md'), f13ProseUx);
    const events = { forGate: () => { throw new Error('store offline'); }, appendOnce: (event: GateEvent) => event };
    const result = await featureUxStart(p.root, p.ctx().env, 'demo F9', '2026-10-20', events, () => 1000);
    assert.deepEqual(result.result, { error: 'store_unavailable', stage: 'ux', started: false });
    assert.equal(Object.hasOwn(result, 'path'), false);
  } finally { p.store.close(); }
});
