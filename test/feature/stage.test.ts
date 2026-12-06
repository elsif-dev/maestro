import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commitInit } from '../helpers/project.ts';
import { initRepo } from '../helpers/git.ts';
import { resolveRef } from '../../src/feature/ref.ts';
import { deriveStage, primeStageCache } from '../../src/feature/stage.ts';
import { featureStage } from '../../src/feature/surface.ts';
import { approvalCommit, buildApprovalIndex, createStageCache } from '../../src/feature/history.ts';
import { approvalMessage } from '../../src/feature/stages.ts';
import type { DocType } from '../../src/feature/doc.ts';
import { tempDir } from '../helpers/tmp.ts';
import { makeProject } from '../helpers/project.ts';
import { hashRenderables } from '../../src/ux/renderables.ts';
import { auditWorld } from '../helpers/audit-fixture.ts';
import type { GateEvent } from '../../src/feature/ux-gate.ts';

const env = { PATH: process.env.PATH ?? '' };
const trailer = '\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01AGSeFDjrSCgyhqAU2bpL7d';
const prdPath = '.maestro/docs/prd/2026-10-20-foo.md';
const notesPath = '.maestro/docs/prd/2026-10-20-foo.notes.md';
const folder = '.maestro/docs/features/foo/F1-list';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env }).trim();
}

function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', message + trailer);
}

function write(root: string, path: string, body: string): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), body);
}

function approve(root: string, path: string, type: DocType, key: string, body: string): void {
  write(root, path, body);
  commit(root, approvalMessage(type, key));
}

function fixture(): { root: string; base: string; cleanup: () => void } {
  const root = tempDir('maestro-feature-stage-');
  initRepo(root);
  write(root, 'README.md', 'fixture\n');
  const base = commitInit(root);
  return { root, base, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function prd(issue = ''): string {
  return `# Foo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | List | E1 | users | | ${issue} |\n\n### F1. List\n`;
}

function feature(root: string): ReturnType<typeof resolveRef> {
  write(root, prdPath, prd('#12'));
  commit(root, 'fixture PRD');
  return resolveRef(root, 'foo F1');
}

test('PRD advances through discover, draft, review, backlog and merge', () => {
  const f = fixture();
  try {
    const ref = { kind: 'prd' as const, prd: 'foo', prdPath: join(f.root, prdPath), id: null, title: 'Foo', slug: 'foo', key: 'foo', folder: null, branch: 'prd/foo', issue: null };
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'discover');
    write(f.root, notesPath, '# Notes\n');
    commit(f.root, 'notes');
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'draft');
    write(f.root, prdPath, prd().replace('Approved', 'Draft'));
    commit(f.root, 'draft PRD');
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'review');
    approve(f.root, prdPath, 'prd', 'foo', prd());
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'backlog');
    write(f.root, prdPath, prd('#12'));
    commit(f.root, approvalMessage('prd', 'foo'));
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'merge');
  } finally { f.cleanup(); }
});

test('PRD issue placeholders remain in backlog until the Issue cell is a valid ref', () => {
  for (const issue of ['TBD', '-', 'n/a', '?', '—', '']) {
    const f = fixture();
    try {
      write(f.root, notesPath, '# Notes\n');
      commit(f.root, 'notes');
      approve(f.root, prdPath, 'prd', 'foo', prd(issue));
      const ref = resolveRef(f.root, 'foo');
      assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'backlog', `issue cell ${JSON.stringify(issue)}`);
    } finally { f.cleanup(); }
  }

  for (const issue of ['#12', 'https://github.com/o/r/issues/12']) {
    const f = fixture();
    try {
      write(f.root, notesPath, '# Notes\n');
      commit(f.root, 'notes');
      approve(f.root, prdPath, 'prd', 'foo', prd(issue));
      const ref = resolveRef(f.root, 'foo');
      assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'merge', `issue cell ${JSON.stringify(issue)}`);
    } finally { f.cleanup(); }
  }
});

