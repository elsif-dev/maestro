import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { planTasks } from './check.ts';
import { parseDoc, section, tableIn, type Doc, type DocType, type Status } from './doc.ts';
import { changedSinceApproval, primeApprovedBlobs, taskCommits, type StageCache } from './history.ts';
import { isIssueRef, type FeatureRef } from './ref.ts';
import { readReadinessState, readSignoff, scenarios, signoffGate } from './signoff.ts';
import { UsageError } from '../dispatch/launch.ts';
import type { FeatureStage, PrdStage } from './stages.ts';
import { hashRenderables } from '../ux/renderables.ts';
import { classifyUxPath, uxReadiness, type UxGateEvents } from './ux-gate.ts';

export type GateEventsReader = Pick<UxGateEvents, 'forGate'>;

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
  ready?: boolean;
  mockupDrift?: { added: string[]; changed: string[]; removed: string[] };
};

export function primeStageCache(root: string, refs: FeatureRef[], env: Record<string, string>, cache: StageCache): void {
  const entries: Array<{ type: DocType; path: string; key: string }> = [];
  const add = (ref: FeatureRef, path: string, type: DocType) => {
    if (!existsSync(path)) return;
    const relPath = relative(root, path);
    if (parseDoc(relPath, readFileSync(path, 'utf8')).status === 'Approved') entries.push({ type, path: relPath, key: ref.key });
  };
  for (const ref of refs) {
    if (ref.kind === 'prd') {
      add(ref, ref.prdPath.replace(/\.md$/, '.notes.md'), 'notes');
      add(ref, ref.prdPath, 'prd');
    } else if (ref.folder) {
      const folder = join(root, ref.folder);
      if (!(ref.id?.toUpperCase().startsWith('T') ?? false)) {
        add(ref, join(folder, 'architecture.md'), 'architecture');
        add(ref, join(folder, 'ux.md'), 'ux');
      }
      add(ref, join(folder, 'qa-plan.md'), 'qa-plan');
      add(ref, join(folder, 'plan.md'), 'plan');
      add(ref, join(folder, 'signoff.md'), 'signoff');
    }
  }
  primeApprovedBlobs(cache, root, env, entries);
}

export function deriveStage(root: string, ref: FeatureRef, base: string, env: Record<string, string>, reader?: GateEventsReader, cache?: StageCache): StageReport {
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
    docs.push({ type, path: relPath, status: doc.status, changed: changedSinceApproval(root, relPath, type, ref.key, env, cache) });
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
      if (reader) {
        const docPath = relative(root, join(folder, 'ux.md')).replaceAll('\\', '/').replace(/^\.\//, '');
        let classified: ReturnType<typeof classifyUxPath>;
        let readerFailed = false;
        try {
          classified = classifyUxPath({ root, ref, docPath, reader: {
            forGate: (key, stage, path) => {
              try { return reader.forGate(key, stage, path); }
              catch (error) { readerFailed = true; throw error; }
            },
          } });
        } catch {
          report.ready = false;
          // A store outage and an unsafe mockups tree both block UX; only the latter is the
          // rendered-path "tree unavailable" readiness failure.
          return stop('ux', readerFailed ? 'UX gate store unavailable' : 'mockup drift: renderable tree is unavailable');
        }
        const { path, rows } = classified;
        if (path === 'rendered') {
          if (!rows.some((row) => row.type === 'ux_approval')) {
            report.ready = false;
            return stop('ux', 'UX gate started but approval is incomplete');
          }
          let current;
          try { current = hashRenderables(join(folder, 'mockups')); }
          catch {
            report.ready = false;
            return stop('ux', 'mockup drift: renderable tree is unavailable');
          }
          const result = uxReadiness({ events: { forGate: () => rows, appendOnce: () => { throw new Error('read-only gate'); } },
            featureKey: ref.key, docPath, currentDigest: current.digest, files: current.files, legacyApproved: true });
          if (!result.ready) {
            report.ready = false;
            report.mockupDrift = result.mockupDrift;
            return stop('ux', result.reason ?? 'UX approval is incomplete');
          }
        }
      }
    }
    if (!ready('architecture')) return stop('hld', reason('architecture'));
  }
  const qaPlan = read(join(folder, 'qa-plan.md'), 'qa-plan');
  if (!ready('qa-plan')) return stop('qa-plan', reason('qa-plan'));
  const plan = read(join(folder, 'plan.md'), 'plan');
  if (!ready('plan')) return stop('plan', reason('plan'));
  const completed = taskCommits(root, base, env, cache);
  report.openTasks = planTasks(plan!).map((task) => task.n).filter((n) => !completed.has(n));
  if (report.openTasks.length) return stop('build', `Plan tasks ${report.openTasks.join(', ')} need commits.`, report.openTasks.map(String));
  const signoff = read(join(folder, 'signoff.md'), 'signoff');
  if (!signoff) return stop('verify', reason('signoff'));
  let planned: ReturnType<typeof scenarios>;
  try { planned = scenarios(qaPlan!); }
  catch (error) { if (error instanceof UsageError) return stop('verify', `qa-plan.md is invalid: ${error.message}`); throw error; }
  if (planned.some(row => row.userFacing)
    && readReadinessState(readFileSync(join(folder, 'signoff.md'), 'utf8')).readiness !== 'Verified')
    return stop('verify', 'sign-off readiness is not verified; run setup and have qa record --readiness Verified');
  let rows: ReturnType<typeof readSignoff>;
  try { rows = readSignoff(readFileSync(join(folder, 'signoff.md'), 'utf8')); }
  catch (error) { if (error instanceof UsageError) return stop('verify', `signoff.md is invalid: ${error.message}`); throw error; }
  const gate = signoffGate(rows, !!report.userVisible);
  if (!gate.ok) return stop('verify', `signoff.md has incomplete scenarios: ${gate.blocking.join(', ')}.`, gate.blocking);
  return stop('finish', 'signoff.md is complete.');
}
