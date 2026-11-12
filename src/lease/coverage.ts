import type { Store } from "../store/store.ts";
import type { BypassEventFilter, BypassOutcome, BypassRuntime } from "../store/store.ts";

export type BypassCounts = Record<BypassOutcome, number>;
export type BypassCoverageRow = {
  runtime: BypassRuntime;
  coverage: "observed" | "unobserved";
  counts: BypassCounts | null;
};
export type BypassFilter = BypassEventFilter;
export type BypassEvent = {
  at: number;
  runtime: BypassRuntime;
  outcome: BypassOutcome;
  checkout: string;
  command: string;
  runId?: string | null;
  toolUseId?: string | null;
};

const runtimes: readonly BypassRuntime[] = ["claude", "codex", "opencode", "grok"];

export function readBypassCoverage(store: Store, filter: BypassFilter = {}): BypassCoverageRow[] {
  const counts = store.bypassEvents.counts(filter);
  return runtimes.map((runtime) => runtime === "claude"
    ? { runtime, coverage: "observed", counts }
    : { runtime, coverage: "unobserved", counts: null });
}

export function appendBypassEvent(store: Store, event: BypassEvent): void {
  const latest = store.session.latest();
  store.bypassEvents.append({
    ...event,
    sessionId: latest?.finishedAt === undefined ? latest?.id ?? null : null,
  });
}
