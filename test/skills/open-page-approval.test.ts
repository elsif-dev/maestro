import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const gates = [
  ['feature-start/stages/f2-ux.md', "kind: 'ux'", 'Approve these UX flows and mockups?'],
  ['feature-start/stages/f3-hld.md', "kind: 'architecture'", 'Approve this architecture?'],
  ['feature-start/stages/f4-qa-plan.md', "kind: 'qa-plan'", 'Approve this QA plan and its scenario coverage?'],
  ['feature-start/stages/f5-plan.md', "kind: 'plan'", 'Any changes before the reviewed plan is approved?'],
  ['feature-start/stages/task-path.md', "kind: 'plan'", 'Proceed with the reviewed task plan?'],
  ['feature-start/stages/f7-verify.md', "kind: 'signoff'", 'run the maestro:signoff skill'],
  ['prd/stages/p3-review.md', "kind: 'prd'", 'Have you reviewed the PRD and both reviews?'],
  ['prd/stages/p4-approve.md', "kind: 'prd'", 'Approve this PRD for backlog creation?'],
  ['prd/stages/p5-backlog.md', 'path:', 'Approve this exact issue batch?'],
  ['prd/stages/p6-merge.md', "kind: 'prd'", 'Merge this approved PRD and linked backlog?'],
  ['idea/SKILL.md', 'path:', 'AskUserQuestion'],
  ['ux-review/SKILL.md', "kind: 'mockup'", 'Does v0 match the current app?'],
  ['ux-review/SKILL.md', "kind: 'mockup'", 'Keep iterating, compare, revert, or settle?'],
  ['ux-review/SKILL.md', "kind: 'ux'", 'Approve this design?'],
  ['signoff/SKILL.md', "kind: 'signoff'", 'Which of these work as described?'],
] as const;

for (const [file, target, question] of gates) {
  test(`${file}: opens ${target} and prints its URL before ${question}`, () => {
    const lines = readFileSync(new URL(`../../plugin/skills/${file}`, import.meta.url), 'utf8').split('\n');
    const start = file === 'idea/SKILL.md' ? lines.findIndex((line) => line.includes('6. **Concept:**')) : 0;
    const gate = lines.findIndex((line, index) => index >= start && line.includes(question));
    assert.ok(gate >= 0, `${file}: missing gate ${question}`);
    const preceding = lines.slice(0, gate);
    const opened = preceding.findLastIndex((line, index) => /open_page|maestro open/.test(line) && preceding.slice(index, index + 4).some((near) => near.includes(target)));
    assert.ok(opened >= 0, `${file}: missing ${target} open_page before ${question}`);
    assert.ok(preceding.slice(opened, gate).some((line) => /\b(print|show|give|present|include|report)\b.*\b(url|link)\b/i.test(line)), `${file}: returned URL must be printed before ${question}`);
    if (file !== 'feature-start/stages/f7-verify.md' && file !== 'idea/SKILL.md') {
      assert.match(lines[gate]!, /AskUserQuestion/, `${file}: expected approval prompt`);
    }
  });
}

test('ux-review opens the actual proxy compare URL when a comparison is requested', () => {
  const lines = readFileSync(new URL('../../plugin/skills/ux-review/SKILL.md', import.meta.url), 'utf8').split('\n');
  const round = lines.findIndex((line) => line.includes('Keep iterating, compare, revert, or settle?'));
  const settle = lines.findIndex((line, index) => index > round && line.includes('Approve this design?'));
  const compare = lines.slice(round, settle).join('\n');
  assert.match(compare, /open_page|maestro open/);
  assert.match(compare, /url:.*compare\?file=/);
});

for (const [file, question] of [
  ['feature-start/stages/f7-verify.md', 'run the maestro:signoff skill'],
  ['signoff/SKILL.md', 'Which of these work as described?'],
  ['ux-review/SKILL.md', 'Approve this design?'],
] as const) {
  test(`${file}: app demo opens through proxy and clears annotations before ${question}`, () => {
    const lines = readFileSync(new URL(`../../plugin/skills/${file}`, import.meta.url), 'utf8').split('\n');
    const gate = lines.findIndex((line) => line.includes(question));
    assert.ok(gate >= 0, `${file}: missing gate ${question}`);
    const before = lines.slice(0, gate);
    const opened = before.findLastIndex((line, index) =>
      /open_page|maestro open/.test(line) && before.slice(index, index + 5).some((near) => /app_service|app_port|--app-service|--app-port|app:\s*\{/.test(near)));
    assert.ok(opened >= 0, `${file}: open the app target before approval`);
    assert.ok(before.slice(opened, opened + 5).some((line) => /app_slug|--app-slug|slug:/.test(line)), `${file}: use the feature or review slug`);
    const annotations = before.findIndex((line, index) => index > opened && /\bux_annotations\b/.test(line));
    assert.ok(annotations > opened, `${file}: read annotations after opening the app`);
    const addressed = before.findIndex((line, index) => index > annotations && /\bux_address\b/.test(line));
    assert.ok(addressed > annotations, `${file}: address pending annotations before approval`);
  });
}
