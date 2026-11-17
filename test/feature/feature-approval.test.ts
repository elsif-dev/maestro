import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from '../helpers/tmp.ts';

test('F10 S1 feature approval artifacts retain mockups, frames, and version snapshots', async () => {
  const { listRenderables } = await import('../../src/ux/renderables.ts');
  const root = tempDir('maestro-f10-artifacts-');
  const mockups = join(root, 'mockups');
  mkdirSync(join(mockups, 'nested'), { recursive: true });
  mkdirSync(join(root, 'versions/v1'), { recursive: true });
  writeFileSync(join(mockups, 'nested/ui.html'), '<h1>UI</h1>');
  writeFileSync(join(mockups, 'nested/cli-success.txt'), 'done');
  writeFileSync(join(mockups, 'nested/cli-error.ansi'), '\u001b[31mfailed\u001b[0m');
  writeFileSync(join(root, 'versions/v1/snapshot.html'), '<h1>old</h1>');
  try {
    assert.deepEqual(listRenderables(mockups), ['nested/cli-error.ansi', 'nested/cli-success.txt', 'nested/ui.html']);
    assert.equal((await import('node:fs')).existsSync(join(root, 'versions/v1/snapshot.html')), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
