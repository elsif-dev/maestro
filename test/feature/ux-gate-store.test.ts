import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { GateError } from '../../src/feature/gate-error.ts';
import { resolveRef } from '../../src/feature/ref.ts';
import { deriveStage } from '../../src/feature/stage.ts';
import { approvalMessage } from '../../src/feature/stages.ts';
import { gateEventsFromStore, gateReaderFromStore, recordUxApproval, startUx, uxReadiness } from '../../src/feature/ux-gate.ts';
import { openStore } from '../../src/store/sqlite.ts';
import { hashRenderables } from '../../src/ux/renderables.ts';
import { initRepo } from '../helpers/git.ts';
import { commitInit } from '../helpers/project.ts';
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
