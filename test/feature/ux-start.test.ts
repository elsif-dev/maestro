import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { featureUxStart } from '../../src/feature/surface.ts';

test('F10 S15 UX start reuses first timestamp and refuses unavailable store', async () => {
  const { startUx } = await import('../../src/feature/ux-gate.ts');
  const firstRows: Record<string, unknown>[] = [];
  const byUnique = new Map<string, Record<string, unknown>>();
  const seen: unknown[][] = [];
  const events = {
    forGate: (...args: unknown[]) => { seen.push(args); return [...firstRows]; },
    appendOnce: (event: Record<string, unknown>) => {
      const key = String(event.unique_key);
      const prior = byUnique.get(key);
      if (prior) return prior;
      byUnique.set(key, event);
      firstRows.push(event);
      return event;
    },
  };
  const args = { events, featureKey: 'demo/F1-feature', docPath: './.maestro/docs/features/demo/F1-feature/ux.md', now: () => 1_767_225_600_000 };
  const first = startUx(args);
  const repeated = startUx({ ...args, now: () => 1_767_312_000_000 });
  assert.deepEqual(seen[0], ['demo/F1-feature', 'ux', '.maestro/docs/features/demo/F1-feature/ux.md']);
  assert.equal(first.created, true);
  assert.equal(repeated.created, false);
  assert.equal(repeated.startedAt, 1_767_225_600_000);
  assert.equal(firstRows.length, 1);
  assert.equal(firstRows[0]!.type, 'gate_start');
  assert.equal(firstRows[0]!.revision_hash, null);
  assert.equal(firstRows[0]!.unique_key, 'gate_start');

  const unavailable = { forGate: () => { throw new Error('database locked'); }, appendOnce: () => { throw new Error('database locked'); } };
  const failure = startUx({ ...args, events: unavailable });
  assert.deepEqual(failure.result, { error: 'store_unavailable', stage: 'ux', started: false });
  assert.equal(failure.stderr, 'maestro: feature UX start unavailable: database locked');
});

test('store adapters distinguish absent gateEvents from failures of an available capability', async () => {
  const { gateEventsFromStore, gateReaderFromStore } = await import('../../src/feature/ux-gate.ts');
  assert.equal(gateEventsFromStore({}), undefined);
  assert.equal(gateReaderFromStore({}), undefined);
  const failure = new Error('database locked');
  const reader = gateReaderFromStore({ gateEvents: { forGate: () => { throw failure; }, appendOnce: (event: unknown) => event } });
  assert.throws(() => reader!.forGate('demo/F1-feature', 'ux', 'ux.md'), failure);
  assert.throws(() => gateEventsFromStore({ gateEvents: { forGate: () => [] } }), /capability is invalid/);
});

test('F10 S15 feature UX start records in the shared store and maps a failing capability', async () => {
  const p = await import('../helpers/project.ts').then(({ makeProject, commitInit }) => {
    const project = makeProject();
    mkdirSync(join(project.root, '.maestro/docs/prd'), { recursive: true });
    writeFileSync(join(project.root, '.maestro/docs/prd/2026-10-20-demo.md'), '# Demo\n\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | Demo | |\n');
    mkdirSync(join(project.root, '.maestro/docs/features/demo/F1-demo'), { recursive: true });
    return { ...project, sha: commitInit(project.root) };
  });
  try {
    const unavailable = await featureUxStart(p.root, p.ctx().env, 'F1', undefined,
      { forGate: () => { throw new Error('database locked'); }, appendOnce: (event) => event });
    assert.deepEqual(unavailable.result, { error: 'store_unavailable', stage: 'ux', started: false });
    assert.match(unavailable.stderr, /^maestro: feature UX start unavailable:/);
    const started = await featureUxStart(p.root, p.ctx().env, 'F1', undefined, undefined, () => 1_767_225_600_000);
    assert.equal(started.feature.id, 'F1');
    assert.equal(started.stage, 'ux');
    assert.equal(started.startedAt, new Date(1_767_225_600_000).toISOString());
    assert.equal(started.created, true);
    const repeated = await featureUxStart(p.root, p.ctx().env, 'F1', undefined, undefined, () => 1_767_312_000_000);
    assert.equal(repeated.created, false);
    assert.equal(repeated.startedAt, started.startedAt);
  } finally { p.store.close(); }
});
