import { unlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import type { QueueEntry, QueueState, Store } from "../../src/store/store.ts";
import { tempDir } from "./tmp.ts";

/** Names the six approved UX sign-off frames, one per mockups/*.txt file. */
export type SignoffFrame =
  | "green-progress"
  | "batch-merged"
  | "external-main-move"
  | "member-bounced"
  | "tree-mismatch"
  | "non-green-bisect";

export type SignoffFixtures = {
  readonly store: Store;
  readonly dir: string;
  /** Wipes the throwaway store and re-seeds it for the named frame. */
  reset(frame: SignoffFrame): void;
  close(): void;
};

// Fixture ids/trees reused verbatim from the approved mockups and from the
// Task 1/Task 6 tests that already assert on them (test/queue/status.test.ts,
// test/cli/queue.test.ts) — do not redefine or truncate these.
const SHA_481 = "7aa1e31f0478c921df9673645530b513b7ecb8a1";
const SHA_482_MERGED = "1b2c3d4e5f60718293a4b5c6d7e8f90123456789";
const SHA_483_MERGED = "2c3d4e5f60718293a4b5c6d7e8f90123456789a1";
const SHA_484_MERGED = "3d4e5f60718293a4b5c6d7e8f90123456789a1b2";

const MISMATCH = {
  landedExpectedTree: "8a3f9c20d14b672e9f0c31a86bd47210c5e83f61",
  actualTree: "5c71e8a204df9361b0c72f48a9e31d605f2a7c19",
  survivor483ExpectedTree: "92b4e6f8103a5c7d9e1f2046a8b3c5d7e9f10234",
  survivor484ExpectedTree: "a3c5e7f9012b4d6f8a0c1e3b5d7f9024a6c8e013",
} as const;

function mismatchReason(expectedTree: string): string {
  return `batch stopped after tree mismatch; expected_tree=${expectedTree}; actual_tree=${MISMATCH.actualTree}`;
}

function entry(pr: number, state: QueueState, at: number, extra: Partial<Omit<QueueEntry, "id" | "pr" | "state">> = {}): Omit<QueueEntry, "id"> {
  return { pr, branch: `pr-${pr}`, worktree: `/work/pr-${pr}`, report_to: "signoff", enqueued_at: at, state, updated_at: at, ...extra };
}

function seedFrame(store: Store, frame: SignoffFrame): void {
  const batches = store.mergeQueue.batches;
  const seedDriver = () => store.mergeQueue.setLock({
    state: "running", generation: 1, driver_id: "signoff-driver", run_id: "signoff-run",
    heartbeat_at: Date.now(),
  });
  switch (frame) {
    case "green-progress": {
      const a = store.mergeQueue.insert(entry(481, "merged", 1, { merge_sha: SHA_481 }));
      const b = store.mergeQueue.insert(entry(482, "merging", 2));
      const c = store.mergeQueue.insert(entry(483, "queued", 3));
      const d = store.mergeQueue.insert(entry(484, "queued", 4));
      batches.open({ base_tree: "batch-204-base", entry_ids: [a.id, b.id, c.id, d.id], at: 5 });
      seedDriver();
      return;
    }
    case "batch-merged": {
      const a = store.mergeQueue.insert(entry(481, "merged", 1, { merge_sha: SHA_481 }));
      const b = store.mergeQueue.insert(entry(482, "merged", 2, { merge_sha: SHA_482_MERGED }));
      const c = store.mergeQueue.insert(entry(483, "merged", 3, { merge_sha: SHA_483_MERGED }));
      const d = store.mergeQueue.insert(entry(484, "merged", 4, { merge_sha: SHA_484_MERGED }));
      const batch = batches.open({ base_tree: "batch-204-base", entry_ids: [a.id, b.id, c.id, d.id], at: 5 });
      batches.closeTerminal(batch.id, 6);
      return;
    }
    case "external-main-move": {
      const activity = "restacked on external main tree; new QA required";
      const a = store.mergeQueue.insert(entry(481, "merged", 1, { merge_sha: SHA_481 }));
      const b = store.mergeQueue.insert(entry(482, "testing", 2, { reason: activity }));
      const c = store.mergeQueue.insert(entry(483, "testing", 3, { reason: activity }));
      const d = store.mergeQueue.insert(entry(484, "testing", 4, { reason: activity }));
      const batch = batches.open({ base_tree: "batch-204-base", entry_ids: [a.id, b.id, c.id, d.id], at: 5 });
      batches.replaceBaseAndExpectedTrees(
        batch.id, "batch-204-base", "external-main-204",
        [b, c, d].map(e => ({ entry_id: e.id, expected_tree: `${e.pr}-restacked-tree` })),
        6,
      );
      seedDriver();
      return;
    }
    case "member-bounced": {
      const activity = "restacked after PR #482 removal; new QA required";
      const a = store.mergeQueue.insert(entry(481, "merged", 1, { merge_sha: SHA_481 }));
      const b = store.mergeQueue.insert(entry(482, "bounced", 2, { reason: "required check failed: unit-linux" }));
      const c = store.mergeQueue.insert(entry(483, "testing", 3, { reason: activity }));
      const d = store.mergeQueue.insert(entry(484, "testing", 4, { reason: activity }));
      const batch = batches.open({ base_tree: "batch-204-base", entry_ids: [a.id, b.id, c.id, d.id], at: 5 });
      batches.removeMember(batch.id, b.id, 6);
      batches.replaceBaseAndExpectedTrees(
        batch.id, "batch-204-base", "member-bounced-204",
        [c, d].map(e => ({ entry_id: e.id, expected_tree: `${e.pr}-restacked-tree` })),
        7,
      );
      seedDriver();
      return;
    }
    case "tree-mismatch": {
      const a = store.mergeQueue.insert(entry(481, "merged", 1, { merge_sha: SHA_481 }));
      const b = store.mergeQueue.insert(entry(482, "merged", 2, { merge_sha: SHA_482_MERGED }));
      const c = store.mergeQueue.insert(entry(483, "failed", 3, { reason: mismatchReason(MISMATCH.survivor483ExpectedTree) }));
      const d = store.mergeQueue.insert(entry(484, "failed", 4, { reason: mismatchReason(MISMATCH.survivor484ExpectedTree) }));
      const batch = batches.open({ base_tree: "batch-204-base", entry_ids: [a.id, b.id, c.id, d.id], at: 5 });
      batches.recordIncident({
        batchId: batch.id, entryId: b.id, landedPr: b.pr, mergeSha: SHA_482_MERGED,
        expectedTree: MISMATCH.landedExpectedTree, actualTree: MISMATCH.actualTree,
        state: "confirmed_mismatch", drain: "stopped",
        nextStep: "inspect the incident and reconcile main before deciding what to do next", at: 6,
      });
      return;
    }
    case "non-green-bisect": {
      const activity = "real_red; handed to F6 bisect; no merge attempted";
      // F6 retired the render-side `batch QA ` prefix, so the approved F5 line is now stored verbatim.
      const reason = `batch QA ${activity}`;
      const a = store.mergeQueue.insert(entry(481, "testing", 1, { reason }));
      const b = store.mergeQueue.insert(entry(482, "testing", 2, { reason }));
      const c = store.mergeQueue.insert(entry(483, "testing", 3, { reason }));
      const d = store.mergeQueue.insert(entry(484, "testing", 4, { reason }));
      const batch = batches.open({ base_tree: "batch-204-base", entry_ids: [a.id, b.id, c.id, d.id], at: 5 });
      batches.setResolveCursor(batch.id, activity, 6);
      batches.recordQa(batch.id, { qa_class: "real_red", updated_at: 6 });
      seedDriver();
      return;
    }
  }
}

/** Opens a throwaway local queue store seeded with one of the six approved UX sign-off frames (S14). No live service, GitHub, model CLI or cmux session is ever touched. */
export function openSignoffFixtures(frame: SignoffFrame = "green-progress"): SignoffFixtures {
  const dir = tempDir("maestro-f5-signoff-");
  const dbPath = join(dir, "maestro.db");
  let store: Store = openStore(dbPath);
  seedFrame(store, frame);
  return {
    get store() { return store; },
    dir,
    reset(next: SignoffFrame) {
      store.close();
      unlinkSync(dbPath);
      store = openStore(dbPath);
      seedFrame(store, next);
    },
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
