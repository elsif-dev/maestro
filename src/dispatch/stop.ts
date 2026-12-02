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
 * Builds and persists the report of a run on its ended attempt `judged`, then finishes its
 * worktree. Like the waiter's own conclusion, it does nothing when another waiter recorded a
 * newer attempt meanwhile (a rerun it is about to host) or the run is already concluded.
 */
async function concludeEnded(ctx: Ctx, id: string, judged: number, now: number): Promise<void> {
  const { store } = ctx;
  // Ended attempts' logs are final: parse them before taking the write lock (#137).
  const parsed = new Map(store.attempts(id).map(attempt => [attempt.n,
    runtimeFor(attempt.runtime).parse(existsSync(attempt.log_path) ? readFileSync(attempt.log_path, "utf8") : "")]));
  const concluded = store.tx(() => {
    const attempts = store.attempts(id);
    const last = attempts.at(-1);
    const run = store.getRun(id);
    if (!run || !last || last.n !== judged || last.exit_code === undefined) return false;
    attempts[attempts.length - 1] = resolveAttemptLoadVerdict(ctx, run, last);
    const report = buildReport(run, attempts, attempt => parsed.get(attempt.n)
      ?? runtimeFor(attempt.runtime).parse(existsSync(attempt.log_path) ? readFileSync(attempt.log_path, "utf8") : ""), ctx.cfg.mainCheckout, now);
    return concludeRun(store, id, { status: report.status, report }, now);
  });
  if (concluded) await finishWorktree(ctx, id);
}

/**
 * Concludes a run once the stop of its attempt `n` landed. A stopped attempt never reruns, so one
 * waiter step concludes it; without this, a stop whose caller never waits (the queue's bisect
 * takeover) leaves the row running (#408). The stop already landed, so a conclusion that fails
 * here is left to the next wait or stop.
 */
async function concludeStopped(ctx: Ctx, id: string, n: number): Promise<void> {
  if (ctx.store.attempts(id).at(-1)?.n !== n) return;
  await wait(ctx, [id], 0, { tasks: false }).catch(() => undefined);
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
      if (run.concluded_at === undefined && a) pending.push(concludeEnded(ctx, id, a.n, ctx.now()).catch(() => undefined));
      continue;
    }
    stopped.push(id);
    if (run.status === "waiting_lease" && a.launched_at === undefined) {
      pending.push((async () => {
        const why = userStopReason(reason);
        store.tx(() => store.casAttempt(id, a.n, { stop_requested_at: undefined }, { stop_requested_at: ctx.now(), stop_reason: why }));
        const current = store.getAttempt(id, a.n);
        if (!current) return;
        if (current.exit_code !== undefined) {
          await concludeEnded(ctx, id, a.n, ctx.now()).catch(() => undefined);
          return;
        }
        if (current.launched_at !== undefined) {
          // The lease was granted and the worker launched since the first read: stop it as live.
          await stopAttempt(store, id, a.n, why, ctx.now);
          deleteByRun(leaseDbPath(ctx.env, homedir), leaseDeps(ctx), id, a.n);
          store.casRun(id, {}, { lease_wait_until: null });
          await concludeStopped(ctx, id, a.n);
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
        await concludeEnded(ctx, id, a.n, now);
      })());
      continue;
    }
    pending.push((async () => {
      await stopAttempt(store, id, a.n, userStopReason(reason), ctx.now);
      deleteByRun(leaseDbPath(ctx.env, homedir), leaseDeps(ctx), id, a.n);
      store.casRun(id, {}, { lease_wait_until: null });
      await concludeStopped(ctx, id, a.n);
    })());
  }
  await Promise.all(pending);
  return { stopped, unknown, already_ended };
}
