import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { section, tableIn, type Doc } from './doc.ts';
import type { Scenario } from './signoff.ts';

export type Finding = { path: string; line: number; message: string };
export type CheckCtx = { exists?: (relToDocDir: string) => boolean; roles?: string[]; scenarios?: Scenario[] };

const prdSections = ['Problem', 'Who it serves', 'Outcomes', 'Sub-features', 'Out of scope', 'Risks and open questions'];
const architectureSections = ['Decisions', 'Reuse', 'Interfaces', 'Data flow', 'Failure handling', 'Risks'];
const uxSections = ['Flows', 'Screens and states', 'Accessibility'];
const subfeatureHeader = ['Id', 'Sub-feature', 'Epic', 'Serves', 'Depends on', 'Issue'];

export function checkDoc(d: Doc, c: CheckCtx = {}): Finding[] {
  const findings: Finding[] = [];
  const add = (line: number, message: string) => findings.push({ path: d.path, line, message });
  if (!['prd', 'architecture', 'ux'].includes(d.type)) return findings;

  const required = d.type === 'prd' ? prdSections : d.type === 'architecture' ? architectureSections : uxSections;
  for (const title of required) {
    if (!section(d, title)) add(d.lines.length + 1, `missing section ${title}`);
  }
  if (!d.status) add(2, 'missing Status');

  if (d.type === 'prd') checkPrd();
  if (d.type === 'architecture') checkArchitecture();
  if (d.type === 'ux') checkUx();
  return findings;

  function checkPrd(): void {
    const subfeatures = section(d, 'Sub-features');
    if (!subfeatures) return;
    const table = tableIn(d, subfeatures);
    if (!table || table.header.some((cell, index) => cell !== subfeatureHeader[index]) || table.header.length !== subfeatureHeader.length) {
      add(subfeatures.line, 'Sub-features must be a table with columns Id | Sub-feature | Epic | Serves | Depends on | Issue');
      return;
    }
    const ids = new Set(table.rows.map((row) => row.cells[0] ?? '').filter((id) => /^F\d+$/.test(id)));
    const edges = new Map<string, string[]>();
    for (const row of table.rows) {
      const id = row.cells[0] ?? '';
      if (!/^F\d+$/.test(id)) continue;
      const dependencies = (row.cells[4] ?? '').split(/[,;]/).map((item) => item.trim()).filter((item) => /^F\d+$/.test(item));
      edges.set(id, dependencies);
      for (const dep of dependencies) if (!ids.has(dep)) add(row.line, `${id} depends on unknown ${dep}`);
      const featureSection = d.sections.find((candidate) => candidate.level === 3 && new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(candidate.title));
      if (!featureSection) {
        add(row.line, `${id} has no ### ${id} section`);
      } else if (!d.lines.slice(featureSection.line, featureSection.end).some((line) => /^\s*[-*+]\s+.*Given\b.*When\b.*Then\b/i.test(line))) {
        add(featureSection.line, `${id} has no Given/When/Then`);
      }
    }
    const state = new Map<string, number>();
    const stack: string[] = [];
    let cycle: string | null = null;
    const visit = (id: string): void => {
      if (cycle) return;
      state.set(id, 1);
      stack.push(id);
      for (const next of edges.get(id) ?? []) {
        if (!ids.has(next)) continue;
        if (state.get(next) === 1) {
          const start = stack.indexOf(next);
          cycle = [...stack.slice(start), next].join(' -> ');
          return;
        }
        if (!state.has(next)) visit(next);
        if (cycle) return;
      }
      stack.pop();
      state.set(id, 2);
    };
    for (const id of ids) {
      if (!state.has(id)) visit(id);
      if (cycle) break;
    }
    if (cycle) add(table.line, `dependency cycle ${cycle}`);
  }

  function checkArchitecture(): void {
    for (const decision of d.sections.filter((candidate) => candidate.level === 3 && section(d, 'Decisions')!.line < candidate.line && candidate.line <= section(d, 'Decisions')!.end)) {
      const hasRejected = d.lines.slice(decision.line, decision.end).some((line) => /^\s*Rejected:\s*.+/i.test(line));
      if (!hasRejected) add(decision.line, `decision ${decision.title} has no Rejected: line`);
    }
    const field = d.fields['user-visible'];
    if (!field || !/^(yes|no) — .+/i.test(field.value)) add(field?.line ?? 2, 'missing User-visible');
  }

  function checkUx(): void {
    const screens = section(d, 'Screens and states');
    if (!screens) return;
    for (let index = screens.line; index <= screens.end; index += 1) {
      const line = d.lines[index - 1] ?? '';
      if (!/^\s*[-*+]/.test(line)) continue;
      const match = line.match(/`(mockups\/[^`]+)`/);
      const screen = line.replace(/^\s*[-*+]\s*/, '').split(/\s+(?:uses|shows|links|references)\s+/i)[0]!.replace(/\*\*/g, '').trim();
      const file = match?.[1];
      const exists = file && (c.exists ? c.exists(file) : existsSync(resolve(dirname(d.path), file)));
      if (!file || !exists) add(index, `${screen} names missing mockup ${file ?? 'mockups/<file>'}`);
    }
  }
}
