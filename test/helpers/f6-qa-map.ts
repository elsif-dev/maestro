import type { ClassifiedQa, InconclusiveReason } from "../../src/queue/boundaries.ts";
import type { Store } from "../../src/store/store.ts";

export type F6QaPhase = "classify" | "confirm";

/** The memo key: batch-local ordered entry ids, the base tree, and the phase. */
export type F6QaKey = { entryIds: readonly number[]; base: string; phase: F6QaPhase };

// The tested tree is never a qa output (controller fix-round-2 decision B): `resolve` derives it
// from the stack boundary for (entryIds, base) before it ever dispatches, and stores that derived
// tree on the memo row itself. So a scripted class carries only what the worker's `qa_result`
// call would actually report — never a tree.
export type F6QaScripted =
  | { class: "green" }
  | { class: "real_red"; failures: number; failure_names: string[] }
  | { class: "inconclusive"; reason: InconclusiveReason | "missing_qa_result" }
  /** A `dispatched` row whose run is gone and left no class: one `timeout` attempt (S20). */
  | { vanished: true }
  /** A `dispatched` row with no class yet; the next `resolve` waits on the same run id (S21). */
  | { live: true }
  /** A concluded run that stored no `run_qa_results` row: one `missing_qa_result` attempt (S48). */
  | { concluded: true };

export type F6QaDispatchResult = { runId: string };

function keyOf(key: F6QaKey): string {
  return `${[...key.entryIds].join(",")}@${key.base}#${key.phase}`;
}

/**
 * The F6 QA-plan test-local scripted class map. The key is the ordered entry ids, the base
 * tree, and the phase (`classify` or `confirm`). The value is a sequence of scripted classes,
 * consumed one per dispatch for that key. A scripted class is written with
 * `store.recordRunQaResult` (the run_qa_results accessor, Task 2) and never onto `report.qa`.
 * `{ concluded: true }` finishes the run and writes no row, so a classify/confirm read of it
 * is the `missing_qa_result` case. `{ vanished: true }` records no run row at all, so the run
 * is gone. `{ live: true }` records a run with no row yet, so it can already have a row and
 * still be live once one lands. The map never spawns a model CLI or calls GitHub; the `store`
 * accessor is a getter so a test can pass `() => fakeDrain.store` and keep working after
 * `fakeDrain.reopen()`.
 */
export function createF6QaMap(store: () => Store) {
  const scripts = new Map<string, F6QaScripted[]>();
  let nextRunId = 1;

  function script(key: F6QaKey, entries: readonly F6QaScripted[]): void {
    const k = keyOf(key);
    scripts.set(k, [...(scripts.get(k) ?? []), ...entries]);
  }

  function pendingCount(key: F6QaKey): number {
    return scripts.get(keyOf(key))?.length ?? 0;
  }

  function classify(entry: F6QaScripted): ClassifiedQa {
    if (entry.class === "green") return { class: "green", tests_run: 1, failures: 0, failure_names: [] };
    if (entry.class === "real_red") return { class: "real_red", tests_run: entry.failures + 1, failures: entry.failures, failure_names: [...entry.failure_names] };
    return { class: "inconclusive", reason: entry.reason as InconclusiveReason };
  }

  /** Called by the dispatch port for a `classify`/`confirm` qa dispatch; consumes one scripted entry. */
  function dispatch(key: F6QaKey, at: number): F6QaDispatchResult {
    const k = keyOf(key);
    const queue = scripts.get(k);
    const next = queue?.shift();
    if (!next) throw new Error(`F6 qa map: no scripted class left for ${k}`);
    const runId = `f6-qa-${nextRunId++}`;
    // `vanished`: no run row at all, so the store sees this run id as gone (timeout, S20).
    if ("vanished" in next) return { runId };
    if ("live" in next) {
      // A live `dispatched` row with no class yet: the run exists but has not concluded, so
      // ports.wait (which reads status) must see "live", not "gone" (S21).
      store().insertRun({
        id: runId, role: "qa", requested_tier: "free-cloud", label: "f6-qa", tags: {},
        brief_path: "f6-qa-brief.md", checkout: "f6-checkout", cwd: "f6-cwd", timeout_s: 3600,
        created_at: at, status: "running",
      });
      return { runId };
    }
    const base: Parameters<Store["insertRun"]>[0] = {
      id: runId, role: "qa", requested_tier: "free-cloud", label: "f6-qa", tags: {},
      brief_path: "f6-qa-brief.md", checkout: "f6-checkout", cwd: "f6-cwd", timeout_s: 3600,
      created_at: at, status: "done", concluded_at: at,
    };
    store().insertRun(base);
    if ("concluded" in next) return { runId };
    const recordRunQaResult = (store() as unknown as { recordRunQaResult?(runId: string, qa: ClassifiedQa, at: number): unknown }).recordRunQaResult;
    if (typeof recordRunQaResult !== "function") throw new Error("F6 Store.recordRunQaResult is not implemented");
    recordRunQaResult(runId, classify(next), at);
    return { runId };
  }

  return { script, dispatch, pendingCount, keyOf };
}
