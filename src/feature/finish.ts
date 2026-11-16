import { realpathSync } from 'node:fs';
import { findMainCheckout } from '../config/checkout.ts';
import type { Ctx } from '../dispatch/launch.ts';
import { stopServe } from '../serve/lifecycle.ts';
import { removeNamedWorktree } from '../worktree/manage.ts';
import { git, isDirty } from '../worktree/worktree.ts';
import { FeatureError, isIssueRef, type FeatureRef } from './ref.ts';
import { deriveStage } from './stage.ts';
import { gateReaderFromStore } from './ux-gate.ts';
import { featureRoot, refFor } from './surface.ts';
import { finishHooksFor, requireTracker, resolveIssueRef, trackerFor } from './tracker.ts';

export type FinishHooks = { onMerged?: (ref: FeatureRef, mergeCommit: string, into: string) => Promise<string | null> };
export type FinishResult = { ref: FeatureRef; into: string; merge: string; removed: boolean; cleanup?: string; warning?: string };

export const finishDeps = { stopServe, removeNamedWorktree };

export async function finishFeature(ctx: Ctx, o: { cwd: string; ref?: string; hooks?: FinishHooks }): Promise<FinishResult> {
  const info = featureRoot(o.cwd, ctx.env);
  const main = realpathSync(findMainCheckout(info.root));
  const root = realpathSync(info.root);
  const ref = o.ref && isIssueRef(o.ref)
    ? await resolveIssueRef(requireTracker(ctx.cfg, { env: ctx.env }), root, o.ref)
    : await refFor(root, ctx.env, o.ref, new Date(ctx.now()).toISOString().slice(0, 10));
  if (root === main || info.branch !== ref.branch) throw new FeatureError('gate', `finish requires the ${ref.branch} worktree`);

  const stage = deriveStage(root, ref, info.base, ctx.env, gateReaderFromStore(ctx.store));
  const required = ref.kind === 'prd' ? 'merge' : 'finish';
  if (stage.stage !== required) throw new FeatureError('gate', `stage is ${stage.stage}: ${stage.reason}`);
  if (isDirty(root, ctx.env)) {
    const files = git(root, ctx.env, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).map(line => line.slice(3));
    throw new FeatureError('gate', `commit or discard changes first: ${files.join(', ')}`);
  }

  let into: string;
  try {
    into = git(main, ctx.env, 'symbolic-ref', '--short', '-q', 'HEAD');
    if (!into || isDirty(main, ctx.env)) throw new Error('dirty or detached');
  } catch { throw new FeatureError('gate', 'main checkout must be clean and on a branch'); }

  try {
    git(main, ctx.env, 'merge', '--no-ff', ref.branch, '-m', `Merge ${ref.branch}: ${ref.title}`);
  } catch (error) {
    const conflicts = git(main, ctx.env, 'diff', '--name-only', '--diff-filter=U').length > 0;
    try { git(main, ctx.env, 'merge', '--abort'); } catch { /* Git did not start a merge. */ }
    if (conflicts) throw new FeatureError('gate', `merge conflicts with main; merge main into ${ref.branch}, resolve, and run finish again`);
    const firstLine = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    throw new FeatureError('gate', `merge failed: ${firstLine}`);
  }
  const merge = git(main, ctx.env, 'rev-parse', 'HEAD');
  await finishDeps.stopServe(ctx, { cwd: root });
  let removed = true;
  let cleanup: string | undefined;
  let releaseWarning: string | undefined;
  try {
    const result = await finishDeps.removeNamedWorktree(ctx, { branch: ref.branch });
    if (result.issue_released === false) releaseWarning = `could not release ${ref.issue ?? 'issue'}`;
  }
  catch (error) { removed = false; cleanup = error instanceof Error ? error.message : String(error); }
  let warning: string | undefined;
  if (o.hooks?.onMerged) warning = await o.hooks.onMerged(ref, merge, into) ?? undefined;
  else if (ref.kind !== 'prd' && ref.issue) {
    try { warning = await finishHooksFor(trackerFor(ctx.cfg, { env: ctx.env })).onMerged?.(ref, merge, into) ?? undefined; }
    catch (error) { warning = error instanceof Error ? error.message : String(error); }
  }
  warning = [releaseWarning, warning].filter(Boolean).join('; ') || undefined;
  return { ref, into, merge, removed, ...(cleanup ? { cleanup } : {}), ...(warning ? { warning } : {}) };
}
