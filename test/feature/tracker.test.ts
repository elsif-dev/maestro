import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fakeGh, type FakeGhIssue } from '../helpers/fake-gh.ts';
import { CONFIG, commitInit, makeProject } from '../helpers/project.ts';
import { githubTracker } from '../../src/tracker/github.ts';
import { TrackerError } from '../../src/tracker/tracker.ts';
import { resolveIssueRef, mirrorFor, finishHooksFor } from '../../src/feature/tracker.ts';
import { startDeps, startFeature } from '../../src/feature/start.ts';
import { featureApprove, featureResolve } from '../../src/feature/surface.ts';
import { finishFeature } from '../../src/feature/finish.ts';
import type { FeatureRef } from '../../src/feature/ref.ts';
import { FeatureError, currentRef } from '../../src/feature/ref.ts';
import { namedWorktreePath } from '../../src/worktree/manage.ts';

const prdPath = '.maestro/docs/prd/2026-10-20-demo.md';
const prd = '# Demo\n**Status:** Draft\n\n## Problem\nP\n## Who it serves\nU\n## Outcomes\nO\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F3 | Workflow | E1 | U | | #42 |\n## Out of scope\nN\n## Risks and open questions\nR\n### F3. Workflow\n- Given x When y Then z\n';
const architecture = '# Architecture\n**Status:** Draft\n**User-visible:** no — internal workflow\n\n## Decisions\nNo new decisions.\n## Reuse\nExisting tracker.\n## Interfaces\nIssueTracker.\n## Data flow\nCommit then mirror.\n## Failure handling\nReport warning.\n## Risks\nTracker outage.\n';
const issue = (number: number, body: string, labels: string[] = []): FakeGhIssue => ({ id: number + 1000, number, title: 'Workflow', body, state: 'open', labels, type: 'feature', html_url: `https://github.com/o/r/issues/${number}` });
function fixture(trackerKind: 'github' | 'none' = 'github', issueRef = '#42') {
  const p = makeProject(CONFIG + (trackerKind === 'github' ? 'issue_tracker: {kind: github, repo: o/r}\n' : 'issue_tracker: {kind: none}\n'));
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, '.gitignore'), '.maestro/runs/\n.maestro/worktrees/\n.maestro/*.db*\nbin/\n');
  writeFileSync(join(p.root, prdPath), prd.replace('| #42 |', `| ${issueRef} |`));
  const sha = commitInit(p.root);
  const gh = fakeGh(p.binDir, { issues: [issue(42, `PRD: ${prdPath}@${sha} F3`, ['stage:hld']), issue(57, 'A task') ] });
  const env = p.ctx().env;
  const tracker = githubTracker({ repo: 'o/r', env });
  const ref: FeatureRef = { kind: 'feature', prd: 'demo', prdPath: join(p.root, prdPath), id: 'F3', title: 'Workflow', slug: 'workflow', key: 'demo/F3-workflow', folder: '.maestro/docs/features/demo/F3-workflow', branch: 'feat/demo-f3-workflow', issue: '#42' };
  return { p, gh, tracker, ref, sha };
}

function completeWorktree(path: string, ref: FeatureRef) {
  const isTask = ref.id?.toUpperCase().startsWith('T') ?? false;
  const docs = isTask
    ? [['qa-plan', '# QA plan\n**Status:** Approved\n'], ['plan', '# Plan\n**Status:** Approved\n']]
    : [
      ['architecture', architecture.replace('Draft', 'Approved')],
      ['qa-plan', '# QA plan\n**Status:** Approved\n'],
      ['plan', '# Plan\n**Status:** Approved\n'],
    ];
  for (const [name, body] of docs) {
    const doc = join(path, ref.folder!, `${name}.md`);
    mkdirSync(join(path, ref.folder!), { recursive: true });
    writeFileSync(doc, body);
    execFileSync('git', ['-C', path, 'add', '-A']);
    execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `${name}: approve ${ref.key}`]);
  }
  writeFileSync(join(path, ref.folder!, 'signoff.md'), '# Sign-off\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Works | automated | n | Pass | | |\n');
  execFileSync('git', ['-C', path, 'add', '-A']);
  execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'signoff']);
}

