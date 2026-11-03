import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { prClient } from "./github-pr.ts";
import { resolveRepo } from "./repo.ts";
import { readPr, worktreeOf, writePr } from "./state.ts";

/**
 * Reruns failed GitHub Actions jobs for a named check, within its per-PR cap.
 * `rerun-failed-jobs` reruns every currently failed job in the workflow run, so every
 * failed check sharing that run gets its rerun count and `rerun_at` bumped too, and the
 * call is refused if any of them is already at the cap.
 *
 * A check pending longer than `pr.stuck_s` (a lost runner) is recovered instead: cancel,
 * force-cancel as a fallback, wait for the run to complete, then rerun the whole run. A check
 * already concluded `cancelled` (a retry after the wait timed out) also gets a full rerun.
 * When GitHub refuses or the run is still cancelling, it throws without recording, so a
 * retry is safe.
 */
export async function prRerun(
  ctx: Ctx,
  o: { cwd: string; check: string; bin?: string },
  options: { sleep?: (ms: number) => Promise<void>; waitMs?: number; pollMs?: number } = {},
): Promise<{ check: string; workflow_run: number; reruns: number; cancelled?: "cancel" | "force-cancel" }> {
  const { cfg, env, store } = ctx;
  const worktree = worktreeOf(o.cwd, env);
  const pr = readPr(store, worktree);
  if (!pr) throw new UsageError("no PR for this worktree; run pr_create first");

  const client = prClient({ repo: resolveRepo(cfg, worktree, env), env, bin: o.bin });
  const pull = await client.get(pr.number);
  const checks = await client.checks(pull.head);
  const check = checks.find((item) => item.name === o.check);
  if (!check) throw new UsageError(`no failed check named ${o.check}`);
  if (check.state === "pass") throw new UsageError(`no failed check named ${o.check}`);
  if (check.workflow_run === undefined) throw new UsageError(`${o.check} is not a GitHub Actions check`);

  const stuck = check.state === "pending" && check.started_at !== undefined
    && ctx.now() - Date.parse(check.started_at) >= cfg.pr.stuck_s * 1000;
  if (check.state === "pending" && !stuck) {
    const age = check.started_at ? Math.max(0, Math.floor((ctx.now() - Date.parse(check.started_at)) / 60_000)) : 0;
    throw new UsageError(`${o.check} is still running (started ${age}m ago); pr_rerun only cancels runs stuck longer than ${cfg.pr.stuck_s}s`);
  }
  // A cancelled run's jobs conclude `cancelled`, not `failure`, and rerun-failed-jobs is not
  // guaranteed to restart them, so a stuck run, or one a previous call already cancelled, gets a
  // full rerun. That restarts every job in the run, passing ones included, so all count.
  const fullRerun = stuck || check.conclusion === "cancelled";
  const siblings = checks.filter((c) => (fullRerun || c.state === "fail") && c.workflow_run === check.workflow_run);
  for (const c of siblings) {
    if ((pr.reruns[c.name] ?? 0) >= cfg.pr.rerun_cap) throw new UsageError(`rerun cap reached for ${c.name}`);
  }

  let cancelled: "cancel" | "force-cancel" | undefined;
  if (stuck) {
    let cancelError: unknown;
    try {
      await client.cancelRun(check.workflow_run);
      cancelled = "cancel";
    } catch (error) {
      if (/HTTP 409/.test((error as Error).message)) cancelled = "cancel";
      else {
        cancelError = error;
        try {
          await client.forceCancelRun(check.workflow_run);
          cancelled = "force-cancel";
        } catch (forceError) {
          throw new UsageError(`GitHub refused to cancel workflow run ${check.workflow_run}: ${(cancelError as Error).message}; force-cancel: ${(forceError as Error).message}. Retry pr_rerun later`);
        }
      }
    }
  }
  if (fullRerun) {
    // Wait for the run itself, not just this check: a job can read `cancelled` while the run is
    // still cancelling, and GitHub refuses to rerun an active run.
    const started = ctx.now(), waitMs = options.waitMs ?? 120_000, pollMs = options.pollMs ?? 5_000;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    while (true) {
      if ((await client.run(check.workflow_run)).status === "completed") break;
      if (ctx.now() - started >= waitMs) throw new UsageError(`workflow run ${check.workflow_run} is still cancelling; retry pr_rerun later`);
      await sleep(Math.min(pollMs, waitMs - (ctx.now() - started)));
    }
    try {
      await client.rerunAll(check.workflow_run);
    } catch (error) {
      throw new UsageError(`GitHub refused to rerun workflow run ${check.workflow_run}: ${(error as Error).message}. Retry pr_rerun later`);
    }
  } else {
    await client.rerunFailed(check.workflow_run);
  }
  const now = ctx.now();
  const reruns = { ...pr.reruns };
  const rerun_at = { ...pr.rerun_at };
  for (const c of siblings) {
    reruns[c.name] = (pr.reruns[c.name] ?? 0) + 1;
    rerun_at[c.name] = now;
  }
  writePr(store, worktree, { ...pr, reruns, rerun_at });
  return { check: o.check, workflow_run: check.workflow_run, reruns: reruns[o.check]!, ...(cancelled ? { cancelled } : {}) };
}
