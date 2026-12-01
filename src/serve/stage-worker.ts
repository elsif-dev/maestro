import { parentPort, workerData } from 'node:worker_threads';
import { openStore } from '../store/sqlite.ts';
import { deriveStage, primeStageCache } from '../feature/stage.ts';
import { createStageCache } from '../feature/history.ts';
import { gateReaderFromStore } from '../feature/ux-gate.ts';
import type { FeatureRef } from '../feature/ref.ts';

type Work = { root: string; base: string; env: Record<string, string>; storePath: string; refs: FeatureRef[] };
const work = workerData as Work;
const stages: string[] = [];
let store: ReturnType<typeof openStore> | undefined;
try {
  store = openStore(work.storePath);
  const reader = gateReaderFromStore(store);
  const cache = createStageCache();
  // Priming is an optimisation; on failure each doc falls back to its own git diff.
  try { primeStageCache(work.root, work.refs, work.env, cache); } catch { /* slow path */ }
  for (const ref of work.refs) {
    try { stages.push(deriveStage(work.root, ref, work.base, work.env, reader, cache).stage); }
    catch { stages.push('unknown'); }
  }
  parentPort?.postMessage(stages);
} catch {
  parentPort?.postMessage(work.refs.map(() => 'unknown'));
} finally {
  store?.close();
}