function mergeCtx(f: ReturnType<typeof fixture>) {
  return f.p.ctx({ env: { ...f.p.ctx().env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
}

test('issue refs resolve PRD markers and task folders', async () => {
  const f = fixture();
  try {
    assert.equal((await resolveIssueRef(f.tracker, f.p.root, '#42')).key, f.ref.key);
    assert.equal((await resolveIssueRef(f.tracker, f.p.root, 'https://github.com/o/r/issues/42')).issue, '#42');
    assert.equal((await featureResolve(f.p.root, f.p.ctx().env, '#42')).key, f.ref.key);
    const task = await resolveIssueRef(f.tracker, f.p.root, 'T57');
    assert.equal(task.folder, '.maestro/docs/features/tasks/T57-workflow');
    assert.equal(task.issue, '#57');
  } finally { f.p.store.close(); }
});

test('issue refs resolve task tickets like task refs, including PRD and task-label tickets', async () => {
  const f = fixture();
  try {
    const existing = f.gh.state().issues;
    f.gh.set({ issues: [
      ...existing,
      { ...issue(58, `PRD: ${prdPath}@${f.sha} F3`), type: 'task' },
      { ...issue(59, 'A task without a PRD marker'), type: 'task' },
      { ...issue(60, 'A task identified by label', ['type:task']), type: null },
    ] });

    const fromIssue = await resolveIssueRef(f.tracker, f.p.root, '#58');
    const fromTask = await resolveIssueRef(f.tracker, f.p.root, 'T58');
    assert.deepEqual(fromIssue, fromTask);
    assert.deepEqual(fromIssue, {
      kind: 'feature', prd: 'demo', prdPath: join(f.p.root, prdPath), id: 'T58', title: 'Workflow',
      slug: 'workflow', key: 'demo/T58-workflow', folder: '.maestro/docs/features/demo/T58-workflow',
      branch: 'feat/demo-t58-workflow', issue: '#58',
    });
    assert.deepEqual(await featureResolve(f.p.root, f.p.ctx().env, '#58'), fromTask);

    const noPrd = await resolveIssueRef(f.tracker, f.p.root, '#59');
    assert.deepEqual(noPrd, await resolveIssueRef(f.tracker, f.p.root, 'T59'));
    assert.equal(noPrd.folder, '.maestro/docs/features/tasks/T59-workflow');

    const labeled = await resolveIssueRef(f.tracker, f.p.root, '#60');
    assert.deepEqual(labeled, await resolveIssueRef(f.tracker, f.p.root, 'T60'));
  } finally { f.p.store.close(); }
});

test('task ref resolution prefers an existing task folder slug over a retitled ticket', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.p.root, '.maestro/docs/features/tasks/T57-original-slug'), { recursive: true });
    const task = await resolveIssueRef(f.tracker, f.p.root, 'T57');
    assert.equal(task.slug, 'original-slug');
    assert.equal(task.folder, '.maestro/docs/features/tasks/T57-original-slug');
    assert.equal(task.branch, 'feat/tasks-t57-original-slug');
  } finally { f.p.store.close(); }
});

test('approval mirror swaps stage label and comments; tracker none skips', async () => {
  const f = fixture();
  try {
    assert.equal(mirrorFor(null), undefined);
    const path = `${f.ref.folder}/architecture.md`;
    mkdirSync(join(f.p.root, f.ref.folder!), { recursive: true });
    writeFileSync(join(f.p.root, path), architecture.replace('Draft', 'Approved'));
    execFileSync('git', ['-C', f.p.root, 'add', '-A']);
    execFileSync('git', ['-C', f.p.root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `architecture: approve ${f.ref.key}`]);
    const commit = execFileSync('git', ['-C', f.p.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await mirrorFor(f.tracker)!({ root: f.p.root, path, type: 'architecture', key: f.ref.key, commit, ref: f.ref, env: f.p.ctx().env });
    const ticket = f.gh.state().issues[0]!;
    assert.deepEqual(ticket.labels, ['stage:qa-plan']);
    assert.deepEqual(ticket.comments, [`architecture approved: ${path}@${commit}`]);
  } finally { f.p.store.close(); }
});

test('start passes issue to startWork and surfaces claim failure after creating worktree', async () => {
  const f = fixture();
  const start = startDeps.startWork, serve = startDeps.serve;
  let options: unknown;
  startDeps.startWork = async (_ctx, o) => { options = o; return { branch: o.branch!, path: f.p.root, base: '', workspace: null, ports: {}, controller: 'started', issue: { ref: '#42', claimed: false, error: 'gh unavailable' } }; };
  startDeps.serve = async () => ({ url: 'http://127.0.0.1:3000', port: 3000, pid: 1, started: true });
  try {
    const out = await startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'F3' });
    assert.deepEqual(options, { branch: f.ref.branch, prompt: '/feature-start F3, continuing a hand-off.', issue: '#42', issueLabels: ['stage:design'] });
    assert.equal(out.warning, 'issue #42 was not claimed: gh unavailable');
  } finally { startDeps.startWork = start; startDeps.serve = serve; f.p.store.close(); }
});

