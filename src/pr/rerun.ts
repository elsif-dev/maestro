import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { prClient } from "./github-pr.ts";
import { resolveRepo } from "./repo.ts";
import { readPr, worktreeOf, writePr } from "./state.ts";

/**
 * Reruns failed GitHub Actions jobs for a named check, within its per-PR cap.
 * `rerun-failed-jobs` reruns every currently failed job in the workflow run, so every
 * failed check sharing that run gets its rerun count and `rerun_at` bumped too, and the
 * call is refused if any of them is already at the cap.
 */
export async function prRerun(
  ctx: Ctx,
  o: { cwd: string; check: string; bin?: string },
): Promise<{ check: string; workflow_run: number; reruns: number }> {
  const { cfg, env, store } = ctx;
  const worktree = worktreeOf(o.cwd, env);
  const pr = readPr(store, worktree);
  if (!pr) throw new UsageError("no PR for this worktree; run pr_create first");

  const client = prClient({ repo: resolveRepo(cfg, worktree, env), env, bin: o.bin });
  const pull = await client.get(pr.number);
  const checks = await client.checks(pull.head);
  const check = checks.find((item) => item.name === o.check);
  if (!check || check.state !== "fail") throw new UsageError(`no failed check named ${o.check}`);
  if (check.workflow_run === undefined) throw new UsageError(`${o.check} is not a GitHub Actions check`);

  const siblings = checks.filter((c) => c.state === "fail" && c.workflow_run === check.workflow_run);
  for (const c of siblings) {
    if ((pr.reruns[c.name] ?? 0) >= cfg.pr.rerun_cap) throw new UsageError(`rerun cap reached for ${c.name}`);
  }

  await client.rerunFailed(check.workflow_run);
  const now = ctx.now();
  const reruns = { ...pr.reruns };
  const rerun_at = { ...pr.rerun_at };
  for (const c of siblings) {
    reruns[c.name] = (pr.reruns[c.name] ?? 0) + 1;
    rerun_at[c.name] = now;
  }
  writePr(store, worktree, { ...pr, reruns, rerun_at });
  return { check: o.check, workflow_run: check.workflow_run, reruns: reruns[o.check]! };
}
