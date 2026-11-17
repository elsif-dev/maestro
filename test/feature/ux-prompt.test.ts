import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const skill = () => readFileSync(new URL('../../plugin/skills/feature-start/stages/f2-ux.md', import.meta.url), 'utf8');

/** Return a `## `-delimited section body, or null when the section is absent. */
function sectionOf(prompt: string, heading: string): string | null {
  const lines = prompt.split('\n');
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return null;
  const body: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index]!)) break;
    body.push(lines[index]!);
  }
  return body.join('\n');
}

test('F10 S3 UX prompt starts gate, opens URL, then asks in pane and routes changes', () => {
  const prompt = skill();
  assert.match(prompt, /feature ux-start/);
  assert.ok(prompt.indexOf('ux-start') < prompt.indexOf('open_page'));
  const rendered = sectionOf(prompt, '## Rendered') ?? prompt;
  assert.ok(rendered.indexOf('open_page') < rendered.indexOf('approval'));
  assert.match(rendered, /ux-designer/);
  assert.match(rendered, /live annotator/);
  assert.match(rendered, /\.htm/);
  assert.match(rendered, /\.ansi/);
  assert.doesNotMatch(rendered, /<button|approve button/i);
});

test('F13 S8 UX prompt branches on the reported path and does not classify artifacts itself', () => {
  const prompt = skill();
  const prose = sectionOf(prompt, '## Prose');
  const rendered = sectionOf(prompt, '## Rendered');
  assert.ok(prose, 'f2-ux.md is missing a ## Prose section');
  assert.ok(rendered, 'f2-ux.md is missing a ## Rendered section');

  const entry = prompt.slice(0, prompt.indexOf('## Prose'));
  assert.equal((entry.match(/ux-start/g) ?? []).length, 1, 'UX start must be called once above both branches');
  assert.match(entry, /path/);
  assert.match(entry, /fails?\b[\s\S]*stop|stop[\s\S]*fails?\b/i);
  assert.doesNotMatch(entry, /mockups\/|\.html|\.ansi/);

  assert.match(prose!, /ux\.md/);
  assert.match(prose!, /feature check/);
  assert.match(prose!, /pane/);
  assert.match(prose!, /feature approve/);
  assert.doesNotMatch(prose!, /open_page/);

  assert.match(rendered!, /open_page/);
  assert.ok(rendered!.indexOf('open_page') < rendered!.indexOf('approval'));
  assert.match(rendered!, /ux-designer/);
  assert.match(rendered!, /live annotator/);

  assert.match(prompt, /path[^\n]*\bprose\b/i);
  assert.match(prompt, /path[^\n]*\brendered\b/i);
});
