import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from '../helpers/tmp.ts';

test('F10 S2 feature UX refs open the mockup index and preserve UX slug URLs', async () => {
  const { refToUrlPath } = await import('../../src/serve/doc-url.ts');
  const root = tempDir('maestro-open-f10-');
  const folder = '.maestro/docs/features/demo/F1-feature';
  mkdirSync(join(root, folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, folder, 'mockups/index.html'), '<h1>x</h1>');
  const uxFolder = '.maestro/docs/ux/my-slug';
  mkdirSync(join(root, uxFolder, 'mockups'), { recursive: true });
  writeFileSync(join(root, uxFolder, 'ux.md'), '# UX\n');
  const feature = { kind: 'feature' as const, prd: 'demo', prdPath: '.maestro/docs/prd/demo.md', id: 'F1', title: 'Feature', slug: 'feature', key: 'demo/F1-feature', folder, branch: 'feature/demo/F1-feature', issue: null };
  assert.equal(refToUrlPath(root, feature, 'ux'), '/mockups/demo/F1-feature/');
  assert.equal(refToUrlPath(root, 'my-slug', 'ux'), '/ux/my-slug/');
});
