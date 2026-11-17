import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { findMainCheckout } from "../config/checkout.ts";
import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { namedWorktreePath, startWork } from "../worktree/manage.ts";
import { serve } from "../serve/lifecycle.ts";
import { featureRoot } from "./surface.ts";
import { deriveStage } from "./stage.ts";
import { gateReaderFromStore } from './ux-gate.ts';
import { FeatureError, isIssueRef, resolveRef, type FeatureRef } from "./ref.ts";
import { requireTracker, resolveIssueRef, TrackerError, TrackerUnavailable } from "./tracker.ts";

export type StartHooks = { onStarted?: (ref: FeatureRef) => Promise<string | null> };
export type StartResult = {
  ref: FeatureRef;
  path: string;
  controller: "started" | "existing" | { command: string };
  url: string | null;
  docs_url: string | null;
  existing: boolean;
  stage?: string;
  warning?: string;
  hint?: string;
};

export const startDeps = { startWork, serve };

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export async function startFeature(ctx: Ctx, o: { cwd: string; ref: string; hooks?: StartHooks; reportTo?: string }): Promise<StartResult> {
  const root = realpathSync(git(o.cwd, ctx.env, "rev-parse", "--show-toplevel"));
  const main = realpathSync(findMainCheckout(root));
  if (root !== main) throw new UsageError("run feature start from the main checkout");
  if (isIssueRef(o.ref) && ctx.cfg.issue_tracker?.kind === 'none') {
    throw new FeatureError('not_found', 'issue refs need issue tracking; use F<n> or "<prd> F<n>"');
  }
  const ref = isIssueRef(o.ref)
    ? await resolveIssueRef(requireTracker(ctx.cfg, { env: ctx.env }), main, o.ref) : resolveRef(main, o.ref);
  const path = namedWorktreePath(main, ref.branch);
  if (existsSync(path)) {
    const info = featureRoot(path, ctx.env);
    const stage = deriveStage(path, ref, info.base, ctx.env, gateReaderFromStore(ctx.store)).stage;
    let url: string | null = null;
    try { url = (await startDeps.serve(ctx, { cwd: path })).url; } catch { /* Leave url null if serve fails. */ }
    const hint = `if no controller is running there, start one with maestro start ${ref.branch} --reopen`;
    return { ref, path, controller: "existing", url, docs_url: url ? `${url}/docs/` : null, existing: true, stage, hint };
  }

  const options = { branch: ref.branch, prompt: `/feature-start ${o.ref}, continuing a hand-off.`, ...(o.reportTo ? { reportTo: o.reportTo } : {}) };
  let claimWarning: string | undefined;
  let started: Awaited<ReturnType<typeof startWork>>;
  try {
    started = await startDeps.startWork(ctx, { ...options, ...(ref.issue ? { issue: ref.issue, issueLabels: ["stage:design"] } : {}) });
  } catch (error) {
    const retryable = error instanceof TrackerUnavailable ||
      (error instanceof TrackerError && (error.code === 'off' || error.code === 'rate_limited' || error.code === 'no_repo'));
    if (!ref.issue || !retryable || existsSync(path)) throw error;
    claimWarning = `issue ${ref.issue} was not claimed: ${error.message.split('\n')[0]}`;
    started = await startDeps.startWork(ctx, options);
  }
  let url: string | null = null;
  let warning: string | undefined;
  try { url = (await startDeps.serve(ctx, { cwd: started.path })).url; }
  catch (error) { warning = error instanceof Error ? error.message : String(error); }
  if (started.issue && !started.issue.claimed) claimWarning = `issue ${started.issue.ref} was not claimed: ${started.issue.error ?? 'unknown error'}`;
  warning = [warning, claimWarning].filter(Boolean).join('; ') || undefined;
  if (o.hooks?.onStarted) {
    const hookWarning = await o.hooks.onStarted(ref);
    if (hookWarning) warning = warning ? `${warning}; ${hookWarning}` : hookWarning;
  }
  return { ref, path: started.path, controller: started.controller, url, docs_url: url ? `${url}/docs/` : null, existing: false, ...(warning ? { warning } : {}) };
}
