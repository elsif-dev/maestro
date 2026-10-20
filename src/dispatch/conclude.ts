import { expireOverdue } from "../inbox/inbox.ts";
import type { Run, Store } from "../store/store.ts";
import { releaseTasks } from "../tasks/tree.ts";

/** Concludes a run and performs its cleanup exactly once. */
export function concludeRun(store: Store, runId: string, set: Partial<Run>, now: number): boolean {
  return store.tx(() => {
    if (!store.casRun(runId, { concluded_at: undefined }, { ...set, concluded_at: now })) return false;
    store.revokeTokens(runId, now);
    expireOverdue(store, now);
    releaseTasks(store, runId, store.getRun(runId)!.status, now);
    return true;
  });
}
