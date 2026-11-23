import type { MergeQueueBatch, QueueEntry, QueueState, Store } from "../store/store.ts";

export class QueueError extends Error {
  code: "no_entry" | "illegal_transition" | "merging";
  constructor(message: string, code: "no_entry" | "illegal_transition" | "merging") {
    super(message);
    this.name = "QueueError";
    this.code = code;
  }
}

export const ACTIVE: readonly QueueState[] = ["integrating", "testing", "reviewing", "merging"];
export const TERMINAL: readonly QueueState[] = ["merged", "failed", "dequeued"];

const LEGAL_TRANSITIONS: Record<QueueState, readonly QueueState[]> = {
  queued: [],
  integrating: ["testing", "reviewing", "merging", "bounced", "failed"],
  testing: ["reviewing", "bounced", "failed"],
  reviewing: ["merging", "bounced", "failed"],
  merging: ["merged", "bounced", "failed"],
  merged: [],
  bounced: [],
  failed: [],
  dequeued: [],
};

function isActive(state: QueueState): boolean {
  return ACTIVE.includes(state);
}

export function position(store: Store, pr: number): number {
  const entries = store.mergeQueue.list({}).filter((e) => e.state !== "bounced");
  const index = entries.findIndex((e) => e.pr === pr);
  return index === -1 ? -1 : index + 1;
}

export function enqueueEntry(
  store: Store, now: number, e: { pr: number; branch: string; worktree: string; report_to: string },
): { entry: QueueEntry; created: boolean; position: number } {
  return store.tx(() => {
    const existing = store.mergeQueue.open(e.pr);
    if (existing === undefined) {
      const entry = store.mergeQueue.insert({
        pr: e.pr, branch: e.branch, worktree: e.worktree, report_to: e.report_to,
        enqueued_at: now, state: "queued", updated_at: now,
      });
      return { entry, created: true, position: position(store, e.pr) };
    }
    if (existing.state === "queued" || existing.state === "bounced") {
      if (!store.mergeQueue.cas(existing.id, { state: existing.state }, {
        state: "queued", branch: e.branch, worktree: e.worktree, report_to: e.report_to, updated_at: now,
        tested_tree: null, reason: null,
      })) {
        throw new QueueError(`merge queue: pr ${e.pr} changed state concurrently`, "illegal_transition");
      }
    }
    const entry = store.mergeQueue.get(existing.id)!;
    return { entry, created: false, position: position(store, e.pr) };
  });
}

export function claimNext(store: Store, now: number, allowlist?: readonly string[]): QueueEntry | null {
  return store.tx(() => {
    const entries = store.mergeQueue.list({});
    if (entries.some((e) => isActive(e.state))) return null;
    const next = entries.find((e) => e.state === "queued");
    if (next === undefined) return null;
    if (allowlist && !allowlist.includes(next.worktree)) return null;
    if (!store.mergeQueue.cas(next.id, { state: "queued" }, { state: "integrating", updated_at: now })) return null;
    return store.mergeQueue.get(next.id)!;
  });
}

class ClaimRace extends Error {}

export function claimBatch(
  store: Store, now: number, window: readonly QueueEntry[], baseTree: string, allowlist: readonly string[],
): MergeQueueBatch | null {
  if (!baseTree.trim()) throw new Error("merge queue: base tree is required");
  if (window.length < 2 || window.length > 8) return null;
  try {
    return store.tx(() => {
      const entries = store.mergeQueue.list({});
      if (entries.some((entry) => isActive(entry.state))) return null;
      const queued = entries.filter((entry) => entry.state === "queued");
      if (window.some((entry, i) => entry.id !== queued[i]?.id || !allowlist.includes(queued[i]!.worktree))) return null;
      for (const batch of store.mergeQueue.batches.listOpen()) {
        if (batch.members.some((member) => {
          const state = store.mergeQueue.get(member.entry_id)?.state;
          return state === undefined || !TERMINAL.includes(state);
        })) return null;
      }
      for (const entry of window) {
        if (!store.mergeQueue.cas(entry.id, { state: "queued" }, { state: "integrating", updated_at: now })) {
          throw new ClaimRace("merge queue: batch member changed during claim");
        }
      }
      return store.mergeQueue.batches.open({ base_tree: baseTree, entry_ids: window.map((entry) => entry.id), at: now });
    });
  } catch (error) {
    if (error instanceof ClaimRace) return null;
    throw error;
  }
}

export function transition(
  store: Store, now: number, pr: number, to: QueueState, o?: { tested_tree?: string; reason?: string; merge_sha?: string },
): QueueEntry {
  return store.tx(() => {
    const entry = store.mergeQueue.open(pr);
    if (entry === undefined) throw new QueueError(`merge queue: no open entry for pr ${pr}`, "no_entry");
    if (!LEGAL_TRANSITIONS[entry.state].includes(to)) {
      throw new QueueError(`merge queue: cannot move pr ${pr} from ${entry.state} to ${to}`, "illegal_transition");
    }
    if (to === "merged" && !o?.merge_sha?.trim()) {
      throw new QueueError(`merge queue: merged pr ${pr} requires merge_sha`, "illegal_transition");
    }
    if ((to === "bounced" || to === "failed") && !o?.reason?.trim()) {
      throw new QueueError(`merge queue: ${to} pr ${pr} requires reason`, "illegal_transition");
    }
    if (!store.mergeQueue.cas(entry.id, { state: entry.state }, {
      state: to, updated_at: now, tested_tree: o?.tested_tree, reason: o?.reason, merge_sha: o?.merge_sha,
    })) {
      throw new QueueError(`merge queue: pr ${pr} changed state concurrently`, "illegal_transition");
    }
    return store.mergeQueue.get(entry.id)!;
  });
}

export function dequeueEntry(store: Store, now: number, pr: number): QueueEntry {
  return store.tx(() => {
    const entry = store.mergeQueue.open(pr);
    if (entry === undefined) throw new QueueError(`merge queue: no open entry for pr ${pr}`, "no_entry");
    if (entry.state === "merging") throw new QueueError(`merge queue: pr ${pr} is merging`, "merging");
    if (!store.mergeQueue.cas(entry.id, { state: entry.state }, { state: "dequeued", updated_at: now })) {
      throw new QueueError(`merge queue: pr ${pr} changed state concurrently`, "illegal_transition");
    }
    return store.mergeQueue.get(entry.id)!;
  });
}

export function resetActive(store: Store, now: number): QueueEntry[] {
  return store.tx(() => {
    // A claimed multi-member batch is owned by F6's bisect loop across run boundaries. Its
    // members keep their in-flight states; a one-entry batch still goes back to `queued`.
    const claimed = new Set<number>();
    for (const batch of store.mergeQueue.batches.listOpen()) {
      if (store.mergeQueue.batches.claimedMemberCount(batch.id) < 2) continue;
      for (const member of batch.members) claimed.add(member.entry_id);
    }
    const active = store.mergeQueue.list({}).filter((e) => isActive(e.state) && !claimed.has(e.id));
    for (const entry of active) {
      if (!store.mergeQueue.cas(entry.id, { state: entry.state }, { state: "queued", updated_at: now })) {
        throw new QueueError(`merge queue: pr ${entry.pr} changed state concurrently`, "illegal_transition");
      }
    }
    return active.map((entry) => store.mergeQueue.get(entry.id)!);
  });
}