test('feature advances through every stage and tracks open task commits', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    const stage = () => deriveStage(f.root, ref, f.base, env);
    assert.equal(stage().stage, 'design');
    write(f.root, `${folder}/architecture.md`, '# Architecture\n**Status:** Draft\n**User-visible:** yes — users interact with it.\n');
    commit(f.root, 'draft architecture');
    assert.equal(stage().stage, 'ux');
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    assert.equal(stage().stage, 'hld');
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users interact with it.\n');
    assert.equal(stage().stage, 'qa-plan');
    approve(f.root, `${folder}/qa-plan.md`, 'qa-plan', ref.key, '# QA\n**Status:** Approved\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | List | F1 | automated | y | test/list.test.ts |\n');
    assert.equal(stage().stage, 'plan');
    approve(f.root, `${folder}/plan.md`, 'plan', ref.key, '# Plan\n**Status:** Approved\n\n### Task 1. First\n\n### Task 2. Second\n');
    assert.deepEqual(stage().openTasks, [1, 2]);
    assert.equal(stage().stage, 'build');
    commit(f.root, 'plan task 1');
    assert.deepEqual(stage().openTasks, [2]);
    commit(f.root, 'Plan Task 2');
    assert.equal(stage().stage, 'verify');
    write(f.root, `${folder}/signoff.md`, '# Sign-off\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | List | automated | y | Pass | Works | |\n');
    commit(f.root, 'signoff');
    assert.equal(stage().stage, 'verify');
    assert.match(stage().reason, /sign-off readiness is not verified/);
    write(f.root, `${folder}/signoff.md`, '# Sign-off\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | List | automated | y | Pass | Works | |\n');
    commit(f.root, 'readiness');
    assert.equal(stage().stage, 'finish');
    write(f.root, `${folder}/signoff.md`, '# Sign-off\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | List | automated | y | Pass | Unverified | |\n');
    commit(f.root, 'bad user cell');
    assert.equal(stage().stage, 'verify');
    assert.match(stage().reason, /S1: User must be blank, Works or Broken/);
    approve(f.root, `${folder}/qa-plan.md`, 'qa-plan', ref.key, '# QA\n**Status:** Approved\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | List | F1 | automated | y | test/list.test.ts |\n\n| S2 | Later | F1 | automated | n | test/later.test.ts |\n');
    assert.equal(stage().stage, 'verify');
    assert.match(stage().reason, /qa-plan\.md is invalid: .*line 9: S2 is outside the Scenarios table/);
  } finally { f.cleanup(); }
});

test('non-user-visible feature skips UX; stale or unrecorded approval falls back', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    const path = `${folder}/architecture.md`;
    const approved = '# Architecture\n**Status:** Approved\n**User-visible:** no — internal only.\n';
    write(f.root, path, '# Architecture\n**Status:** Draft\n**User-visible:** no — internal only.\n');
    commit(f.root, 'draft architecture');
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'hld');
    write(f.root, path, approved);
    commit(f.root, 'status without approval history');
    let report = deriveStage(f.root, ref, f.base, env);
    assert.equal(report.stage, 'hld');
    assert.equal(report.docs.find((doc) => doc.type === 'architecture')?.changed, true);
    assert.match(report.reason, /architecture\.md.*changed since approval/);
    approve(f.root, path, 'architecture', ref.key, approved + '\n');
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'qa-plan');
    write(f.root, path, approved + '\nEdited after approval\n');
    report = deriveStage(f.root, ref, f.base, env);
    assert.equal(report.stage, 'hld');
    assert.match(report.reason, /architecture\.md.*changed since approval/);
  } finally { f.cleanup(); }
});

