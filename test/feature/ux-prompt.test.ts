import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('F10 S3 UX prompt starts gate, opens URL, then asks in pane and routes changes', () => {
  const prompt = readFileSync(new URL('../../plugin/skills/feature-start/stages/f2-ux.md', import.meta.url), 'utf8');
  assert.match(prompt, /feature ux-start/);
  assert.ok(prompt.indexOf('ux-start') < prompt.indexOf('open_page'));
  assert.ok(prompt.indexOf('open_page') < prompt.indexOf('approval'));
  assert.match(prompt, /ux-designer/);
  assert.match(prompt, /live annotator/);
  assert.match(prompt, /\.htm/);
  assert.match(prompt, /\.ansi/);
  assert.doesNotMatch(prompt, /<button|approve button/i);
});
