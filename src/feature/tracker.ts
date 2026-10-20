import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { findMainCheckout } from '../config/checkout.ts';
import type { IssueTracker, Ticket } from '../tracker/tracker.ts';
import type { Mirror } from './approve.ts';
import { FeatureError, listPrds, resolveRef, slugify, type FeatureRef } from './ref.ts';
import { deriveStage } from './stage.ts';
import { STAGE_LABELS, stageLabel } from './stages.ts';
import type { FinishHooks } from './finish.ts';

export { requireTracker, trackerFor } from '../tracker/select.ts';
export { TrackerError, TrackerUnavailable } from '../tracker/tracker.ts';

const errorLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!;
const stages = new Set<string>(STAGE_LABELS);
const oldStages = (labels: string[], next: string) => labels.filter(label => stages.has(label.toLowerCase()) && label.toLowerCase() !== next);

export function mirrorFor(tracker: IssueTracker | null): Mirror | undefined {
  if (!tracker) return undefined;
  return async ({ root, path, type, commit, ref, env }) => {
    if (!ref.issue || ref.kind === 'prd') return;
    const main = findMainCheckout(root);
    const base = execFileSync('git', ['-C', root, 'merge-base', 'HEAD', execFileSync('git', ['-C', main, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim()], { env, encoding: 'utf8' }).trim();
    const stage = deriveStage(root, ref, base, env).stage;
    const next = stageLabel(stage as Parameters<typeof stageLabel>[0]);
    const ticket = await tracker.get(ref.issue);
    await tracker.update(ticket.ref, { removeLabels: oldStages(ticket.labels, next), addLabels: [next] });
    await tracker.comment(ticket.ref, `${type} approved: ${path}@${commit}`);
  };
}

export function finishHooksFor(tracker: IssueTracker | null): FinishHooks {
  if (!tracker) return {};
  return { async onMerged(ref, mergeCommit, into) {
    if (ref.kind === 'prd' || !ref.issue) return null;
    try {
      const ticket = await tracker.get(ref.issue);
      await tracker.update(ticket.ref, { state: 'closed', removeLabels: oldStages(ticket.labels, 'stage:done'), addLabels: ['stage:done'] });
      await tracker.comment(ticket.ref, `Merged in ${mergeCommit} into ${into}`);
      return null;
    } catch (error) { return errorLine(error); }
  } };
}

function taskRef(root: string, ticket: Ticket): FeatureRef {
  const id = `T${ticket.ref.replace(/^#/, '')}`;
  const marker = ticket.body.match(/\bPRD:\s+(\.maestro\/docs\/prd\/[^\s@]+\.md)@[0-9a-f]+\s+F\d+\b/i);
  const prd = marker ? listPrds(root).find(item => item.path === join(root, marker[1]!))?.prd ?? 'tasks' : 'tasks';
  const slug = slugify(ticket.title, id.toLowerCase());
  const name = `${id}-${slug}`;
  return { kind: 'feature', prd, prdPath: listPrds(root).find(item => item.prd === prd)?.path ?? '',
    id, title: ticket.title, slug, key: `${prd}/${name}`, folder: `.maestro/docs/features/${prd}/${name}`,
    branch: `feat/${prd}-${id.toLowerCase()}-${slug}`, issue: ticket.ref };
}

export async function resolveIssueRef(tracker: IssueTracker, root: string, ref: string): Promise<FeatureRef> {
  const task = /^T([1-9]\d*)$/i.exec(ref);
  const ticket = await tracker.get(task ? `#${task[1]}` : ref);
  if (task) return taskRef(root, ticket);
  const marker = ticket.body.match(/\bPRD:\s+(\.maestro\/docs\/prd\/[^\s@]+\.md)@[0-9a-f]+\s+(F\d+)\b/i);
  if (!marker) throw new FeatureError('not_found', `${ticket.ref} has no PRD marker`);
  const prd = listPrds(root).find(item => item.path === join(root, marker[1]!));
  if (!prd) throw new FeatureError('not_found', `no PRD ${basename(marker[1]!)}`);
  const feature = resolveRef(root, `${prd.prd} ${marker[2]}`);
  return { ...feature, issue: ticket.ref };
}