test('start claims a feature issue through the fake tracker', async () => {
  const f = fixture();
  const serve = startDeps.serve;
  startDeps.serve = async () => ({ url: 'http://127.0.0.1:3000', port: 3000, pid: 1, started: true });
  try {
    const out = await startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'F3' });
    assert.equal(out.existing, false);
    assert.equal(out.warning, undefined);
    const ticket = f.gh.state().issues[0]!;
    assert.deepEqual(ticket.assignees, ['me']);
    assert.deepEqual(ticket.labels, ['stage:hld', 'status:in-progress', 'stage:design']);
    assert.deepEqual(ticket.comments, ['Started on branch `feat/demo-f3-workflow`.']);
  } finally { startDeps.serve = serve; f.p.store.close(); }
});

test('start retries without the issue when tracking is off', async () => {
  const f = fixture('none');
  const start = startDeps.startWork, serve = startDeps.serve;
  const options: unknown[] = [];
  startDeps.startWork = async (_ctx, o) => {
    options.push(o);
    if (options.length === 1) throw new TrackerError('off', 'issue tracking is off (issue_tracker.kind: none)');
    return { branch: o.branch!, path: f.p.root, base: '', workspace: null, ports: {}, controller: 'started' };
  };
  startDeps.serve = async () => ({ url: 'http://127.0.0.1:3000', port: 3000, pid: 1, started: true });
  try {
    const out = await startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'F3' });
    assert.deepEqual(options, [
      { branch: f.ref.branch, prompt: '/feature-start F3, continuing a hand-off.', issue: '#42', issueLabels: ['stage:design'] },
      { branch: f.ref.branch, prompt: '/feature-start F3, continuing a hand-off.' },
    ]);
    assert.equal(out.warning, 'issue #42 was not claimed: issue tracking is off (issue_tracker.kind: none)');
  } finally { startDeps.startWork = start; startDeps.serve = serve; f.p.store.close(); }
});

test('start retries without the issue when the tracker reports no_repo', async () => {
  const f = fixture();
  const start = startDeps.startWork, serve = startDeps.serve;
  const options: unknown[] = [];
  startDeps.startWork = async (_ctx, o) => {
    options.push(o);
    if (options.length === 1) throw new TrackerError('no_repo', 'no origin remote found');
    return { branch: o.branch!, path: f.p.root, base: '', workspace: null, ports: {}, controller: 'started' };
  };
  startDeps.serve = async () => ({ url: 'http://127.0.0.1:3000', port: 3000, pid: 1, started: true });
  try {
    const out = await startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'F3' });
    assert.equal(options.length, 2);
    assert.equal(out.warning, 'issue #42 was not claimed: no origin remote found');
  } finally { startDeps.startWork = start; startDeps.serve = serve; f.p.store.close(); }
});

test('issue refs fail fast when tracking is off', async () => {
  const f = fixture('none');
  try {
    for (const ref of ['#42', 'T57']) {
      await assert.rejects(startFeature(f.p.ctx(), { cwd: f.p.root, ref }), (error: unknown) => {
        assert.ok(error instanceof FeatureError);
        assert.equal(error.code, 'not_found');
        assert.equal(error.message, 'issue refs need issue tracking; use F<n> or "<prd> F<n>"');
        return true;
      });
    }
    assert.equal(existsSync(namedWorktreePath(f.p.root, f.ref.branch)), false);
  } finally { f.p.store.close(); }
});

test('tracker outage during issue validation leaves the feature worktree and a warning', async () => {
  const f = fixture();
  const serve = startDeps.serve;
  f.gh.set({ loggedOut: true });
  startDeps.serve = async () => ({ url: 'http://127.0.0.1:3000', port: 3000, pid: 1, started: true });
  try {
    const out = await startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'F3' });
    assert.equal(out.existing, false);
    assert.equal(existsSync(out.path), true);
    assert.match(out.warning ?? '', /^issue #42 was not claimed: .*gh auth login/);
  } finally { startDeps.serve = serve; f.p.store.close(); }
});

