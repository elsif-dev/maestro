import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { findMainCheckout } from "../config/checkout.ts";
import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { namedWorktreePath, startWork } from "../worktree/manage.ts";
import { serve } from "../serve/lifecycle.ts";
import { featureRoot } from "./surface.ts";
import { deriveStage } from "./stage.ts";
import { resolveRef, type FeatureRef } from "./ref.ts";

export type StartHooks = { onStarted?: (ref: FeatureRef) => Promise<string | null> };
export type StartResult = {
  ref: FeatureRef;
  path: string;
  controller: "started" | { command: string };
  url: string | null;
  existing: boolean;
  stage?: string;
  warning?: string;
};

export const startDeps = { startWork, serve };

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export async function startFeature(ctx: Ctx, o: { cwd: string; ref: string; hooks?: StartHooks }): Promise<StartResult> {
  const root = realpathSync(git(o.cwd, ctx.env, "rev-parse", "--show-toplevel"));
  const main = realpathSync(findMainCheckout(root));
  if (root !== main) throw new UsageError("run feature start from the main checkout");
  const ref = resolveRef(main, o.ref);
  const path = namedWorktreePath(main, ref.branch);
  if (existsSync(path)) {
    const info = featureRoot(path, ctx.env);
    const stage = deriveStage(path, ref, info.base, ctx.env).stage;
    return { ref, path, controller: "started", url: null, existing: true, stage };
  }

  const started = await startDeps.startWork(ctx, { branch: ref.branch, prompt: `/feature-start ${o.ref}, continuing a hand-off.` });
  let url: string | null = null;
  let warning: string | undefined;
  try { url = (await startDeps.serve(ctx, { cwd: started.path })).url; }
  catch (error) { warning = error instanceof Error ? error.message : String(error); }
  if (o.hooks?.onStarted) {
    const hookWarning = await o.hooks.onStarted(ref);
    if (hookWarning) warning = warning ? `${warning}; ${hookWarning}` : hookWarning;
  }
  return { ref, path: started.path, controller: started.controller, url, existing: false, ...(warning ? { warning } : {}) };
}