test('stage cache reuses one approval index and matches uncached approval drift results', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    const path = `${folder}/architecture.md`;
    const approved = '# Architecture\n**Status:** Approved\n**User-visible:** no — internal only.\n';
    approve(f.root, path, 'architecture', ref.key, approved);
    const cache = createStageCache();
    const uncached = deriveStage(f.root, ref, f.base, env);
    primeStageCache(f.root, [ref], env, cache);
    const cached = deriveStage(f.root, ref, f.base, env, undefined, cache);
    assert.deepEqual(cached, uncached);
    assert.ok(cache.approvedBlobs?.size);
    assert.equal(cache.diffs, 0);
    const index = cache.approvals;
    assert.ok(index);
    assert.deepEqual(deriveStage(f.root, ref, f.base, env, undefined, cache), uncached);
    assert.equal(cache.approvals, index);
    write(f.root, path, approved + 'Edited after approval\n');
    assert.deepEqual(deriveStage(f.root, ref, f.base, env, undefined, cache), deriveStage(f.root, ref, f.base, env));
    assert.equal(deriveStage(f.root, ref, f.base, env, undefined, cache).docs.find((doc) => doc.type === 'architecture')?.changed, true);
    assert.ok(cache.diffs > 0);
    approve(f.root, path, 'architecture', ref.key, approved + 'Edited after approval\n');
    assert.deepEqual(deriveStage(f.root, ref, f.base, env, undefined, createStageCache()), deriveStage(f.root, ref, f.base, env));
    const reapproved = createStageCache();
    primeStageCache(f.root, [ref], env, reapproved);
    assert.equal(deriveStage(f.root, ref, f.base, env, undefined, reapproved).docs.find((doc) => doc.type === 'architecture')?.changed, false);
    assert.equal(reapproved.diffs, 0);
    git(f.root, 'rm', path);
    commit(f.root, approvalMessage('architecture', ref.key));
    write(f.root, path, approved);
    commit(f.root, 'restore doc after empty marker');
    const missingBlob = createStageCache();
    primeStageCache(f.root, [ref], env, missingBlob);
    const approval = approvalCommit(f.root, path, 'architecture', ref.key, env, missingBlob)!;
    assert.equal(missingBlob.approvedBlobs?.get(`${approval}:${path}`), null);
    assert.equal(deriveStage(f.root, ref, f.base, env, undefined, missingBlob).docs.find((doc) => doc.type === 'architecture')?.changed, true);
    assert.ok(missingBlob.diffs > 0);
  } finally { f.cleanup(); }
});

test('F10 S10 renderable drift reopens UX with sorted paths while ux.md drift stays document based', async () => {
  const { uxReadiness } = await import('../../src/feature/ux-gate.ts');
  const calls: unknown[][] = [];
  const rows = [{ key: 'demo/F1-feature', stage: 'ux', path: '.maestro/docs/features/demo/F1-feature/ux.md', version: 1, type: 'gate_start', unique_key: 'gate_start', at: 1_767_225_600_000, revision_hash: null, data: {} },
    { key: 'demo/F1-feature', stage: 'ux', path: '.maestro/docs/features/demo/F1-feature/ux.md', version: 1, type: 'ux_approval', unique_key: 'ux_approval:abc', at: 1_767_312_000_000, revision_hash: 'abc', data: { digest: 'old', files: [
      { path: 'a.html', sha256: 'old' }, { path: 'keep.txt', sha256: 'same' }, { path: 'gone.ansi', sha256: 'gone' },
    ] } }];
  const events = { forGate: (...args: unknown[]) => { calls.push(args); return rows; }, appendOnce: (event: unknown) => event };
  const current = [
    { path: 'a.html', sha256: 'new' }, { path: 'added.txt', sha256: 'added' }, { path: 'keep.txt', sha256: 'same' },
  ];
  const report = uxReadiness({ events, featureKey: 'demo/F1-feature', docPath: './.maestro/docs/features/demo/F1-feature/ux.md', currentDigest: 'new', files: current });
  assert.deepEqual(calls, [['demo/F1-feature', 'ux', '.maestro/docs/features/demo/F1-feature/ux.md']]);
  assert.deepEqual(report.mockupDrift, { added: ['mockups/added.txt'], changed: ['mockups/a.html'], removed: ['mockups/gone.ansi'] });
  assert.equal(report.ready, false);

  const documentOnly = uxReadiness({ events, featureKey: 'demo/F1-feature', docPath: './.maestro/docs/features/demo/F1-feature/ux.md', currentDigest: 'old', files: rows[1]!.data.files, documentChanged: true });
  assert.equal(documentOnly.ready, false);
  assert.match(documentOnly.reason, /ux\.md.*changed since approval/i);
});

test('F10 S11 legacy prose remains accepted and started gate without approval is incomplete', async () => {
  const { uxReadiness } = await import('../../src/feature/ux-gate.ts');
  assert.equal(uxReadiness({ events: { forGate: () => [], appendOnce: (event: unknown) => event }, featureKey: 'demo', docPath: 'ux.md', legacyApproved: true, currentDigest: 'd', files: [] }).ready, true);
  assert.equal(uxReadiness({ events: { forGate: () => [{ type: 'gate_start' }], appendOnce: (event: unknown) => event }, featureKey: 'demo', docPath: 'ux.md', currentDigest: 'd', files: [] }).ready, false);
});

