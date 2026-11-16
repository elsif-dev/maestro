import assert from 'node:assert/strict';
import { test } from 'node:test';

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
  const args = { events, featureKey: 'demo/F1-feature', docPath: './.maestro/docs/features/demo/F1-feature/ux.md', now: () => '2026-01-01T00:00:00Z' };
  const first = startUx(args);
  const repeated = startUx({ ...args, now: () => '2026-01-02T00:00:00Z' });
  assert.deepEqual(seen[0], ['demo/F1-feature', 'ux', '.maestro/docs/features/demo/F1-feature/ux.md']);
  assert.equal(first.created, true);
  assert.equal(repeated.created, false);
  assert.equal(repeated.startedAt, '2026-01-01T00:00:00Z');
  assert.equal(firstRows.length, 1);
  assert.equal(firstRows[0]!.type, 'gate_start');
  assert.equal(firstRows[0]!.revision_hash, null);
  assert.equal(firstRows[0]!.unique_key, 'gate_start');

  const unavailable = { forGate: () => { throw new Error('database locked'); }, appendOnce: () => { throw new Error('database locked'); } };
  const failure = startUx({ ...args, events: unavailable });
  assert.deepEqual(failure.result, { error: 'store_unavailable', stage: 'ux', started: false });
  assert.equal(failure.stderr, 'maestro: feature UX start unavailable: database locked');
});
