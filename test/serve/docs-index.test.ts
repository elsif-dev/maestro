import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDocsIndex, repoDocsRoots, resolveRepoDocPath, safeRepoDocsRoots, scanRepoDocs } from '../../src/serve/docs-index.ts';

function setupDocs(): string {
  const root = mkdtempSync(join(tmpdir(), 'maestro-docs-index-'));
  const docs = join(root, '.maestro/docs');
  mkdirSync(join(docs, 'prd'), { recursive: true });
  writeFileSync(join(docs, 'prd/2026-01-01-shop.md'), '# Shop\n**Status:** Approved\n');
  mkdirSync(join(docs, 'features/shop/F1-cart'), { recursive: true });
  writeFileSync(join(docs, 'features/shop/F1-cart/architecture.md'), '# Architecture\n**Status:** Draft\n**Feature:** F1 cart (#42)\n');
  writeFileSync(join(docs, 'features/shop/F1-cart/qa-plan.md'), '# QA\n**Status:** Draft\n');
  writeFileSync(join(docs, 'features/shop/F1-cart/ux.md'), '# UX\n');
  mkdirSync(join(docs, 'ux/checkout-redesign'), { recursive: true });
  writeFileSync(join(docs, 'ux/checkout-redesign/notes.md'), '# Notes\n');
  writeFileSync(join(docs, 'readme.md'), '# Readme\n');
  mkdirSync(join(docs, '.hidden'), { recursive: true });
  writeFileSync(join(docs, '.hidden/secret.md'), '# Secret\n');
  writeFileSync(join(docs, '.dotfile.md'), '# Dotfile\n');
  mkdirSync(join(root, 'outside'), { recursive: true });
  writeFileSync(join(root, 'outside/escape.md'), '# Escape\n');
  symlinkSync(join(root, 'outside'), join(docs, 'features/shop/linked'));
  return root;
}

test('buildDocsIndex groups prd, feature, ux and other docs, skipping dotfiles and symlinks', () => {
  const root = setupDocs();
  const index = buildDocsIndex(root);
  assert.equal(index.prds.length, 1);
  assert.equal(index.prds[0]!.title, 'Shop');
  assert.equal(index.prds[0]!.status, 'Approved');

  assert.equal(index.features.length, 1);
  assert.equal(index.features[0]!.feature, 'shop/F1-cart');
  assert.deepEqual(index.features[0]!.docs.map((d) => d.relPath.split('/').at(-1)), ['architecture.md', 'qa-plan.md', 'ux.md']);
  assert.deepEqual(index.features[0]!.docs[0]!.issues, ['#42']);

  assert.equal(index.ux.length, 1);
  assert.equal(index.ux[0]!.slug, 'checkout-redesign');

  assert.equal(index.other.length, 1);
  assert.equal(index.other[0]!.relPath, 'readme.md');

  assert.ok(!index.all.includes('.dotfile.md'));
  assert.ok(!index.all.some((p) => p.startsWith('.hidden/')));
  assert.ok(!index.all.some((p) => p.includes('linked')));
});