test('F10 S10-S11 deriveStage reopens UX for artifact drift and incomplete gate while legacy calls advance', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    const mockups = join(f.root, folder, 'mockups');
    write(f.root, `${folder}/mockups/z.txt`, 'old');
    write(f.root, `${folder}/mockups/gone.ansi`, 'gone');
    const initial = hashRenderables(mockups);
    const docPath = `${folder}/ux.md`;
    const rows: GateEvent[] = [{ key: ref.key, stage: 'ux', path: docPath, version: 1, type: 'gate_start', unique_key: 'gate_start', at: 1, data: {} }];
    const reader = { forGate: (_key: string, _stage: string, path: string) => {
      assert.equal(path, docPath);
      return rows;
    } };
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'qa-plan');
    assert.equal(deriveStage(f.root, ref, f.base, env, reader).stage, 'ux');
    rows.push({ key: ref.key, stage: 'ux', path: docPath, version: 1, type: 'ux_approval', unique_key: 'ux_approval:abc', at: 2, revision_hash: 'abc', data: initial });
    assert.equal(deriveStage(f.root, ref, f.base, env, reader).stage, 'qa-plan');
    write(f.root, `${folder}/mockups/z.txt`, 'new');
    write(f.root, `${folder}/mockups/a.html`, '<p>added</p>');
    rmSync(join(mockups, 'gone.ansi'));
    const report = deriveStage(f.root, ref, f.base, env, reader);
    assert.equal(report.stage, 'ux');
    assert.equal(report.ready, false);
    assert.match(report.reason, /^mockup drift/);
    assert.deepEqual(report.mockupDrift, { added: ['mockups/a.html'], changed: ['mockups/z.txt'], removed: ['mockups/gone.ansi'] });
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'qa-plan');
  } finally { f.cleanup(); }
});

test('F5 S6 featureStage spreads top-level wait audit without changing the stage report otherwise', async () => {
  const world = auditWorld();
  try {
    const path = world.alpha.plan;
    world.store.gateEvents.appendOnce({ key: world.alpha.ref.key, stage: 'plan', path, version: 1, type: 'gate_wait',
      unique_key: 'gate-wait-current', at: 300, data: { revision_hash: 'a'.repeat(64), cohort: 'human-path',
        ready_at: new Date(100).toISOString(), ready_source: 'gate_start', approval_commit: 'approval-sha', approval_at: new Date(300).toISOString(), wait_ms: 200 } });
    const report = await featureStage(world.alpha.cwd, world.env) as { audit?: { gates: unknown[]; waits?: Array<{ wait_ms: number }> } };
    assert.equal(report.audit?.waits?.[0]?.wait_ms, 200);
  } finally { world.close(); }
});

test('production featureStage preserves legacy approval when the store has no gateEvents capability', async () => {
  const p = makeProject();
  try {
    mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
    writeFileSync(join(p.root, prdPath), prd());
    commitInit(p.root);
    const ref = resolveRef(p.root, 'foo F1');
    approve(p.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    approve(p.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    const report = await featureStage(p.root, p.ctx().env, 'foo F1');
    assert.equal(report.stage, 'qa-plan');
  } finally { p.store.close(); }
});

test('F10 UX readiness fails closed for unsupported or malformed approval evidence', async () => {
  const { uxReadiness } = await import('../../src/feature/ux-gate.ts');
  const base = { key: 'demo', stage: 'ux', path: 'ux.md', unique_key: 'ux_approval:abc', at: 1_767_225_600_000, type: 'ux_approval' };
  for (const event of [
    { ...base, version: 2, data: { digest: 'd', files: [] } },
    { ...base, version: 1, data: { digest: 'd', files: 'not-an-array' } },
  ]) {
    const result = uxReadiness({ events: { forGate: () => [event], appendOnce: (row: unknown) => row }, featureKey: 'demo', docPath: 'ux.md', currentDigest: 'd', files: [], legacyApproved: true });
    assert.equal(result.ready, false);
  }
});

test('a longer approval key does not approve this feature document', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    const path = `${folder}/architecture.md`;
    write(f.root, path, '# Architecture\n**Status:** Approved\n**User-visible:** no — internal only.\n');
    commit(f.root, approvalMessage('architecture', `${ref.key}-extended`));
    assert.equal(approvalCommit(f.root, path, 'architecture', ref.key, env), null);
    const report = deriveStage(f.root, ref, f.base, env);
    assert.equal(report.stage, 'hld');
    assert.equal(report.docs.find((doc) => doc.type === 'architecture')?.changed, true);
    assert.match(report.reason, /architecture\.md changed since approval/);
    write(f.root, path, '# Architecture\n**Status:** Approved\n**User-visible:** no — internal only.\n\nReviewed.\n');
    commit(f.root, approvalMessage('architecture', ref.key));
    const exact = git(f.root, 'rev-parse', 'HEAD');
    write(f.root, path, '# Architecture\n**Status:** Approved\n**User-visible:** no — internal only.\n\nEdited again.\n');
    commit(f.root, approvalMessage('architecture', `${ref.key}-extended`));
    assert.equal(approvalCommit(f.root, path, 'architecture', ref.key, env), exact);
  } finally { f.cleanup(); }
});

