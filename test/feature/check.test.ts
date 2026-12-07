import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkDoc, checkPath, planTasks } from '../../src/feature/check.ts';
import { parseDoc } from '../../src/feature/doc.ts';
import { earliestReadyCommit } from '../../src/feature/history.ts';
import { scenarios } from '../../src/feature/signoff.ts';
import { tempDir } from '../helpers/tmp.ts';

const dir = new URL('../fixtures/feature/', import.meta.url);
const load = (name: string) => {
  const source = readFileSync(new URL(name, dir), 'utf8');
  return name === 'qa-plan.md' ? `${source}\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| shared | http://localhost:4000 | Open the page | none | none |\n` : source;
};
const parse = (name: string, text = load(name)) => parseDoc(name, text);

test('passing PRD, architecture and UX fixtures have no findings', () => {
  for (const name of ['prd.md', 'architecture.md', 'ux.md']) assert.deepEqual(checkDoc(parse(name), { exists: () => true }), []);
});

function finding(name: string, source: string, message: string, line: number, ctx?: Parameters<typeof checkDoc>[1]) {
  assert.deepEqual(checkDoc(parse(name, source), ctx), [{ path: name, line, message }]);
}

test('PRD reports missing required sections and status at the relevant line', () => {
  const original = load('prd.md');
  finding('prd.md', original.replace('## Problem\nProblem statement.\n', ''), 'missing section Problem', 1);
  finding('prd.md', original.replace('**Status:** Draft\n', ''), 'missing Status', 2);
});

test('PRD validates table header and feature sections, scenarios and dependencies', () => {
  const original = load('prd.md');
  finding('prd.md', original.replace('| Id | Sub-feature | Epic | Serves | Depends on | Issue |', '| Id | Name | Epic | Serves | Depends on | Issue |'), 'Sub-features must be a table with columns Id | Sub-feature | Epic | Serves | Depends on | Issue', 10);
  finding('prd.md', original.replace('### F1. Example\n', ''), 'F1 has no ### F1 section', 13);
  finding('prd.md', original.replace('- Given a user When they act Then it works.', '- Given a user, they see output.'), 'F1 has no Given/When/Then', 15);
  finding('prd.md', original.replace('| F1 | Example | E1 | Users | — | |', '| F1 | Example | E1 | Users | F9 | |'), 'F1 depends on unknown F9', 13);
  const cycle = original.replace('| F1 | Example | E1 | Users | — | |', '| F1 | Example | E1 | Users | F2 | |').replace('## Out of scope', '### F2. Another\n- Given x When y Then z.\n\n## Out of scope');
  const cycleWithRow = cycle.replace('| F1 | Example | E1 | Users | F2 | |', '| F1 | Example | E1 | Users | F2 | |\n| F2 | Another | E1 | Users | F1 | |');
  finding('prd.md', cycleWithRow, 'dependency cycle F1 -> F2 -> F1', 11);
});

test('architecture requires rejected alternatives and a user-visible field', () => {
  const original = load('architecture.md');
  finding('architecture.md', original.replace('Rejected: database.\n', ''), 'decision Storage has no Rejected: line', 6);
  finding('architecture.md', original.replace('**User-visible:** yes — users interact with this feature.\n', ''), 'missing User-visible', 2);
});

test('architecture reports a missing Decisions section without throwing', () => {
  const source = load('architecture.md').replace('## Decisions\n### Storage\nUse files.\nRejected: database.\n', '').replace('## Risks\nNone.', '## Risks\n### Note\nNone.');
  const doc = parse('architecture.md', source);
  assert.deepEqual(checkDoc(doc), [{ path: 'architecture.md', line: 1, message: 'missing section Decisions' }]);
});

test('PRD requires feature headings to use the F<n>. <name> form', () => {
  const malformed = load('prd.md').replace('### F1. Example', '### F1 anything');
  finding('prd.md', malformed, 'F1 has no ### F1 section', 13);
});

test('UX screen entries must name existing mockup files', () => {
  const original = load('ux.md');
  finding('ux.md', original.replace('`mockups/list.html`', '`mockups/missing.html`'), 'List screen names missing mockup mockups/missing.html', 7, { exists: () => false });
});

