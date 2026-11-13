import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { planTasks } from './check.ts';
import { parseDoc, section, tableIn, type Doc, type DocType, type Status } from './doc.ts';
import { changedSinceApproval, taskCommits } from './history.ts';
import { isIssueRef, type FeatureRef } from './ref.ts';
import { readReadinessState, readSignoff, scenarios, signoffGate } from './signoff.ts';
import { UsageError } from '../dispatch/launch.ts';
import type { FeatureStage, PrdStage } from './stages.ts';

export type DocState = { type: DocType; path: string; status: Status | null; changed: boolean };
export type StageReport = {
  ref: FeatureRef;
  track: 'prd' | 'feature';
  stage: PrdStage | FeatureStage;
  docs: DocState[];
  userVisible: boolean | null;
  openTasks: number[];
  blocking: string[];
  reason: string;
};

export function deriveStage(root: string, ref: FeatureRef, base: string, env: Record<string, string>): StageReport {
  const docs: DocState[] = [];
  const isTask = ref.kind === 'feature' && (ref.id?.toUpperCase().startsWith('T') ?? false);
  const report: StageReport = { ref, track: ref.kind, stage: ref.kind === 'prd' ? 'discover' : isTask ? 'qa-plan' : 'design', docs, userVisible: isTask ? false : null, openTasks: [], blocking: [], reason: '' };
  const read = (path: string, type: DocType): Doc | null => {
    const relPath = relative(root, path);
    if (!existsSync(path)) {
      docs.push({ type, path: relPath, status: null, changed: false });
      return null;
    }
    const doc = parseDoc(relPath, readFileSync(path, 'utf8'));
    docs.push({ type, path: relPath, status: doc.status, changed: changedSinceApproval(root, relPath, type, ref.key, env) });
    return doc;
  };
  const ready = (type: DocType) => docs.find((doc) => doc.type === type)?.status === 'Approved'
    && !docs.find((doc) => doc.type === type)?.changed;
  const stop = (stage: StageReport['stage'], reason: string, blocking: string[] = []): StageReport => {
    report.stage = stage;
    report.reason = reason;
    report.blocking = blocking;
    return report;
  };
  const reason = (type: DocType): string => {
    const state = docs.find((doc) => doc.type === type)!;
    const name = state.path.split('/').at(-1)!;
    return `${name} ${state.changed ? 'changed since approval' : state.status === null ? 'is missing' : 'is not Approved'}.`;
  };

  if (ref.kind === 'prd') {
    const notes = ref.prdPath.replace(/\.md$/, '.notes.md');
    const notesDoc = read(notes, 'notes');
    if (!notesDoc) return stop('discover', reason('notes'));
    const prd = read(ref.prdPath, 'prd');
    if (!prd) return stop('draft', reason('prd'));
    if (!ready('prd')) return stop('review', reason('prd'));
    const subfeatures = section(prd, 'Sub-features');
    const table = subfeatures && tableIn(prd, subfeatures);
    const issue = table?.header.findIndex((cell) => cell.toLowerCase() === 'issue') ?? -1;
    const missing = table?.rows.filter((row) => issue < 0 || !isIssueRef(row.cells[issue]?.trim() ?? '')) ?? [];
    if (missing.length) return stop('backlog', `Sub-features ${missing.map((row) => row.cells[0]).join(', ')} need an Issue.`, missing.map((row) => row.cells[0] ?? ''));
    return stop('merge', 'PRD is approved and every Sub-features row has an Issue.');
  }

  const folder = join(root, ref.folder!);
  if (!isTask) {
    const architecture = read(join(folder, 'architecture.md'), 'architecture');
    if (!architecture) return stop('design', reason('architecture'));
    report.userVisible = /^yes\b/i.test(architecture.fields['user-visible']?.value ?? '');
    if (report.userVisible) {
      read(join(folder, 'ux.md'), 'ux');
      if (!ready('ux')) return stop('ux', reason('ux'));
    }
    if (!ready('architecture')) return stop('hld', reason('architecture'));
  }
  const qaPlan = read(join(folder, 'qa-plan.md'), 'qa-plan');
  if (!ready('qa-plan')) return stop('qa-plan', reason('qa-plan'));
  const plan = read(join(folder, 'plan.md'), 'plan');
  if (!ready('plan')) return stop('plan', reason('plan'));
  const completed = taskCommits(root, base, env);
  report.openTasks = planTasks(plan!).map((task) => task.n).filter((n) => !completed.has(n));
  if (report.openTasks.length) return stop('build', `Plan tasks ${report.openTasks.join(', ')} need commits.`, report.openTasks.map(String));
  const signoff = read(join(folder, 'signoff.md'), 'signoff');
  if (!signoff) return stop('verify', reason('signoff'));
  if (scenarios(qaPlan!).some(row => row.userFacing)
    && readReadinessState(readFileSync(join(folder, 'signoff.md'), 'utf8')).readiness !== 'Verified')
    return stop('verify', 'sign-off readiness is not verified; run setup and have qa record --readiness Verified');
  let rows: ReturnType<typeof readSignoff>;
  try { rows = readSignoff(readFileSync(join(folder, 'signoff.md'), 'utf8')); }
  catch (error) { if (error instanceof UsageError) return stop('verify', `signoff.md is invalid: ${error.message}`); throw error; }
  const gate = signoffGate(rows, !!report.userVisible);
  if (!gate.ok) return stop('verify', `signoff.md has incomplete scenarios: ${gate.blocking.join(', ')}.`, gate.blocking);
  return stop('finish', 'signoff.md is complete.');
}
