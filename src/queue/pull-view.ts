import type { Ctx } from "../dispatch/launch.ts";
import { prClient } from "../pr/github-pr.ts";
import { resolveRepo } from "../pr/repo.ts";

export type PullView = { merged: boolean; state: "open" | "closed"; mergeSha: string | null };

/** A resolved `get` is the three pull fields. A throw is `"unavailable"`, not `merged: false`. */
export async function readPullView(
  pr: number,
  get: (pr: number) => Promise<PullView>,
): Promise<PullView | "unavailable"> {
  try {
    const view = await get(pr);
    return { merged: view.merged, state: view.state, mergeSha: view.mergeSha };
  } catch {
    return "unavailable";
  }
}

/** Closes over `ctx` for the driver. Tests inject `get` and never call this. */
export function productionPull(ctx: Ctx): (pr: number) => Promise<PullView | "unavailable"> {
  return pr => readPullView(pr, n => prClient({
    repo: resolveRepo(ctx.cfg, ctx.cfg.mainCheckout, ctx.env),
    env: ctx.env,
  }).get(n));
}