test('editing UX after architecture approval returns to UX', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    write(f.root, `${folder}/ux.md`, '# UX\n**Status:** Approved\nEdited.\n');
    const report = deriveStage(f.root, ref, f.base, env);
    assert.equal(report.stage, 'ux');
    assert.match(report.reason, /changed since approval/);
  } finally { f.cleanup(); }
});

test('approved visible architecture still requires an approved UX document', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'ux');
    write(f.root, `${folder}/ux.md`, '# UX\n**Status:** Draft\n');
    assert.equal(deriveStage(f.root, ref, f.base, env).stage, 'ux');
  } finally { f.cleanup(); }
});

test('a task ref skips architecture and UX and starts at qa-plan', () => {
  const f = fixture();
  try {
    const taskFolder = '.maestro/docs/features/tasks/T57-fix-it';
    const ref = { kind: 'feature' as const, prd: 'tasks', prdPath: join(f.root, '.maestro/docs/prd/none.md'), id: 'T57', title: 'fix it', slug: 'fix-it', key: 'tasks/T57-fix-it', folder: taskFolder, branch: 'feat/tasks-t57-fix-it', issue: '#57' };
    const stage = () => deriveStage(f.root, ref, f.base, env);
    assert.equal(stage().stage, 'qa-plan');
    assert.equal(stage().userVisible, false);
    assert.equal(stage().docs.some((doc) => doc.type === 'architecture'), false);
    assert.equal(stage().docs.some((doc) => doc.type === 'ux'), false);
    approve(f.root, `${taskFolder}/qa-plan.md`, 'qa-plan', ref.key, '# QA\n**Status:** Approved\n');
    assert.equal(stage().stage, 'plan');
    approve(f.root, `${taskFolder}/plan.md`, 'plan', ref.key, '# Plan\n**Status:** Approved\n\n### Task 1. First\n');
    assert.equal(stage().stage, 'build');
    commit(f.root, 'plan task 1');
    assert.equal(stage().stage, 'verify');
    write(f.root, `${taskFolder}/signoff.md`, '# Sign-off\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Works | automated | n | Pass | | |\n');
    commit(f.root, 'signoff');
    assert.equal(stage().stage, 'finish');
  } finally { f.cleanup(); }
});

test('F13 S5 an unchanged Approved prose ux.md is ready without a hash record', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    const rows: GateEvent[] = [];
    const reader = { forGate: () => rows };
    assert.equal(deriveStage(f.root, ref, f.base, env, reader).stage, 'qa-plan');
    assert.deepEqual(rows, []);
  } finally { f.cleanup(); }
});

test('F13 S5 draft or changed prose ux.md returns to UX', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    const rows: GateEvent[] = [];
    const reader = { forGate: () => rows };
    write(f.root, `${folder}/ux.md`, '# UX\n**Status:** Draft\n');
    assert.equal(deriveStage(f.root, ref, f.base, env, reader).stage, 'ux');
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    assert.equal(deriveStage(f.root, ref, f.base, env, reader).stage, 'qa-plan');
    write(f.root, `${folder}/ux.md`, '# UX\n**Status:** Approved\nEdited.\n');
    const report = deriveStage(f.root, ref, f.base, env, reader);
    assert.equal(report.stage, 'ux');
    assert.match(report.reason, /changed since approval/);
    assert.deepEqual(rows, []);
  } finally { f.cleanup(); }
});

