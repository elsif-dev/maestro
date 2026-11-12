import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { concludeHostFailure, hostAttempt, runsDir, UsageError, type Ctx } from "../dispatch/launch.ts";
import { newRunId } from "../dispatch/ids.ts";
import { workerEnv } from "../runtimes/index.ts";
import { watch, WATCH_TIER } from "../runtimes/watch.ts";
import type { Attempt, Run, Store } from "../store/store.ts";
import { headOf } from "../worktree/worktree.ts";
import { resolveRepo } from "./repo.ts";
import { readPr, worktreeOf, writePr } from "./state.ts";

/**
 * Whether a push after the controller's watch `runId` is a CI fix round: its log's verdict is
 * `red`, or it has no verdict and is still running (an unseen verdict may be red, so skipping the
 * wait cannot dodge the cap). Any other verdict, an ended watch without one, or no recorded watch
 * (legacy state) is not.
 */
function fixRoundAfter(store: Store, runId: string | undefined): boolean {
  const run = runId === undefined ? undefined : store.getRun(runId);
  if (!run) return false;
  const attempt = store.getAttempt(run.id, 1);
  let verdict: string | undefined;
  try {
    if (attempt) verdict = (JSON.parse(watch.parse(readFileSync(attempt.log_path, "utf8")).result) as { verdict?: string }).verdict;
  } catch {
    verdict = undefined;
  }
  if (verdict !== undefined) return verdict === "red";
  return run.status === "pending" || run.status === "running" || run.status === "waiting_lease";
}

/**
 * Starts a `_pr-poll` watch run over the worktree's current PR. A fix round counts only when
 * HEAD moved since the controller's previous watch and that watch ended `red` or has no verdict
 * yet (see `fixRoundAfter`): pushes after a green or no_checks watch (merging main, answering a
 * review bounce) are not CI fix rounds.
 * `rounds: false` (the merge-queue worker) neither checks nor touches the controller's counter.
 */
export async function startWatch(
  ctx: Ctx,
  o: { cwd: string; intervalS?: number; appearS?: number; timeoutMin?: number; until?: "checks" | "merged"; tags?: Record<string, string>; rounds?: boolean },
): Promise<{ run_id: string; round: number; max_rounds: number; rerun_cap: number }> {
  const { cfg, store, env } = ctx;
  const worktree = worktreeOf(o.cwd, env);
  const pr = readPr(store, worktree);
  if (!pr) throw new UsageError("no PR for this worktree; run pr_create first");

  const head = headOf(worktree, env);
  const counted = o.rounds !== false;
  const fixPush = pr.watched_head !== undefined && pr.watched_head !== head && fixRoundAfter(store, pr.watched_run);
  const round = counted && fixPush ? pr.rounds + 1 : pr.rounds;
  if (counted && round > cfg.pr.max_rounds) throw new UsageError(`cap reached: ${cfg.pr.max_rounds} fix rounds`);

  const repo = resolveRepo(cfg, worktree, env);
  const intervalS = o.intervalS ?? cfg.pr.interval_s;
  const appearS = o.appearS ?? cfg.pr.appear_s;

  const now = ctx.now();
  const id = newRunId("pr-watch", now);
  const dir = runsDir(cfg);
  const timeout_s = Math.max(0, Math.round((o.timeoutMin ?? cfg.default_timeout_min) * 60));
  const rerunAfterArgs = Object.entries(pr.rerun_at ?? {}).flatMap(([name, ms]) => ["--rerun-after", `${name}=${ms}`]);
  const pollArgs = [
    "--repo", repo, "--pr", String(pr.number), "--head", head,
    "--interval", String(intervalS), "--appear", String(appearS), "--log-prefix", id,
    ...rerunAfterArgs,
    ...(o.until === "merged" ? ["--until-merged"] : []),
  ];
  const run: Run = {
    id,
    role: "pr-watch",
    requested_tier: WATCH_TIER,
    label: `PR #${pr.number}`,
    tags: o.tags ?? {},
    brief_path: join(dir, `${id}.brief.md`),
    checkout: worktree,
    cwd: worktree,
    timeout_s,
    deadline_at: now + timeout_s * 1000,
    created_at: now,
    status: "pending",
  };
  const attempt: Attempt = {
    run_id: id,
    n: 1,
    tier: WATCH_TIER,
    runtime: WATCH_TIER,
    model: "gh",
    argv: [...ctx.self, "_pr-poll", ...pollArgs],
    env: workerEnv(ctx.env, [...cfg.env_passthrough, "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"], id),
    mux: ctx.mux.name,
    log_path: join(dir, `${id}.1.jsonl`),
  };
  store.tx(() => {
    if (counted) writePr(store, worktree, { ...pr, rounds: round, watched_head: head, watched_run: id });
    writeFileSync(run.brief_path, JSON.stringify({ argv: pollArgs }));
    store.insertRun(run);
    store.insertAttempt(attempt);
  });
  try {
    await hostAttempt(ctx, run, attempt);
  } catch (e) {
    if (counted) writePr(store, worktree, pr);
    await concludeHostFailure(ctx, run);
    if (e instanceof Error) e.message = `${e.message} (run_id: ${run.id})`;
    throw e;
  }
  return { run_id: id, round, max_rounds: cfg.pr.max_rounds, rerun_cap: cfg.pr.rerun_cap };
}
