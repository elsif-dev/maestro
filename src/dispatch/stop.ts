import { homedir } from "node:os";
import { stopAttempt, signalGroup, procStart, bootId, readMounts } from "../runner/procs.ts";
import { leaseDbPath } from "../config/home.ts";
import { deleteByRun, readPrefixRow, type LeaseDeps } from "../lease/db.ts";
import { finishWorktree } from "../worktree/finish.ts";
import { concludeRun } from "./conclude.ts";
import { wait } from "./wait.ts";
import { runtimeFor } from "../runtimes/index.ts";
import { existsSync, readFileSync } from "node:fs";
import { buildReport } from "./report.ts";
import { resolveAttemptLoadVerdict } from "./load-finalize.ts";
import type { Ctx } from "./launch.ts";
import { realHostProbe } from "../routing/probe.ts";

/** The stop reason stored for a user stop; never equal to an internal reason. */
export const userStopReason = (reason?: string): string => (reason ? `stop: ${reason}` : "stop");

function leaseDeps(ctx: Ctx): LeaseDeps {
  return (ctx as Ctx & { leaseDeps?: LeaseDeps }).leaseDeps ?? {
    env: ctx.env, homedir: () => ctx.env.HOME ?? "", now: ctx.now, procStart, bootId,
    readMounts,
    hostProbe: realHostProbe(),
  };
}

/**
 * Builds and persists the report of a run whose last attempt has ended, then finishes its
 * worktree. A no-op once concluded: `concludeRun` claims the conclusion exactly once.
 */
async function concludeEnded(ctx: Ctx, id: string, now: number): Promise<void> {
  const { store } = ctx;
  const attempts = store.attempts(id);
  if (attempts.length) attempts[attempts.length - 1] = resolveAttemptLoadVerdict(ctx, store.getRun(id)!, attempts.at(-1)!);
  const report = buildReport(store.getRun(id)!, attempts, attempt => runtimeFor(attempt.runtime).parse(existsSync(attempt.log_path) ? readFileSync(attempt.log_path, "utf8") : ""), ctx.cfg.mainCheckout, now);
  concludeRun(store, id, { status: report.status, report }, now);
  await finishWorktree(ctx, id);
}

/**
 * Stops each run's live attempt. `unknown` lists ids with no run;
 * `already_ended` those that had already ended, so there was nothing to stop. An ended run that
 * no waiter concluded (its controller died first) is concluded here, so the conclusion `status`
 * already reports is persisted and nothing keeps treating the row as live (#408).
 */
export async function stop(ctx: Ctx, ids: string[], reason?: string): Promise<{ stopped: string[]; unknown: string[]; already_ended: string[] }> {
  const { store } = ctx;
  const stopped: string[] = [];
  const unknown: string[] = [];
  const already_ended: string[] = [];
  const pending: Promise<void>[] = [];
  for (const id of ids) {
    const run = store.getRun(id);
    if (!run) {
      unknown.push(id);
      continue;
    }
    const a = store.attempts(id).at(-1);
    if (run.concluded_at !== undefined || !a || a.exit_code !== undefined) {
      already_ended.push(id);
      if (run.concluded_at === undefined && a) pending.push(concludeEnded(ctx, id, ctx.now()).catch(() => undefined));
      continue;
    }
    stopped.push(id);
    if (run.status === "waiting_lease" && a.launched_at === undefined) {
      pending.push((async () => {
        const why = userStopReason(reason);
        store.tx(() => store.casAttempt(id, a.n, { stop_requested_at: undefined }, { stop_requested_at: ctx.now(), stop_reason: why }));
        const current = store.getAttempt(id, a.n);
        if (!current || current.exit_code !== undefined) return;
        if (current.launched_at !== undefined) {
          await stopAttempt(store, id, a.n, why, ctx.now);
          deleteByRun(leaseDbPath(ctx.env, homedir), leaseDeps(ctx), id, a.n);
          store.casRun(id, {}, { lease_wait_until: null });
          return;
        }
        const db = leaseDbPath(ctx.env, homedir), deps = leaseDeps(ctx);
        const row = readPrefixRow(db, deps, id, a.n);
        deleteByRun(db, deps, id, a.n);
        if (row && procStart(row.holderPid) === row.holderStart) {
          signalGroup(row.holderPid, "SIGTERM", row.holderStart);
          await new Promise<void>(resolve => setTimeout(resolve, 1000));
          signalGroup(row.holderPid, "SIGKILL", row.holderStart);
        }
        const now = ctx.now();
        const waitStarted = store.getRun(id)?.lease_wait_started_at;
        const waitMs = waitStarted == null ? 0 : Math.max(0, now - waitStarted);
        store.casAttempt(id, a.n, { exit_code: undefined }, { exit_code: 137, ended_at: now });
        store.casRun(id, {}, { lease_wait_ms: (store.getRun(id)?.lease_wait_ms ?? 0) + waitMs, lease_wait_until: null });
        await concludeEnded(ctx, id, now);
      })());
      continue;
    }
    pending.push((async () => {
      await stopAttempt(store, id, a.n, userStopReason(reason), ctx.now);
      deleteByRun(leaseDbPath(ctx.env, homedir), leaseDeps(ctx), id, a.n);
      store.casRun(id, {}, { lease_wait_until: null });
      // A stopped attempt never reruns, so one waiter step concludes it now. Without it, a stop
      // whose caller never waits (the queue's bisect takeover) leaves the row running (#408).
      // The stop already landed; a conclusion that fails here is retried by the next wait or stop.
      if (store.attempts(id).at(-1)?.n === a.n) await wait(ctx, [id], 0, { tasks: false }).catch(() => undefined);
    })());
  }
  await Promise.all(pending);
  return { stopped, unknown, already_ended };
}