test('F13 S5 rendered paths still block incomplete approval and renderable drift', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    write(f.root, `${folder}/mockups/z.txt`, 'before');
    const docPath = `${folder}/ux.md`;
    const rows: GateEvent[] = [{ key: ref.key, stage: 'ux', path: docPath, version: 1, type: 'gate_start', unique_key: 'gate_start', at: 1, data: {} }];
    const reader = { forGate: () => rows };
    const incomplete = deriveStage(f.root, ref, f.base, env, reader);
    assert.equal(incomplete.stage, 'ux');
    assert.equal(incomplete.ready, false);
    assert.match(incomplete.reason, /approval is incomplete/);
    rows.push({ key: ref.key, stage: 'ux', path: docPath, version: 1, type: 'ux_approval', unique_key: 'ux_approval:abc', at: 2,
      revision_hash: 'abc', data: hashRenderables(join(f.root, folder, 'mockups')) });
    assert.equal(deriveStage(f.root, ref, f.base, env, reader).stage, 'qa-plan');
    write(f.root, `${folder}/mockups/z.txt`, 'after');
    const drift = deriveStage(f.root, ref, f.base, env, reader);
    assert.equal(drift.stage, 'ux');
    assert.equal(drift.ready, false);
    assert.deepEqual(drift.mockupDrift, { added: [], changed: ['mockups/z.txt'], removed: [] });
  } finally { f.cleanup(); }
});

test('F13 S5 a feature with no ux.md, renderables or events stays at UX', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    const report = deriveStage(f.root, ref, f.base, env, { forGate: () => [] });
    assert.equal(report.stage, 'ux');
    assert.match(report.reason, /ux\.md is missing/);
  } finally { f.cleanup(); }
});

test('F13 S5 an unsafe mockups tree blocks a prose feature at UX', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    const mockups = join(f.root, folder, 'mockups');
    mkdirSync(mockups, { recursive: true });
    const outside = join(f.root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'screen.html'), '<p>x</p>');
    symlinkSync(outside, join(mockups, 'linked'), 'dir');
    const report = deriveStage(f.root, ref, f.base, env, { forGate: () => [] });
    assert.equal(report.stage, 'ux');
    assert.equal(report.ready, false);
  } finally { f.cleanup(); }
});

test('F13 S6 a throwing stage reader blocks at UX with the store-unavailable reason', () => {
  const f = fixture();
  try {
    const ref = feature(f.root);
    approve(f.root, `${folder}/ux.md`, 'ux', ref.key, '# UX\n**Status:** Approved\n');
    approve(f.root, `${folder}/architecture.md`, 'architecture', ref.key, '# Architecture\n**Status:** Approved\n**User-visible:** yes — users see it.\n');
    const reader = { forGate: () => { throw new Error('store offline'); } };
    const report = deriveStage(f.root, ref, f.base, env, reader);
    assert.equal(report.stage, 'ux');
    assert.equal(report.ready, false);
    assert.equal(report.reason, 'UX gate store unavailable');
  } finally { f.cleanup(); }
});

test('approval index scan handles git output larger than the default exec buffer', () => {
  const dir = tempDir('approval-index-');
  try {
    // 20k approval subjects ≈ 1.8 MiB of output, past execFileSync's 1 MiB default.
    const lines = Array.from({ length: 20_000 }, (_, n) => `${n.toString(16).padStart(40, '0')}\0plan: approve demo/F${n}-feature`).join('\n');
    writeFileSync(join(dir, 'log.txt'), `${lines}\n`);
    writeFileSync(join(dir, 'git'), `#!/bin/sh\ncat '${join(dir, 'log.txt')}'\n`, { mode: 0o755 });
    const index = buildApprovalIndex(dir, { PATH: `${dir}:${env.PATH}` });
    assert.equal(index.size, 20_000);
    assert.equal(index.get('plan: approve demo/F19999-feature'), (19_999).toString(16).padStart(40, '0'));
    // The uncached per-doc scan returns the newest match even when its output exceeds 1 MiB.
    assert.equal(approvalCommit(dir, 'unused.md', 'plan', 'demo/F19999-feature', { PATH: `${dir}:${env.PATH}` }), (19_999).toString(16).padStart(40, '0'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
