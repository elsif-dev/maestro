import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

for (const file of ['plugin/skills/feature-start/stages/f7-verify.md', 'plugin/skills/signoff/SKILL.md', 'agents/qa.md']) {
  test(`${file}: sandboxed QA verifies readiness through its host-side worker tools`, () => {
    const text = read(file);
    assert.match(text, /`feature_signoff`|feature_signoff \{/, `${file}: must name the feature_signoff worker tool`);
    assert.match(text, /`serve`/, `${file}: must name the serve worker tool`);
  });
}

test('f7-verify names the signoff grant the qa role needs', () => {
  assert.match(read('plugin/skills/feature-start/stages/f7-verify.md'), /grants: \{signoff: true\}/);
});
