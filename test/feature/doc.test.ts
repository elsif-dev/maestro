import assert from 'node:assert/strict';
import test from 'node:test';
import { docType, parseDoc, section, setStatus, tableIn } from '../../src/feature/doc.ts';

const source = [
  '# T',
  '**Status:** Draft',
  '**Feature:** F3 Export (#42)',
  '## A',
  '### F1. X',
  '## B',
].join('\n');

test('parseDoc reads title, status, fields and sections', () => {
  const doc = parseDoc('doc.md', source);
  assert.equal(doc.title, 'T');
  assert.equal(doc.status, 'Draft');
  assert.equal(doc.fields.feature?.value, 'F3 Export (#42)');
  assert.deepEqual(doc.sections.map(({ title, level }) => ({ title, level })), [
    { title: 'A', level: 2 },
    { title: 'F1. X', level: 3 },
    { title: 'B', level: 2 },
  ]);
  assert.equal(section(doc, 'a')?.end, 5);
});

test('CRLF and trailing spaces parse the same', () => {
  const expected = parseDoc('doc.md', source);
  const actual = parseDoc('doc.md', source.split('\n').map((line) => `${line}  `).join('\r\n'));
  assert.deepEqual(actual.title, expected.title);
  assert.deepEqual(actual.status, expected.status);
  assert.deepEqual(actual.fields, expected.fields);
  assert.deepEqual(actual.sections, expected.sections);
});

test('headings inside fences are ignored', () => {
  const doc = parseDoc('doc.md', '# T\n```md\n## Not\n```\n## Yes');
  assert.deepEqual(doc.sections.map(({ title }) => title), ['Yes']);
});

test('tableIn splits cells, honoring escaped and backticked pipes', () => {
  const doc = parseDoc('doc.md', '## Data\n| ID | Text | Code |\n| --- | --- | --- |\n| S1 | a \\| b | `x | y` |');
  const table = tableIn(doc, doc.sections[0]!);
  assert.ok(table);
  assert.deepEqual(table.header, ['ID', 'Text', 'Code']);
  assert.deepEqual(table.rows.map(({ cells }) => cells), [['S1', 'a | b', '`x | y`']]);
  assert.equal(table.rows[0]?.line, 4);
  assert.equal(table.line, 2);
});

test('setStatus replaces or inserts', () => {
  assert.equal(setStatus('# T\n**Status:** Draft\nbody', 'Approved'), '# T\n**Status:** Approved\nbody');
  assert.equal(setStatus('# T\nbody', 'Approved'), '# T\n**Status:** Approved\nbody');
});

test('docType by name', () => {
  assert.equal(docType('.maestro/docs/prd/thing.md'), 'prd');
  assert.equal(docType('.maestro/docs/prd/thing.notes.md'), 'notes');
  assert.equal(docType('.maestro/docs/features/x/architecture.md'), 'architecture');
  assert.equal(docType('.maestro/docs/features/x/ux.md'), 'ux');
  assert.equal(docType('.maestro/docs/features/x/qa-plan.md'), 'qa-plan');
  assert.equal(docType('.maestro/docs/features/x/plan.md'), 'plan');
  assert.equal(docType('.maestro/docs/features/x/signoff.md'), 'signoff');
  assert.equal(docType('README.md'), null);
});