test('F10 S12 feature check names missing, escaping, symlinked, and non-renderable index refs', () => {
  const root = tempDir('maestro-feature-ux-index-');
  const folder = '.maestro/docs/features/demo/F1-feature';
  mkdirSync(join(root, folder, 'mockups', 'linked'), { recursive: true });
  writeFileSync(join(root, folder, 'mockups', 'linked', 'outside.html'), '<h1>outside</h1>');
  writeFileSync(join(root, folder, 'mockups', 'logo.png'), 'not renderable');
  const outside = tempDir('maestro-feature-ux-outside-');
  writeFileSync(join(outside, 'escape.html'), '<h1>escape</h1>');
  symlinkSync(outside, join(root, folder, 'mockups', 'linked-dir'));
  const body = `# UX\n**Status:** Draft\n\n## Flows\nflow\n\n## Screens and states\n- Missing — \`mockups/missing.html\`\n- Escape — \`mockups/../escape.html\`\n- Linked — \`mockups/linked-dir/escape.html\`\n- Asset — \`mockups/logo.png\`\n\n## Accessibility\nnotes\n`;
  try {
    writeFileSync(join(root, folder, 'ux.md'), body);
    const findings = checkPath(root, `${folder}/ux.md`, ['dev']);
    for (const bad of ['mockups/missing.html', 'mockups/../escape.html', 'mockups/linked-dir/escape.html', 'mockups/logo.png']) {
      assert.ok(findings.some((finding) => finding.path === bad || finding.message.includes(bad)), `expected finding for ${bad}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('passing QA plan and build plan have no findings; plan tasks parse both field styles', () => {
  const qa = parse('qa-plan.md');
  const plan = parse('plan.md');
  assert.deepEqual(checkDoc(qa), []);
  assert.deepEqual(checkDoc(plan, { scenarios: scenarios(qa), roles: ['dev'] }), []);
  assert.deepEqual(planTasks(plan).map(({ n, name, role, tier, wave, dependsOn, files, covers, line }) =>
    ({ n, name, role, tier, wave, dependsOn, files, covers, line })), [
    { n: 1, name: 'Write tests', role: 'dev', tier: 'sol', wave: 1, dependsOn: [], files: ['test/item.test.ts'], covers: ['S1', 'S2'], line: 10 },
    { n: 2, name: 'Create item', role: 'dev', tier: 'sol', wave: 2, dependsOn: [1], files: ['src/item.ts'], covers: ['S1'], line: 18 },
    { n: 3, name: 'Delete item', role: 'dev', tier: 'sol', wave: 2, dependsOn: [1], files: ['src/delete.ts'], covers: ['S2'], line: 26 },
  ]);
});

test('QA plan reports each invalid scenario value at its row and missing risk section', () => {
  const original = load('qa-plan.md');
  finding('qa-plan.md', original.replace('S1 | Create item | F1 | automated', 'S1 | Create item | F1 | scripted'), 'scenario S1: Mode must be automated or manual', 8);
  finding('qa-plan.md', original.replace('automated | y |', 'automated | yes |'), 'scenario S1: User-facing must be y or n', 8);
  finding('qa-plan.md', original.replace('test/item.test.ts: creates item', ''), 'scenario S1: automated scenario names no Test', 8);
  finding('qa-plan.md', original.replace('S1 | Create item', 'X1 | Create item'), 'scenario X1: Id must be S<n>', 8);
  finding('qa-plan.md', original.replace('S1 | Create item |', 'S1 |  |'), 'scenario S1: Scenario is required', 8);
  finding('qa-plan.md', original.replace('Create item | F1 |', 'Create item | other |'), 'scenario S1: Source must be an acceptance criterion or F<n>', 8);
  finding('qa-plan.md', original.replace('Create item | F1 |', 'Create item |  |'), 'scenario S1: Source must be an acceptance criterion or F<n>', 8);
  finding('qa-plan.md', original.replace(/\| Id \| Scenario[\s\S]+?(?=## Risk areas)/, ''), 'Scenarios must be a table with columns Id | Scenario | Source | Mode | User-facing | Test', 4);
  finding('qa-plan.md', original.replace('| S3 |', '\n| S3 |'), 'S3 is outside the Scenarios table; a blank or non-table line above it ends the table', 11);
  finding('qa-plan.md', original.replace('Review layout |', 'Review | layout |'), 'S3: row has 7 cells but the header has 6; escape a | inside a cell as \\|', 10);
  const withoutRisks = original.replace('## Risk areas\n', '');
  finding('qa-plan.md', withoutRisks, 'missing section Risk areas', 1);
});

test('QA plan accepts AC and feature plus AC sources', () => {
  const original = load('qa-plan.md');
  for (const source of ['AC1', 'AC-1', 'F1 AC2']) {
    assert.deepEqual(checkDoc(parse('qa-plan.md', original.replace('Create item | F1 |', `Create item | ${source} |`))), []);
  }
});

test('plan reports missing fields, scenario coverage, wave conflicts and unknown roles', () => {
  const original = load('plan.md');
  const ctx = { scenarios: scenarios(parse('qa-plan.md')), roles: ['dev'] };
  finding('plan.md', original.replace('**Tier:** sol\n**Wave:** 2', '**Wave:** 2'), 'Task 3 missing Tier', 26, ctx);
  finding('plan.md', original.replace('**Covers:** S1, S2', '**Covers:** S1'), 'Task 1 must cover every automated scenario (missing S2)', 10, ctx);
  finding('plan.md', original.replace('**Wave:** 2\n**Depends on:** 1', '**Wave:** 1\n**Depends on:** none'), 'Task 1 must be the only task in wave 1', 10, ctx);
  finding('plan.md', original.replace('**Covers:** S2', '**Covers:** S3'), 'automated scenario S2 is not covered by any task after Task 1', 10, ctx);
  finding('plan.md', original.replace('**Depends on:** 1\n**Files:** src/delete.ts', '**Depends on:** 2\n**Files:** src/delete.ts'), 'Task 2 and Task 3 share wave 2 but Task 3 depends on Task 2', 26, ctx);
  finding('plan.md', original.replace('**Files:** src/delete.ts', '**Files:** src/item.ts'), 'Task 2 and Task 3 share wave 2 and both touch src/item.ts', 26, ctx);
  finding('plan.md', original.replace('- Role: dev', '- Role: intern'), 'Task 2: unknown role intern', 18, ctx);
});

test('plan treats blank task fields as missing while none is valid for Depends on', () => {
  const original = load('plan.md');
  const ctx = { scenarios: scenarios(parse('qa-plan.md')), roles: ['dev'] };
  finding('plan.md', original.replace('**Role:** dev', '**Role:** '), 'Task 1 missing Role', 10, ctx);
  const blankWave = original.replace('- Wave: 2', '- Wave: ');
  finding('plan.md', blankWave, 'Task 2 missing Wave', 18, ctx);
  assert.ok(Number.isNaN(planTasks(parse('plan.md', blankWave))[1]?.wave));
  assert.deepEqual(planTasks(parse('plan.md'))[0]?.dependsOn, []);
});

test('checkPath loads sibling QA plan and reports missing sibling or unknown doc', () => {
  const root = tempDir('maestro-check-');
  try {
    mkdirSync(join(root, 'feature'));
    writeFileSync(join(root, 'feature/plan.md'), load('plan.md'));
    assert.deepEqual(checkPath(root, 'feature/plan.md', ['dev']), [{ path: 'feature/plan.md', line: 1, message: 'missing qa-plan.md' }]);
    writeFileSync(join(root, 'feature/qa-plan.md'), load('qa-plan.md'));
    assert.deepEqual(checkPath(root, 'feature/plan.md', ['dev']), []);
    assert.deepEqual(checkPath(root, 'feature/unknown.md', ['dev']), [{ path: 'feature/unknown.md', line: 1, message: 'not a workflow doc' }]);
    writeFileSync(join(root, 'feature/ux.md'), load('ux.md'));
    assert.deepEqual(checkPath(root, 'feature/ux.md', ['dev']), [{ path: 'feature/ux.md', line: 7, message: 'List screen names missing mockup mockups/list.html' }]);
    mkdirSync(join(root, 'feature/mockups'));
    writeFileSync(join(root, 'feature/mockups/list.html'), 'list');
    assert.deepEqual(checkPath(root, 'feature/ux.md', ['dev']), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('F12 S3 ready-form plan check uses the candidate commit QA scenarios and sibling availability', () => {
  const plan = parse('plan.md');
  const currentQa = parse('qa-plan.md');
  assert.deepEqual(checkDoc(plan, { scenarios: scenarios(currentQa), roles: ['dev'], exists: () => true }), []);
  const historicalQa = parse('qa-plan.md', load('qa-plan.md').replace('\n\n## Risk areas',
    '\n| S4 | Later automated requirement | F1 | automated | n | test/item.test.ts: later requirement |\n\n## Risk areas'));
  assert.ok(checkDoc(plan, { scenarios: scenarios(historicalQa), roles: ['dev'], exists: () => true }).length > 0,
    'a plan whose coverage only becomes valid in a later QA-plan snapshot must not be backdated as ready');
  const root = tempDir('maestro-f12-snapshot-');
  try {
    mkdirSync(join(root, 'feature'));
    writeFileSync(join(root, 'feature/plan.md'), load('plan.md'));
    assert.deepEqual(checkPath(root, 'feature/plan.md', ['dev']), [
      { path: 'feature/plan.md', line: 1, message: 'missing qa-plan.md' },
    ], 'a missing same-snapshot QA sibling makes the candidate unready');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F12 task 2 ready time follows the first ready commit in ancestry order, not the earliest clock', () => {
  const root = tempDir('maestro-f12-history-order-');
  const env = { ...process.env } as Record<string, string>;
  const relPath = 'feature/plan.md';
  const commit = (date: string, message: string) => {
    execFileSync('git', ['-C', root, 'commit', '-qam', message], {
      env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  };
  try {
    mkdirSync(join(root, 'feature'));
    writeFileSync(join(root, relPath), load('plan.md'));
    writeFileSync(join(root, 'feature/qa-plan.md'), load('qa-plan.md'));
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'config', 'user.name', 't']);
    execFileSync('git', ['-C', root, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', root, 'add', '-A']);
    commit('2030-01-01T00:00:00Z', 'ready plan');
    writeFileSync(join(root, relPath), `${load('plan.md')}\nFurther detail.\n`);
    commit('2029-01-01T00:00:00Z', 'revised with an earlier clock');
    assert.deepEqual(checkPath(root, relPath, ['dev']), [], 'both revisions are ready');
    assert.equal(earliestReadyCommit(root, relPath, env, ['dev']), Date.parse('2030-01-01T00:00:00Z'),
      'a later commit with an earlier committer date must not move the ready time backward');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
