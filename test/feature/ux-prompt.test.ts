import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const skill = () => readFileSync(new URL('../../plugin/skills/feature-start/stages/f2-ux.md', import.meta.url), 'utf8');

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

function pathSections(prompt: string, path: 'Prose' | 'Rendered'): string | null {
  const lines = prompt.split('\n');
  const bodies: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== `### ${path}`) continue;
    const body: string[] = [];
    for (index += 1; index < lines.length && !/^#{2,3}\s/.test(lines[index]!); index += 1) {
      body.push(lines[index]!);
    }
    bodies.push(body.join('\n'));
    index -= 1;
  }
  return bodies.length ? bodies.join('\n') : null;
}

test('F10 S3 UX prompt starts gate, opens URL, then asks in pane and routes changes', () => {
  const prompt = skill();
  assert.match(prompt, /feature ux-start/);
  assert.ok(prompt.indexOf('ux-start') < prompt.indexOf('open_page'));
  const rendered = pathSections(prompt, 'Rendered');
  assert.ok(rendered, 'f2-ux.md is missing a ### Rendered subsection');
  assert.ok(rendered.indexOf('open_page') >= 0 && rendered.indexOf('open_page') < rendered.indexOf('AskUserQuestion:'));
  assert.match(rendered, /ux-designer/);
  assert.match(rendered, /live annotator/);
  assert.match(rendered, /\.htm/);
  assert.match(rendered, /\.ansi/);
  assert.doesNotMatch(rendered, /<button|approve button/i);
});

test('F13 S8 UX prompt branches on the reported path and does not classify artifacts itself', () => {
  const prompt = skill();
  const prose = pathSections(prompt, 'Prose');
  const rendered = pathSections(prompt, 'Rendered');
  assert.ok(prose, 'f2-ux.md is missing a ### Prose subsection');
  assert.ok(rendered, 'f2-ux.md is missing a ### Rendered subsection');

  assert.deepEqual([...prompt.matchAll(/^## (.+)$/gm)].map((match) => match[1]),
    ['Enter when', 'Dispatch', 'Check', 'Gate', 'On changes', 'Exit']);
  for (const heading of ['## Dispatch', '## Gate', '## On changes']) {
    const body = sectionOf(prompt, heading);
    assert.ok(body);
    assert.ok(body.indexOf('### Prose') < body.indexOf('### Rendered'), `${heading} must order both paths`);
  }

  const entry = sectionOf(prompt, '## Enter when');
  assert.ok(entry);
  assert.equal((entry.match(/ux-start/g) ?? []).length, 1, 'UX start must be called once above both branches');
  assert.match(entry, /path/);
  assert.match(entry, /fails?\b[\s\S]*stop|stop[\s\S]*fails?\b/i);
  assert.doesNotMatch(entry, /mockups\/|\.html|\.ansi/);

  assert.match(prose!, /ux\.md/);
  assert.match(prose!, /pane/);
  assert.match(prose!, /AskUserQuestion:/);
  assert.doesNotMatch(prose!, /open_page/);

  assert.match(sectionOf(prompt, '## Check')!, /feature check <folder>\/ux\.md/);
  assert.match(sectionOf(prompt, '## Exit')!, /feature approve <folder>\/ux\.md/);

  assert.match(rendered!, /open_page/);
  assert.ok(rendered!.indexOf('open_page') < rendered!.indexOf('AskUserQuestion:'));
  assert.match(rendered!, /pane/);
  assert.match(rendered!, /ux-designer/);
  assert.match(rendered!, /live annotator/);

  assert.match(prompt, /path[^\n]*\bprose\b/i);
  assert.match(prompt, /path[^\n]*\brendered\b/i);
});
