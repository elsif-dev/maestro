import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDoc } from '../../src/feature/doc.ts';
import { checkDoc } from '../../src/feature/check.ts';
import { readReadiness, readinessFor, readSignoff, renderSignoff, readReadinessState, readCredentials } from '../../src/feature/signoff.ts';
import { featureSignoff, featureSignoffSheet } from '../../src/feature/surface.ts';
import { makeProject, commitInit } from '../helpers/project.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { main as cli } from '../../src/cli/main.ts';
import { execFileSync } from 'node:child_process';
import { mintToken } from '../../src/inbox/tokens.ts';
import type { Run } from '../../src/store/store.ts';

const qa = `# QA\n**Status:** Approved\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Login | AC1 | manual | y | |\n| S2 | Internal | AC2 | manual | n | |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| shared | http://localhost:\${WEB_PORT}/ | Open the form | account:tester | fixture A |\n\n### Setup command\nnpm run setup\n\n## Risk areas\nNone.\n`;

test('readiness parser covers shared rows, setup command, and defaults to Unverified', () => {
  const doc = parseDoc('qa-plan.md', qa);
  assert.deepEqual(checkDoc(doc), []);
  const readiness = readReadiness(doc);
  assert.deepEqual(readinessFor(readiness, 'S1'), { scenario: 'shared', url: 'http://localhost:${WEB_PORT}/', steps: 'Open the form', login: 'account:tester', data: 'fixture A', line: 13 });
  assert.equal(readiness.setupCommand, 'npm run setup');
  const text = renderSignoff('# Sign-off', '**Feature:** F1 Example', [], { readiness: 'Verified', readinessNote: 'Ready' });
  assert.match(text, /\*\*Readiness:\*\* Verified/);
  assert.match(text, /\*\*Readiness note:\*\* Ready/);
  assert.equal(readSignoff(text).length, 0);
});