test('buildDocsIndex returns an empty index when .maestro or .maestro/docs is itself a symlink', () => {
  const root1 = mkdtempSync(join(tmpdir(), 'maestro-docs-index-symlink-'));
  mkdirSync(join(root1, 'outside/.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(root1, 'outside/.maestro/docs/prd/2026-01-01-shop.md'), '# Shop\n');
  symlinkSync(join(root1, 'outside/.maestro'), join(root1, '.maestro'));
  assert.deepEqual(buildDocsIndex(root1), { prds: [], features: [], ux: [], other: [], all: [] });

  const root2 = mkdtempSync(join(tmpdir(), 'maestro-docs-index-symlink2-'));
  mkdirSync(join(root2, '.maestro'), { recursive: true });
  mkdirSync(join(root2, 'outside-docs/prd'), { recursive: true });
  writeFileSync(join(root2, 'outside-docs/prd/2026-01-01-shop.md'), '# Shop\n');
  symlinkSync(join(root2, 'outside-docs'), join(root2, '.maestro/docs'));
  assert.deepEqual(buildDocsIndex(root2), { prds: [], features: [], ux: [], other: [], all: [] });
});

test('repoDocsRoots keeps only plain <dir>/** entries and skips .maestro/docs/**', () => {
  assert.deepEqual(repoDocsRoots(['docs/**', '**/*.md', '.maestro/docs/**', 'notes/**']), ['docs', 'notes']);
});

test('repoDocsRoots rejects traversal, absolute, empty and dot-prefixed roots', () => {
  assert.deepEqual(repoDocsRoots([
    '../private/**', '/etc/**', './docs/**', '.git/**', 'docs/../../secret/**', 'ok/**',
  ]), ['ok']);
});

test('safeRepoDocsRoots rejects a root that is itself a symlink, or escapes the repo via realpath', () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-repo-root-safety-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
  mkdirSync(join(root, 'outside'), { recursive: true });
  writeFileSync(join(root, 'outside/leak.md'), '# Leak\n');
  symlinkSync(join(root, 'outside'), join(root, 'linked'));

  assert.deepEqual(safeRepoDocsRoots(root, ['docs/**', 'linked/**', 'missing/**']), ['docs']);
});

test('scanRepoDocs scans configured roots and flags docs/superpowers/** as historical', () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-repo-docs-'));
  mkdirSync(join(root, 'docs/superpowers/specs'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
  writeFileSync(join(root, 'docs/superpowers/specs/plan.md'), '# Plan\n');
  const rows = scanRepoDocs(root, ['docs/**', '.maestro/docs/**']);
  assert.equal(rows.length, 2);
  const guide = rows.find((r) => r.relPath === 'docs/guide.md')!;
  assert.equal(guide.historical, false);
  const plan = rows.find((r) => r.relPath === 'docs/superpowers/specs/plan.md')!;
  assert.equal(plan.historical, true);
});

test('scanRepoDocs never lists titles reached through a symlinked root', () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-repo-docs-symlink-'));
  mkdirSync(join(root, 'outside'), { recursive: true });
  writeFileSync(join(root, 'outside/leak.md'), '# Leak\n');
  symlinkSync(join(root, 'outside'), join(root, 'linked'));
  assert.deepEqual(scanRepoDocs(root, ['linked/**']), []);
});

test('resolveRepoDocPath refuses traversal, encoded traversal, symlink escape, dotfiles and non-.md', () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-repo-path-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
  mkdirSync(join(root, 'secret'), { recursive: true });
  writeFileSync(join(root, 'secret/x.md'), '# Secret\n');
  symlinkSync(join(root, 'secret/x.md'), join(root, 'docs/escape.md'));
  writeFileSync(join(root, 'docs/.hidden.md'), '# Hidden\n');
  const docsPaths = ['docs/**'];

  assert.equal(resolveRepoDocPath(root, docsPaths, 'docs/guide.md'), join(root, 'docs/guide.md'));
  assert.equal(resolveRepoDocPath(root, docsPaths, '../secret/x.md'), null);
  assert.equal(resolveRepoDocPath(root, docsPaths, 'docs/../../secret/x.md'), null);
  assert.equal(resolveRepoDocPath(root, docsPaths, 'docs%2f%2e%2e%2fsecret%2fx.md'), null);
  assert.equal(resolveRepoDocPath(root, docsPaths, 'docs/escape.md'), null);
  assert.equal(resolveRepoDocPath(root, docsPaths, 'docs/.hidden.md'), null);
  assert.equal(resolveRepoDocPath(root, docsPaths, 'docs/guide.txt'), null);
  assert.equal(resolveRepoDocPath(root, docsPaths, 'other/guide.md'), null);
});

test('resolveRepoDocPath refuses a file reached through a symlinked root, even with a clean relative path', () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-repo-path-symlink-'));
  mkdirSync(join(root, 'outside'), { recursive: true });
  writeFileSync(join(root, 'outside/leak.md'), '# Leak\n');
  symlinkSync(join(root, 'outside'), join(root, 'linked'));
  assert.equal(resolveRepoDocPath(root, ['linked/**'], 'linked/leak.md'), null);
});

test('resolveRepoDocPath refuses a configured root given with traversal or as an absolute path', () => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-repo-path-badroot-'));
  mkdirSync(join(root, 'secret'), { recursive: true });
  writeFileSync(join(root, 'secret/x.md'), '# Secret\n');
  assert.equal(resolveRepoDocPath(root, ['../secret/**'], '../secret/x.md'), null);
  assert.equal(resolveRepoDocPath(root, [`${root}/secret/**`], `${root}/secret/x.md`), null);
});
