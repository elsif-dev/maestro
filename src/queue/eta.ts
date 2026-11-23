import { effectiveWindow } from "./window.ts";

export const RETAINED_DURATION_CAP = 20;

export function medianMs(durationsMs: readonly number[]): number | undefined {
  const samples = durationsMs.filter((sample) => Number.isFinite(sample) && sample >= 0);
  samples.sort((left, right) => left - right);
  const count = samples.length;
  if (count === 0) return undefined;
  const mid = Math.floor(count / 2);
  const upper = samples[mid];
  if (upper === undefined) return undefined;
  if (count % 2 === 1) return upper;
  const lower = samples[mid - 1];
  if (lower === undefined) return undefined;
  return (lower + upper) / 2;
}

export function etaSeconds(
  durationsMs: readonly number[],
  fallbackS: number,
  unfinishedBatches: number,
): number {
  if (unfinishedBatches < 0) throw new Error("unfinishedBatches must be >= 0");
  if (unfinishedBatches === 0) return 0;
  if (!Number.isInteger(fallbackS) || fallbackS < 1) {
    throw new Error("fallbackS must be an integer >= 1");
  }
  const median = medianMs(durationsMs);
  if (median === undefined) return fallbackS * unfinishedBatches;
  return Math.round((median * unfinishedBatches) / 1000);
}

export function projectedBatchId(headEntryId: number): string {
  return `projected-${headEntryId}`;
}

export function claimedBatchId(batchRowId: number): string {
  return `batch-${batchRowId}`;
}

export type LiveEntry = { id: number; claimedBatchId?: string };

export function assignBatches<T extends LiveEntry>(
  liveInFifoOrder: readonly T[],
  batchSize: number,
): { order: string[]; keyByEntryId: Map<number, string> } {
  const order: string[] = [];
  const keyByEntryId = new Map<number, string>();
  const seenClaimed = new Set<string>();
  let index = 0;

  while (index < liveInFifoOrder.length) {
    const entry = liveInFifoOrder[index];
    if (entry === undefined) break;
    if (entry.claimedBatchId !== undefined) {
      const batchId = entry.claimedBatchId;
      if (!seenClaimed.has(batchId)) {
        seenClaimed.add(batchId);
        order.push(batchId);
      }
      keyByEntryId.set(entry.id, batchId);
      index += 1;
      continue;
    }

    let runEnd = index;
    while (runEnd < liveInFifoOrder.length) {
      const candidate = liveInFifoOrder[runEnd];
      if (candidate === undefined || candidate.claimedBatchId !== undefined) break;
      runEnd += 1;
    }
    const run = liveInFifoOrder.slice(index, runEnd);
    let cursor = 0;
    while (cursor < run.length) {
      const remaining = run.slice(cursor);
      const window = effectiveWindow(remaining, batchSize, () => false);
      const head = window[0];
      if (window.length === 0 || head === undefined) {
        for (const leftover of remaining) {
          const projected = projectedBatchId(leftover.id);
          order.push(projected);
          keyByEntryId.set(leftover.id, projected);
        }
        break;
      }
      const projected = projectedBatchId(head.id);
      order.push(projected);
      for (const member of window) keyByEntryId.set(member.id, projected);
      cursor += window.length;
    }
    index = runEnd;
  }

  return { order, keyByEntryId };
}