test('user-facing QA plans require complete, valid readiness coverage', () => {
  const missing = qa.replace(/## Sign-off readiness[\s\S]*?(?=## Risk areas)/, '');
  assert.match(checkDoc(parseDoc('qa-plan.md', missing)).map(f => f.message).join('\n'), /missing section Sign-off readiness/);
  const invalid = qa.replace('shared | http://localhost:${WEB_PORT}/ | Open the form | account:tester', 'S2 |  |  | secret');
  const messages = checkDoc(parseDoc('qa-plan.md', invalid)).map(f => f.message).join('\n');
  assert.match(messages, /S2.*not user-facing/);
  assert.match(messages, /S1.*readiness/);
  assert.match(messages, /Login/);
});

test('QA verifies readiness only with named local accounts; sheet resolves details and user verdict is gated', async () => {
  const p = makeProject();
  const folder = '.maestro/docs/features/demo/F1-flow';
  mkdirSync(join(p.root, folder), { recursive: true });
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-10-21-demo.md'), '# Demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | Flow | E1 | users | | #42 |\n\n### F1. Flow\n');
  writeFileSync(join(p.root, folder, 'qa-plan.md'), qa);
  writeFileSync(join(p.root, '.env.worktree'), 'WEB_PORT=4321\n');
  commitInit(p.root);
  try {
    await assert.rejects(featureSignoff(p.root, p.ctx().env, 'F1', ['S1=Works'], 'user'), /sign-off readiness is not verified/);
    await assert.rejects(featureSignoff(p.root, p.ctx().env, 'F1', [], 'qa', undefined, 'Verified'), /missing account tester.*demo-F1.local.json/);
    mkdirSync(join(p.root, '.maestro/signoff'), { recursive: true });
    writeFileSync(join(p.root, '.maestro/signoff/demo-F1.local.json'), JSON.stringify({ accounts: { tester: { username: 'alice', password: 'secret-value' } } }));
    const result = await featureSignoff(p.root, p.ctx().env, 'F1', [], 'qa', 'Setup passed', 'Verified');
    assert.equal(readReadinessState(readFileSync(join(p.root, result.path), 'utf8')).readiness, 'Verified');
    const sheet = await featureSignoffSheet(p.root, p.ctx().env, 'F1');
    assert.match(sheet, /http:\/\/localhost:4321\//);
    assert.match(sheet, /alice \/ secret-value/);
    assert.match(sheet, /Setup command: npm run setup/);
    assert.equal((await featureSignoff(p.root, p.ctx().env, 'F1', ['S1=Works'], 'user')).rows[0]?.user, 'Works');
    mkdirSync(join(p.root, '.maestro/docs/features/other/F1-flow'), { recursive: true });
    writeFileSync(join(p.root, '.maestro/docs/prd/2026-10-22-other.md'), '# Other\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | Flow | E1 | users | | #43 |\n\n### F1. Flow\n');
    writeFileSync(join(p.root, '.maestro/docs/features/other/F1-flow/qa-plan.md'), qa.replace('fixture A', 'fixture B'));
    writeFileSync(join(p.root, '.maestro/signoff/other-F1.local.json'), JSON.stringify({ accounts: { tester: { username: 'bob', password: 'other-secret' } } }));
    await featureSignoff(p.root, p.ctx().env, 'other F1', [], 'qa', undefined, 'Verified');
    const otherSheet = await featureSignoffSheet(p.root, p.ctx().env, 'other F1');
    assert.match(otherSheet, /bob \/ other-secret/);
    assert.doesNotMatch(otherSheet, /alice \/ secret-value/);
    const firstSheet = await featureSignoffSheet(p.root, p.ctx().env, 'demo F1');
    assert.match(firstSheet, /alice \/ secret-value/);
    assert.doesNotMatch(firstSheet, /bob \/ other-secret/);
    let output = '';
    const stream = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
    assert.equal(await cli(['feature', 'signoff', 'demo F1', '--readiness', 'Unverified', '--by', 'qa'], { cwd: p.root, env: p.ctx().env, stdout: stream, stderr: stream }), 0);
    assert.equal(readReadinessState(readFileSync(join(p.root, result.path), 'utf8')).readiness, 'Unverified');
    output = '';
    assert.notEqual(await cli(['feature', 'signoff', 'demo F1', '--readiness', 'Verified', '--by', 'user'], { cwd: p.root, env: p.ctx().env, stdout: stream, stderr: stream }), 0);
    assert.match(output, /only --by qa may set readiness/);
    writeFileSync(join(p.root, '.maestro/signoff/F1-bad.local.json'), JSON.stringify({ accounts: { tester: { username: 'alice', password: 'secret-value', extra: true } } }));
    assert.throws(() => readCredentials(p.root, 'F1-bad'), /invalid credentials file.*F1-bad.local.json/);
  } finally { p.store.close(); }
});

test('branch sign-off doc is required and preserves its own readiness section', async () => {
  const p = makeProject();
  commitInit(p.root);
  try {
    await assert.rejects(featureSignoffSheet(p.root, p.ctx().env), /no sign-off doc: .maestro\/signoff\//);
    const branch = 'master';
    mkdirSync(join(p.root, '.maestro/signoff'), { recursive: true });
    writeFileSync(join(p.root, `.maestro/signoff/${branch}.md`), '# Sign-off: main\n**Feature:** main\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Review | manual | y | Pass | | |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| S1 | http://localhost:4000 | Open | none | none |\n');
    const sheet = await featureSignoffSheet(p.root, p.ctx().env);
    assert.match(sheet, /Review/);
    assert.match(sheet, /no login/);
    await featureSignoff(p.root, p.ctx().env, undefined, ['S1=Works'], 'user');
    assert.match(readFileSync(join(p.root, `.maestro/signoff/${branch}.md`), 'utf8'), /## Sign-off readiness/);
    const path = join(p.root, `.maestro/signoff/${branch}.md`);
    writeFileSync(path, readFileSync(path, 'utf8').replace('| S1 | http://localhost:4000 | Open | none | none |', ''));
    await assert.rejects(featureSignoff(p.root, p.ctx().env, undefined, [], 'qa', undefined, 'Verified'), /S1 has no sign-off readiness row/);
  } finally { p.store.close(); }
});

test('branch sign-off with an invalid User cell errors and leaves the doc untouched (#200)', async () => {
  const p = makeProject();
  commitInit(p.root);
  try {
    const path = join(p.root, '.maestro/signoff/master.md');
    mkdirSync(join(p.root, '.maestro/signoff'), { recursive: true });
    writeFileSync(path, '# Sign-off: master\n**Feature:** master\n**Readiness:** Unverified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Demo scenario | manual | y | Unverified | Unverified | n |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| S1 | http://localhost:4000 | Open | none | none |\n');
    const before = readFileSync(path, 'utf8');
    await assert.rejects(featureSignoff(p.root, p.ctx().env, undefined, [], 'qa', 'x'), /S1: User must be blank, Works or Broken/);
    await assert.rejects(featureSignoff(p.root, p.ctx().env, undefined, [], 'qa', 'x', 'Verified'), /S1: User must be blank, Works or Broken/);
    assert.equal(readFileSync(path, 'utf8'), before);
  } finally { p.store.close(); }
});

test('CLI refuses sign-off writes from a merge-queue child but permits --test runs, ordinary runs and humans', async () => {
  const p = makeProject();
  commitInit(p.root);
  const path = join(p.root, '.maestro/signoff/master.md');
  mkdirSync(join(p.root, '.maestro/signoff'), { recursive: true });
  writeFileSync(path, '# Sign-off: master\n**Feature:** master\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Review | manual | y | Pass | | |\n');
  const before = readFileSync(path, 'utf8');
  const base: Run = {
    id: 'test-run', role: 'qa', requested_tier: 'free-cloud', label: 'qa', tags: { test: 'true', queue_child_of: 'queue-run' },
    brief_path: 'brief', checkout: p.root, cwd: p.root, timeout_s: 60,
    deadline_at: Date.now() + 60000, created_at: Date.now(), status: 'running',
  };
  p.store.insertRun(base);
  p.store.insertRun({ ...base, id: 'ordinary-run', tags: { test: 'true' } });
  let output = '';
  const stream = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
  try {
    const testToken = mintToken(p.store, 'test-run', Date.now());
    assert.notEqual(await cli(['feature', 'signoff', '--set', 'S1=Fail'], { cwd: p.root, env: { ...p.ctx().env, MAESTRO_RUN_TOKEN: testToken }, stdout: stream, stderr: stream }), 0);
    assert.match(output, /a merge-queue run cannot record sign-off verdicts/);
    assert.equal(readFileSync(path, 'utf8'), before);
    const ordinaryToken = mintToken(p.store, 'ordinary-run', Date.now());
    assert.equal(await cli(['feature', 'signoff', '--set', 'S1=Fail'], { cwd: p.root, env: { ...p.ctx().env, MAESTRO_RUN_TOKEN: ordinaryToken }, stdout: stream, stderr: stream }), 0);
    assert.match(readFileSync(path, 'utf8'), /\| S1 \| Review \| manual \| y \| Fail \|/);
    assert.equal(await cli(['feature', 'signoff', '--set', 'S1=Pass'], { cwd: p.root, env: p.ctx().env, stdout: stream, stderr: stream }), 0);
  } finally { p.store.close(); }
});

test('feature credentials fall back to the legacy feature-id file', async () => {
  const p = makeProject();
  const folder = '.maestro/docs/features/demo/F1-flow';
  mkdirSync(join(p.root, folder), { recursive: true });
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-10-21-demo.md'), '# Demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | Flow | E1 | users | | #42 |\n\n### F1. Flow\n');
  writeFileSync(join(p.root, folder, 'qa-plan.md'), qa);
  writeFileSync(join(p.root, '.env.worktree'), 'WEB_PORT=4321\n');
  mkdirSync(join(p.root, '.maestro/signoff'), { recursive: true });
  writeFileSync(join(p.root, '.maestro/signoff/F1.local.json'), JSON.stringify({ accounts: { tester: { username: 'legacy', password: 'secret' } } }));
  commitInit(p.root);
  try {
    await featureSignoff(p.root, p.ctx().env, 'F1', [], 'qa', undefined, 'Verified');
    assert.match(await featureSignoffSheet(p.root, p.ctx().env, 'F1'), /legacy \/ secret/);
  } finally { p.store.close(); }
});

test('detached HEAD asks for a branch or explicit ref instead of a commit-hash sign-off doc', async () => {
  const p = makeProject();
  commitInit(p.root);
  try {
    execFileSync('git', ['-C', p.root, 'checkout', '--detach', '-q', 'HEAD']);
    await assert.rejects(featureSignoffSheet(p.root, p.ctx().env), /detached HEAD: check out the branch or pass REF/);
    await assert.rejects(featureSignoff(p.root, p.ctx().env), /detached HEAD: check out the branch or pass REF/);
  } finally { p.store.close(); }
});

test('scenarios added to qa-plan.md after sign-off rows exist take verdicts; a row cut off by a blank line is named (#428)', async () => {
  const p = makeProject();
  const folder = '.maestro/docs/features/demo/F1-flow';
  mkdirSync(join(p.root, folder), { recursive: true });
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-10-21-demo.md'), '# Demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | Flow | E1 | users | | #42 |\n\n### F1. Flow\n');
  const plan = (rows: string) => `# QA\n**Status:** Approved\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Core | AC1 | automated | n | t1 |\n${rows}\n## Risk areas\nNone.\n`;
  writeFileSync(join(p.root, folder, 'qa-plan.md'), plan(''));
  commitInit(p.root);
  await featureSignoff(p.root, p.ctx().env, 'F1', ['S1=Pass']);
  writeFileSync(join(p.root, folder, 'qa-plan.md'), plan('| S2 | Added | AC1 | automated | n | t2 |\n'));
  const added = await featureSignoff(p.root, p.ctx().env, 'F1', ['S2=Pass']);
  assert.deepEqual(added.rows.map(row => [row.id, row.qa]), [['S1', 'Pass'], ['S2', 'Pass']]);
  writeFileSync(join(p.root, folder, 'qa-plan.md'), plan('| S2 | Added | AC1 | automated | n | t2 |\n\n| S3 | Cut off | AC1 | automated | n | t3 |\n'));
  await assert.rejects(featureSignoff(p.root, p.ctx().env, 'F1', ['S3=Pass']), /qa-plan\.md line 10: S3 is outside the Scenarios table/);
  writeFileSync(join(p.root, folder, 'qa-plan.md'), plan('| S2 | Added | AC1 | automated | n | t2 |\n'));
  await assert.rejects(featureSignoff(p.root, p.ctx().env, 'F1', ['S4=Pass']), /unknown scenario S4: it is not in the Scenarios table of \.maestro\/docs\/features\/demo\/F1-flow\/qa-plan\.md/);
  assert.match(readFileSync(join(p.root, folder, 'signoff.md'), 'utf8'), /\| S2 \| Added \| automated \| n \| Pass \|/);
});
