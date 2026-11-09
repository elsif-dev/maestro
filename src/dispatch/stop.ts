import { homedir } from "node:os";
import { stopAttempt, signalGroup, procStart } from "../runner/procs.ts";
import { leaseDbPath } from "../config/home.ts";
import { deleteByRun, readPrefixRow, type LeaseDeps } from "../lease/db.ts";
import { finishWorktree } from "../worktree/finish.ts";
import { concludeRun } from "./conclude.ts";
import { runtimeFor } from "../runtimes/index.ts";
import { existsSync, readFileSync } from "node:fs";
import { buildReport } from "./report.ts";
import type { Ctx } from "./launch.ts";

/** The stop reason stored for a user stop; never equal to an internal reason. */
export const userStopReason = (reason?: string): string => (reason ? `stop: ${reason}` : "stop");

function leaseDeps(ctx: Ctx): LeaseDeps {
  return (ctx as Ctx & { leaseDeps?: LeaseDeps }).leaseDeps ?? {
    env: ctx.env, homedir: () => ctx.env.HOME ?? "", now: ctx.now, procStart, bootId: () => {
      try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null; } catch { return null; }
    },
    readMounts: () => { try { return readFileSync("/proc/mounts", "utf8"); } catch { return null; } },
    fits: (live, request, cap) => cap === undefined || live.reduce((sum, row) => sum + row.width, 0) + request.width <= cap,
  };
}

/**
 * Stops each run's live attempt. `unknown` lists ids with no run;
 * `already_ended` those that had already ended, so there was nothing to stop.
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
        const attempts = store.attempts(id);
        const report = buildReport(store.getRun(id)!, attempts, attempt => runtimeFor(attempt.runtime).parse(existsSync(attempt.log_path) ? readFileSync(attempt.log_path, "utf8") : ""), ctx.cfg.mainCheckout, now);
        concludeRun(store, id, { status: report.status, report }, now);
        await finishWorktree(ctx, id);
      })());
      continue;
    }
    pending.push((async () => {
      await stopAttempt(store, id, a.n, userStopReason(reason), ctx.now);
      deleteByRun(leaseDbPath(ctx.env, homedir), leaseDeps(ctx), id, a.n);
      store.casRun(id, {}, { lease_wait_until: null });
    })());
  }
  await Promise.all(pending);
  return { stopped, unknown, already_ended };
}
