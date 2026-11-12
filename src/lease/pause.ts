import type { Store } from "../store/store.ts";

type ExplicitQueueRow = {
  run_id: string | null;
  attempt_n: number | null;
  kind: string;
  state: string;
  enqueued_at: number;
  position?: number;
};

export type ExplicitPauseSnapshot = {
  holders?: unknown[];
  queue?: ExplicitQueueRow[];
};

export type ExplicitPauseView = {
  rows: ExplicitQueueRow[];
  head?: ExplicitQueueRow;
  earliestEnqueuedAt?: number;
};

export function explicitPauseView(summary: ExplicitPauseSnapshot, runId: string, attemptN: number): ExplicitPauseView {
  const rows = (summary.queue ?? []).filter((row) =>
    row.kind === "explicit" && row.state === "queued" && row.run_id === runId && row.attempt_n === attemptN);
  const earliest = rows.reduce<number | undefined>((min, row) => min === undefined ? row.enqueued_at : Math.min(min, row.enqueued_at), undefined);
  return { rows, ...(rows[0] ? { head: rows[0] } : {}), ...(earliest === undefined ? {} : { earliestEnqueuedAt: earliest }) };
}

type PauseColumns = {
  lease_wait_started_at: number | null;
  lease_pause_attempt_n: number | null;
  lease_pause_accounted_until: number | null;
};

export function accountExplicitPause(
  store: Store,
  runId: string,
  attemptN: number,
  view: ExplicitPauseView,
  now: number,
  opts: { finish?: boolean } = {},
): void {
  const attempt = store.getAttempt(runId, attemptN);
  if (attempt?.launched_at === undefined) return;

  store.tx(() => {
    for (let tries = 0; tries < 2; tries++) {
      const run = store.getRun(runId);
      if (!run || run.status === "waiting_lease") return;
      const current: PauseColumns = {
        lease_wait_started_at: run.lease_wait_started_at ?? null,
        lease_pause_attempt_n: run.lease_pause_attempt_n ?? null,
        lease_pause_accounted_until: run.lease_pause_accounted_until ?? null,
      };
      const open = current.lease_wait_started_at !== null && current.lease_pause_attempt_n !== null;
      const partial = (current.lease_wait_started_at === null) !== (current.lease_pause_attempt_n === null);
      const foreign = open && current.lease_pause_attempt_n !== attemptN;
      let waitDelta = 0;
      let deadlineDelta = 0;
      let origin = current.lease_wait_started_at;
      let owner = current.lease_pause_attempt_n;
      let mark = current.lease_pause_accounted_until;
      let clearedPair = false;

      if (opts.finish) {
        if (open && !foreign) {
          const floor = mark ?? origin!;
          waitDelta = deadlineDelta = Math.max(0, now - floor);
          mark = now;
          origin = owner = null;
        } else if (partial || foreign) {
          origin = owner = null;
        } else return;
      } else {
        if (partial || foreign) {
          clearedPair = true;
          origin = owner = null;
        } else if (open) {
          if (!view.rows.length) {
            const floor = mark ?? origin!;
            waitDelta = deadlineDelta = Math.max(0, now - floor);
            mark = now;
            origin = owner = null;
          } else {
            // This guard is reapplied after either iteration's fresh read.
            if (mark !== null && mark >= now) return;
            const floor = mark ?? origin!;
            waitDelta = deadlineDelta = Math.max(0, now - floor);
            mark = now;
          }
        }

        if (origin === null && owner === null && view.rows.length) {
          const enqueued = view.earliestEnqueuedAt!;
          if (mark === null || enqueued > mark) {
            const delta = Math.max(0, now - enqueued);
            waitDelta += delta;
            deadlineDelta += delta;
            origin = enqueued;
            owner = attemptN;
            mark = now;
          } else if (!clearedPair && mark < now) {
            const delta = Math.max(0, now - mark);
            waitDelta += delta;
            deadlineDelta += delta;
            origin = enqueued;
            owner = attemptN;
            mark = now;
          }
        }
        if (origin === current.lease_wait_started_at && owner === current.lease_pause_attempt_n &&
            mark === current.lease_pause_accounted_until && waitDelta === 0) return;
      }

      const set = {
        lease_wait_started_at: origin,
        lease_pause_attempt_n: owner,
        lease_pause_accounted_until: mark,
        ...(waitDelta ? { lease_wait_ms: (run.lease_wait_ms ?? 0) + waitDelta } : {}),
        ...(deadlineDelta && run.deadline_at !== undefined && run.deadline_at !== null
          ? { deadline_at: run.deadline_at + deadlineDelta } : {}),
      };
      if (store.casRun(runId, current, set)) return;
    }
  });
}
