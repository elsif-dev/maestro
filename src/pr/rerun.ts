import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { prClient } from "./github-pr.ts";
import { resolveRepo } from "./repo.ts";
import { readPr, worktreeOf, writePr } from "./state.ts";

/** Reruns failed GitHub Actions jobs for a named check, within its per-PR cap. */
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
  const check = (await client.checks(pull.head)).find((item) => item.name === o.check);
  if (!check || check.state !== "fail") throw new UsageError(`no failed check named ${o.check}`);
  if (check.workflow_run === undefined) throw new UsageError(`${o.check} is not a GitHub Actions check`);

  const reruns = pr.reruns[o.check] ?? 0;
  if (reruns >= cfg.pr.rerun_cap) throw new UsageError(`rerun cap reached for ${o.check}`);

  await client.rerunFailed(check.workflow_run);
  const nextReruns = reruns + 1;
  writePr(store, worktree, { ...pr, reruns: { ...pr.reruns, [o.check]: nextReruns } });
  return { check: o.check, workflow_run: check.workflow_run, reruns: nextReruns };
}