test('missing issue in an F<n> Issue cell fails without creating a worktree', async () => {
  const f = fixture('github', '#99');
  try {
    await assert.rejects(startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'F3' }), (error: unknown) => {
      assert.ok(error instanceof TrackerError);
      assert.equal(error.code, 'not_found');
      return true;
    });
    assert.equal(existsSync(namedWorktreePath(f.p.root, f.ref.branch)), false);
    assert.equal(execFileSync('git', ['-C', f.p.root, 'branch', '--list', f.ref.branch], { encoding: 'utf8' }).trim(), '');
  } finally { f.p.store.close(); }
});

test('finish mirror closes issue and marks done with merge comment', async () => {
  const f = fixture();
  try {
    const warning = await finishHooksFor(f.tracker).onMerged!(f.ref, f.sha, 'main');
    assert.equal(warning, null);
    const ticket = f.gh.state().issues[0]!;
    assert.equal(ticket.state, 'closed');
    assert.deepEqual(ticket.labels, ['stage:done']);
    assert.deepEqual(ticket.comments, [`Merged in ${f.sha} into main`]);
    assert.equal(finishHooksFor(null).onMerged, undefined);
  } finally { f.p.store.close(); }
});

test('finish merges and closes the claimed issue through the fake tracker', async () => {
  const f = fixture();
  const serve = startDeps.serve;
  startDeps.serve = async () => ({ url: 'http://127.0.0.1:3000', port: 3000, pid: 1, started: true });
  try {
    const started = await startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'F3' });
    completeWorktree(started.path, f.ref);
    const out = await finishFeature(mergeCtx(f), { cwd: started.path });
    assert.equal(out.removed, true);
    assert.equal(out.warning, undefined);
    const ticket = f.gh.state().issues[0]!;
    assert.equal(ticket.state, 'closed');
    assert.deepEqual(ticket.labels, ['stage:done']);
    assert.deepEqual(ticket.comments?.at(-1), `Merged in ${out.merge} into ${out.into}`);
  } finally { startDeps.serve = serve; f.p.store.close(); }
});

test('finish without REF resolves and merges a task branch from its folder', async () => {
  const f = fixture();
  const serve = startDeps.serve;
  startDeps.serve = async () => ({ url: 'http://127.0.0.1:3000', port: 3000, pid: 1, started: true });
  try {
    const started = await startFeature(f.p.ctx(), { cwd: f.p.root, ref: 'T57' });
    completeWorktree(started.path, started.ref);
    assert.equal(currentRef(started.path, started.ref.branch)?.key, started.ref.key);
    const out = await finishFeature(mergeCtx(f), { cwd: started.path });
    assert.equal(out.ref.key, started.ref.key);
    assert.equal(out.removed, true);
    assert.equal(f.gh.state().issues[1]?.state, 'closed');
  } finally { startDeps.serve = serve; f.p.store.close(); }
});

test('approval retries mirror on unchanged approved document and preserves commit on tracker failure', async () => {
  const f = fixture();
  try {
    // The surface selects the configured tracker; its failure is returned without undoing the git commit.
    const path = `${f.ref.folder}/architecture.md`;
    mkdirSync(join(f.p.root, f.ref.folder!), { recursive: true });
    writeFileSync(join(f.p.root, path), architecture);
    execFileSync('git', ['-C', f.p.root, 'add', '-A']);
    execFileSync('git', ['-C', f.p.root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'add QA']);
    const env = { ...f.p.ctx().env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const first = await featureApprove(f.p.root, env, path, ['qa']);
    assert.equal(first.mirror, 'done');
    const second = await featureApprove(f.p.root, env, path, ['qa']);
    assert.equal(second.commit, first.commit);
    assert.equal(second.mirror, 'done');
    f.gh.set({ loggedOut: true });
    const third = await featureApprove(f.p.root, env, path, ['qa']);
    assert.match(JSON.stringify(third.mirror), /gh auth login/);
    assert.match(third.warning ?? '', /gh auth login/);
    assert.equal(execFileSync('git', ['-C', f.p.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), first.commit);
  } finally { f.p.store.close(); }
});
