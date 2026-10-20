import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkDoc } from '../../src/feature/check.ts';
import { parseDoc, section, type DocType } from '../../src/feature/doc.ts';
import { FeatureError, type FeatureRef } from '../../src/feature/ref.ts';
import { scaffold } from '../../src/feature/scaffold.ts';

const headings: Record<DocType, string[]> = {
  prd: ['Problem', 'Who it serves', 'Outcomes', 'Sub-features', 'Out of scope', 'Risks and open questions'],
  notes: [],
  architecture: ['Decisions', 'Reuse', 'Interfaces', 'Data flow', 'Failure handling', 'Risks'],
  ux: ['Flows', 'Screens and states', 'Accessibility'],
  'qa-plan': ['Scenarios', 'Risk areas'],
  plan: ['Global constraints', 'Waves'],
  signoff: [],
};

const ref: FeatureRef = {
  kind: 'feature', prd: 'checkout', prdPath: '.maestro/docs/prd/2026-10-20-checkout.md',
  id: 'F3', title: 'Gift checkout', slug: 'gift-checkout', key: 'checkout/F3-gift-checkout',
  folder: '.maestro/docs/features/checkout/F3-gift-checkout', branch: 'feat/checkout-f3-gift-checkout', issue: '42',
};

function repository(): { root: string; sha: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'maestro-scaffold-'));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'init']);
  const sha = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { root, sha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('scaffold writes every document with required headings and replaces placeholders', (t) => {
  const repo = repository();
  t.after(repo.cleanup);
  for (const type of Object.keys(headings) as DocType[]) {
    const path = scaffold(repo.root, type, ref, '2026-10-20');
    const text = readFileSync(join(repo.root, path), 'utf8');
    const doc = parseDoc(path, text);
    assert.equal(doc.status, 'Draft', `${type} status`);
    for (const heading of headings[type]!) assert.ok(section(doc, heading), `${type} missing ${heading}`);
    const findings = checkDoc(doc, { exists: () => true });
    assert.ok(!findings.some(({ message }) => message.startsWith('missing section ') || message === 'missing Status'), `${type} check: ${findings.map(({ message }) => message).join(', ')}`);
    assert.doesNotMatch(text, /\{\{/);
    if (type !== 'prd') assert.match(text, /\*\*PRD:\*\* \.maestro\/docs\/prd\/2026-10-20-checkout\.md@[0-9a-f]{40}/);
  }
});

test('prd and notes use dated PRD paths, and PRD table has exact columns', (t) => {
  const repo = repository();
  t.after(repo.cleanup);
  const prdPath = scaffold(repo.root, 'prd', ref, '2026-10-20');
  const notesPath = scaffold(repo.root, 'notes', ref, '2026-10-20');
  assert.equal(prdPath, '.maestro/docs/prd/2026-10-20-checkout.md');
  assert.equal(notesPath, '.maestro/docs/prd/2026-10-20-checkout.notes.md');
  const prd = readFileSync(join(repo.root, prdPath), 'utf8');
  assert.match(prd, /\| Id \| Sub-feature \| Epic \| Serves \| Depends on \| Issue \|/);
});

test('scaffold rejects an existing destination with FeatureError exists', (t) => {
  const repo = repository();
  t.after(repo.cleanup);
  const path = join(repo.root, ref.folder!, 'architecture.md');
  mkdirSync(join(repo.root, ref.folder!), { recursive: true });
  writeFileSync(path, 'already here');
  assert.throws(() => scaffold(repo.root, 'architecture', ref, '2026-10-20'), (error) =>
    error instanceof FeatureError && error.code === 'exists' && error.message === `${join(ref.folder!, 'architecture.md')} exists`);
});
