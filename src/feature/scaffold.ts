import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DocType } from './doc.ts';
import { FeatureError, issueLabel, type FeatureRef } from './ref.ts';

export const TEMPLATE_DIR = fileURLToPath(new URL('../../workflow/templates/', import.meta.url));

export function scaffold(root: string, type: DocType, ref: FeatureRef, today: string, dir = TEMPLATE_DIR, env?: Record<string, string>): string {
  const filename = type === 'prd' || type === 'notes'
    ? `${today}-${ref.prd}${type === 'notes' ? '.notes' : ''}.md`
    : `${type}.md`;
  const destination = type === 'prd' || type === 'notes'
    ? join('.maestro', 'docs', 'prd', filename)
    : join(ref.folder ?? '', filename);
  const absolute = join(root, destination);
  if (existsSync(absolute)) throw new FeatureError('exists', `${destination} exists`);

  const sha = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', env }).trim();
  const feature = ref.id
    ? `${ref.id} ${ref.title}${ref.issue ? ` (${issueLabel(ref.issue)})` : ''}`
    : ref.title;
  let text = readFileSync(join(dir, `${type}.md`), 'utf8')
    .replaceAll('{{title}}', ref.title)
    .replaceAll('{{feature}}', feature)
    .replaceAll('{{prd}}', `${ref.prdPath}@${sha}`)
    .replaceAll('{{date}}', today);
  if (type === 'qa-plan' && !text.includes('## Sign-off readiness')) text = text.replace('## Risk areas', `## Sign-off readiness
| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|

### Seed data and fixtures

### Accounts

### Flags and config

### Services

### Stubs and reset

### Setup command

## Risk areas`);

  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, text);
  return relative(root, absolute);
}
