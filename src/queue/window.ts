export const SOLO_LABEL = "merge-queue:solo";
export const BATCH_ENABLED = false;

export function hasSoloLabel(labels: readonly string[]): boolean {
  return labels.includes(SOLO_LABEL);
}

export function computeWindow<T>(
  queued: readonly T[],
  batchSize: number,
  isSolo: (entry: T) => boolean,
): readonly T[] {
  const window: T[] = [];

  for (const entry of queued) {
    if (window.length >= batchSize) break;
    if (isSolo(entry)) {
      if (window.length === 0) window.push(entry);
      break;
    }
    window.push(entry);
  }

  return window;
}

export function effectiveWindow<T>(
  queued: readonly T[],
  batchSize: number,
  isSolo: (entry: T) => boolean,
): readonly T[] {
  if (!BATCH_ENABLED) return queued.slice(0, 1);
  return computeWindow(queued, batchSize, isSolo);
}
