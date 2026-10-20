import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkDoc } from '../../src/feature/check.ts';
import { parseDoc } from '../../src/feature/doc.ts';

const dir = new URL('../fixtures/feature/', import.meta.url);
const load = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const parse = (name: string, text = load(name)) => parseDoc(name, text);

test('passing PRD, architecture and UX fixtures have no findings', () => {
  for (const name of ['prd.md', 'architecture.md', 'ux.md']) assert.deepEqual(checkDoc(parse(name), { exists: () => true }), []);
});

function finding(name: string, source: string, message: string, line: number, ctx?: Parameters<typeof checkDoc>[1]) {
  assert.deepEqual(checkDoc(parse(name, source), ctx), [{ path: name, line, message }]);
}

test('PRD reports missing required sections and status at the relevant line', () => {
  const original = load('prd.md');
  finding('prd.md', original.replace('## Problem\nProblem statement.\n', ''), 'missing section Problem', 20);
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

test('UX screen entries must name existing mockup files', () => {
  const original = load('ux.md');
  finding('ux.md', original.replace('`mockups/list.html`', '`mockups/missing.html`'), 'List screen names missing mockup mockups/missing.html', 7, { exists: () => false });
});
