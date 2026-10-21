import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { UsageError } from '../../src/dispatch/launch.ts';
import { FeatureError, currentRef, listPrds, resolveRef, slugify } from '../../src/feature/ref.ts';

function fixture(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'maestro-feature-ref-'));
  const prdDir = join(root, '.maestro/docs/prd');
  mkdirSync(prdDir, { recursive: true });
  const doc = (rows: string, sections: string) => [
    '# Product', '## Sub-features',
    '| Id | Sub-feature | Epic | Serves | Depends on | Issue |',
    '| --- | --- | --- | --- | --- | --- |', rows, sections,
  ].join('\n');
  writeFileSync(join(prdDir, '2026-10-01-foo.md'), doc('| F3 | Export → CSV (beta) | E1 | users | | #42 |', '### F3. Export → CSV (beta)'));
  writeFileSync(join(prdDir, '2026-10-02-bar.md'), doc('| F3 | Other export | E1 | users | | |\n| F4 | Another feature | E1 | users | | |', '### F3. Other export\n### F4. Another feature'));
  writeFileSync(join(prdDir, '2026-10-01-foo.notes.md'), '# notes');
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('lists PRDs and resolves qualified, bare, and PRD refs', () => {
  const f = fixture();
  try {
    assert.deepEqual(listPrds(f.root).map(({ prd }) => prd), ['foo', 'bar']);
    const feature = resolveRef(f.root, 'foo F3');
    assert.deepEqual(feature, {
      kind: 'feature', prd: 'foo', prdPath: join(f.root, '.maestro/docs/prd/2026-10-01-foo.md'),
      id: 'F3', title: 'Export → CSV (beta)', slug: 'export-csv-beta',
      key: 'foo/F3-export-csv-beta', folder: '.maestro/docs/features/foo/F3-export-csv-beta',
      branch: 'feat/foo-f3-export-csv-beta', issue: '#42',
    });
    assert.equal(resolveRef(f.root, 'F4').branch, 'feat/bar-f4-another-feature');
    assert.deepEqual(resolveRef(f.root, 'bar'), {
      kind: 'prd', prd: 'bar', prdPath: join(f.root, '.maestro/docs/prd/2026-10-02-bar.md'),
      id: null, title: 'Product', slug: 'bar', key: 'bar', folder: null,
      branch: 'prd/bar', issue: null,
    });
  } finally { f.cleanup(); }
});

test('feature refs ignore placeholder issue cells', () => {
  const f = fixture();
  try {
    const path = join(f.root, '.maestro/docs/prd/2026-10-01-foo.md');
    const contents = (issue: string) => [
      '# Product', '## Sub-features',
      '| Id | Sub-feature | Epic | Serves | Depends on | Issue |',
      '| --- | --- | --- | --- | --- | --- |',
      `| F3 | Export → CSV (beta) | E1 | users | | ${issue} |`,
      '### F3. Export → CSV (beta)',
    ].join('\n');
    writeFileSync(path, contents('TBD'));
    assert.equal(resolveRef(f.root, 'foo F3').issue, null);
    writeFileSync(path, contents('#42'));
    assert.equal(resolveRef(f.root, 'foo F3').issue, '#42');
  } finally { f.cleanup(); }
});

test('ambiguous and unknown feature refs carry stable errors', () => {
  const f = fixture();
  try {
    assert.throws(() => resolveRef(f.root, 'F3'), (error: unknown) => {
      assert.ok(error instanceof FeatureError);
      assert.equal(error.code, 'ambiguous');
      assert.equal(error.message, 'F3 is in foo, bar; use "<prd> F3"');
      return true;
    });
    assert.throws(() => resolveRef(f.root, 'F7'), (error: unknown) => {
      assert.ok(error instanceof FeatureError);
      assert.equal(error.code, 'not_found');
      assert.equal(error.message, 'no F7 in any PRD');
      return true;
    });
  } finally { f.cleanup(); }
});

test('slugify normalizes unicode and truncates on a dash boundary', () => {
  assert.equal(slugify('Export → CSV (beta)', 'f3'), 'export-csv-beta');
  assert.equal(slugify('日本', 'f3'), 'f3');
  const subFeatureName = `${'a'.repeat(38)}-${'b'.repeat(21)}`;
  assert.equal(subFeatureName.length, 60);
  const slug = slugify(subFeatureName, 'f3');
  assert.equal(slug, 'a'.repeat(38));
  assert.ok(slug.length <= 40);
});

test('synchronous resolution directs issue refs to the tracker resolver', () => {
  const f = fixture();
  try {
    for (const ref of ['#42', 'T57', 'https://github.com/o/r/issues/42']) {
      assert.throws(() => resolveRef(f.root, ref), (error: unknown) => {
        assert.ok(error instanceof UsageError);
        assert.equal(error.message, 'issue refs require the tracker');
        return true;
      });
    }
  } finally { f.cleanup(); }
});

test('currentRef resolves PRD and computed feature branches only', () => {
  const f = fixture();
  try {
    assert.equal(currentRef(f.root, 'prd/foo')?.kind, 'prd');
    const feature = resolveRef(f.root, 'foo F3');
    assert.equal(currentRef(f.root, feature.branch)?.key, feature.key);
    assert.equal(currentRef(f.root, 'main'), null);
  } finally { f.cleanup(); }
});

test('currentRef uses the existing task folder when its slug contains another task marker', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, '.maestro/docs/features/demo/T57-update-t2-task'), { recursive: true });
    const ref = currentRef(f.root, 'feat/demo-t57-update-t2-task');
    assert.equal(ref?.key, 'demo/T57-update-t2-task');
    assert.equal(ref?.id, 'T57');
    mkdirSync(join(f.root, '.maestro/docs/features/demo/T57-t2-task'), { recursive: true });
    assert.equal(currentRef(f.root, 'feat/demo-t57-t2-task')?.id, 'T57');
  } finally { f.cleanup(); }
});

test('currentRef prefers a known PRD slug among ambiguous task-branch markers', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, '.maestro/docs/prd/2026-10-03-zzz-t10-alpha.md'), '# Zzz\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n| --- | --- | --- | --- | --- | --- |\n');
    const ref = currentRef(f.root, 'feat/zzz-t10-alpha-t57-fix');
    assert.equal(ref?.prd, 'zzz-t10-alpha');
    assert.equal(ref?.id, 'T57');
    assert.equal(ref?.slug, 'fix');
  } finally { f.cleanup(); }
});

test('currentRef falls back to the last marker when no candidate prd is known', () => {
  const f = fixture();
  try {
    const ref = currentRef(f.root, 'feat/qqq-t3-beta-t8-gamma');
    assert.equal(ref?.prd, 'qqq-t3-beta');
    assert.equal(ref?.id, 'T8');
    assert.equal(ref?.slug, 'gamma');
  } finally { f.cleanup(); }
});

test('a new PRD branch has a dated ref before its document exists', () => {
  const f = fixture();
  try {
    const ref = currentRef(f.root, 'prd/new-idea', '2026-10-20');
    assert.equal(ref?.prdPath, join(f.root, '.maestro/docs/prd/2026-10-20-new-idea.md'));
    assert.equal(ref?.kind, 'prd');
  } finally { f.cleanup(); }
});
