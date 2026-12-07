import { existsSync, readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { docType, parseDoc, section, tableIn, type Doc } from './doc.ts';
import { readReadiness, readinessProblems, parseScenarios, type Scenario } from './signoff.ts';
import { validateIndexRefs } from '../ux/renderables.ts';

export type Finding = { path: string; line: number; message: string };
export type CheckCtx = { exists?: (relToDocDir: string) => boolean; mockupsDir?: string; roles?: string[]; scenarios?: Scenario[] };
export type PlanTask = { n: number; name: string; role: string; tier: string; wave: number; dependsOn: number[]; files: string[]; covers: string[]; line: number };

/** Reads committed bytes from one snapshot; null means the object is absent there. */
export type SnapshotReader = (relToRoot: string) => string | null;

/** Typed failure for the classification path: git or a required snapshot object is unavailable. */
export class ClassificationError extends Error {
  readonly code = 'pre_opt_in_classification';
  readonly reason: string;
  constructor(reason: string) {
    super(`pre_opt_in_classification: ${reason}`);
    this.name = 'ClassificationError';
    this.reason = reason;
  }
}

function snapshotPath(relPath: string, relative: string): string | null {
  if (relative.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relative)) return null;
  const path = posix.normalize(posix.join(posix.dirname(relPath.replaceAll('\\', '/')), relative));
  return path === '.' || path === '..' || path.startsWith('../') ? null : path;
}

function readSnapshot(read: SnapshotReader, path: string): string | null {
  let value: string | null;
  try { value = read(path); }
  catch (error) { throw new ClassificationError(`cannot read snapshot ${path}: ${error instanceof Error ? error.message : String(error)}`); }
  if (value !== null && typeof value !== 'string') throw new ClassificationError(`invalid snapshot bytes for ${path}`);
  return value;
}

/** Build a check context whose siblings and mockups come from one committed snapshot. */
export function historicalCheckCtx(relPath: string, read: SnapshotReader, roles: string[]): CheckCtx {
  const ctx: CheckCtx = {
    roles,
    exists: (relative) => {
      const path = snapshotPath(relPath, relative);
      return path !== null && readSnapshot(read, path) !== null;
    },
  };
  if (docType(relPath) === 'plan') {
    const qaPath = snapshotPath(relPath, 'qa-plan.md');
    if (qaPath !== null) {
      const text = readSnapshot(read, qaPath);
      if (text !== null) ctx.scenarios = parseScenarios(parseDoc(qaPath, text)).rows;
    }
  }
  return ctx;
}

/**
 * Text-based counterpart of checkPath: resolve the plan's QA scenarios and all referenced
 * siblings from the same commit as the document, never from the live working tree.
 */
export function checkHistoricalDoc(relPath: string, text: string, read: SnapshotReader, roles: string[]): Finding[] {
  const ctx = historicalCheckCtx(relPath, read, roles);
  if (docType(relPath) === 'plan') {
    const qaPath = snapshotPath(relPath, 'qa-plan.md');
    if (qaPath !== null && readSnapshot(read, qaPath) === null) {
      return [{ path: relPath, line: 1, message: 'missing qa-plan.md' }];
    }
  }
  return checkDoc(parseDoc(relPath, text), ctx);
}

const prdSections = ['Problem', 'Who it serves', 'Outcomes', 'Sub-features', 'Out of scope', 'Risks and open questions'];
const architectureSections = ['Decisions', 'Reuse', 'Interfaces', 'Data flow', 'Failure handling', 'Risks'];
const uxSections = ['Flows', 'Screens and states', 'Accessibility'];
const subfeatureHeader = ['Id', 'Sub-feature', 'Epic', 'Serves', 'Depends on', 'Issue'];

export function checkDoc(d: Doc, c: CheckCtx = {}): Finding[] {
  const findings: Finding[] = [];
  const add = (line: number, message: string) => findings.push({ path: d.path, line, message });
  if (!['prd', 'architecture', 'ux', 'qa-plan', 'plan'].includes(d.type)) return findings;

  const required = d.type === 'prd' ? prdSections : d.type === 'architecture' ? architectureSections
    : d.type === 'ux' ? uxSections : d.type === 'qa-plan' ? ['Scenarios', 'Risk areas'] : ['Global constraints', 'Waves'];
  for (const title of required) {
    if (!section(d, title)) add(1, `missing section ${title}`);
  }
  if (!d.status) add(2, 'missing Status');

  if (d.type === 'prd') checkPrd();
  if (d.type === 'architecture') checkArchitecture();
  if (d.type === 'ux') checkUx();
  if (d.type === 'qa-plan') checkQaPlan();
  if (d.type === 'plan') checkPlan();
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
      const featureSection = d.sections.find((candidate) => candidate.level === 3 && new RegExp(`^${id}\\.\\s+.+$`).test(candidate.title));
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
    const decisions = section(d, 'Decisions');
    if (decisions) {
      for (const decision of d.sections.filter((candidate) => candidate.level === 3 && decisions.line < candidate.line && candidate.line <= decisions.end)) {
        const hasRejected = d.lines.slice(decision.line, decision.end).some((line) => /^\s*Rejected:\s*.+/i.test(line));
        if (!hasRejected) add(decision.line, `decision ${decision.title} has no Rejected: line`);
      }
    }
    const field = d.fields['user-visible'];
    if (!field || !/^(yes|no) — .+/i.test(field.value)) add(field?.line ?? 2, 'missing User-visible');
  }

  function checkUx(): void {
    const screens = section(d, 'Screens and states');
    if (!screens) return;
    if (c.mockupsDir) {
      const start = screens.line;
      const body = d.lines.slice(start, screens.end).join('\n');
      for (const finding of validateIndexRefs(c.mockupsDir, body)) {
        findings.push({ ...finding, line: finding.line + start });
      }
      for (let index = screens.line; index <= screens.end; index += 1) {
        const line = d.lines[index - 1] ?? '';
        if (/^\s*[-*+]/.test(line) && !line.includes('mockups/')) add(index, 'screen names missing mockup mockups/<file>');
      }
      return;
    }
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

  function checkQaPlan(): void {
    const scenariosSection = section(d, 'Scenarios');
    if (!scenariosSection) return;
    const table = tableIn(d, scenariosSection);
    if (!table) { add(scenariosSection.line, 'Scenarios must be a table with columns Id | Scenario | Source | Mode | User-facing | Test'); return; }
    const columns = ['Id', 'Scenario', 'Source', 'Mode', 'User-facing', 'Test'];
    if (table.header.length !== columns.length || table.header.some((cell, index) => cell !== columns[index])) {
      add(table.line, 'Scenarios must be a table with columns Id | Scenario | Source | Mode | User-facing | Test');
      return;
    }
    const parsed = parseScenarios(d);
    const badCells = new Set(parsed.problems.filter(problem => problem.kind === 'cells').map(problem => problem.line));
    for (const problem of parsed.problems) if (problem.kind !== 'value') add(problem.line, problem.message);
    for (const row of table.rows) {
      if (badCells.has(row.line)) continue;
      const [id, scenario, source, mode, userFacing, namedTest] = row.cells;
      if (!/^S\d+$/.test(id ?? '')) add(row.line, `scenario ${id}: Id must be S<n>`);
      if (!scenario?.trim()) add(row.line, `scenario ${id}: Scenario is required`);
      if (!/^(?:F\d+(?:\s+AC[\w.-]+)?|AC[\w.-]+)$/i.test(source ?? '')) add(row.line, `scenario ${id}: Source must be an acceptance criterion or F<n>`);
      if (mode !== 'automated' && mode !== 'manual') add(row.line, `scenario ${id}: Mode must be automated or manual`);
      if (userFacing !== 'y' && userFacing !== 'n') add(row.line, `scenario ${id}: User-facing must be y or n`);
      if (mode === 'automated' && !namedTest) add(row.line, `scenario ${id}: automated scenario names no Test`);
    }
    const visible = parsed.rows.filter(row => row.userFacing);
    if (!visible.length) return;
    const readiness = section(d, 'Sign-off readiness', 2);
    if (!readiness) { add(1, 'missing section Sign-off readiness'); return; }
    const readinessTable = tableIn(d, readiness);
    if (!readinessTable || readinessTable.header.join('|') !== 'Scenario|URL|Steps|Login|Data') {
      add(readiness.line, 'Sign-off readiness must be a table with columns Scenario | URL | Steps | Login | Data');
      return;
    }
    for (const problem of readinessProblems(readReadiness(d), parsed.rows)) add(problem.line === 1 ? visible.find(row => problem.message.startsWith(row.id))?.line ?? 1 : problem.line, problem.message);
  }

  function checkPlan(): void {
    const tasks = planTasks(d);
    const fields = ['Role', 'Tier', 'Wave', 'Depends on', 'Files', 'Covers'] as const;
    for (const task of tasks) {
      const lines = d.lines.slice(task.line, d.sections.find((s) => s.line === task.line)?.end ?? task.line);
      for (const field of fields) if (!lines.some((line) => Boolean(fieldValue(line, field)?.trim()))) add(task.line, `Task ${task.n} missing ${field}`);
      if (task.role && c.roles && !c.roles.includes(task.role)) add(task.line, `Task ${task.n}: unknown role ${task.role}`);
    }
    const automated = (c.scenarios ?? []).filter((scenario) => scenario.mode === 'automated');
    const first = tasks.find((task) => task.n === 1);
    if (first) {
      for (const scenario of automated) {
        if (!first.covers.includes(scenario.id)) add(first.line, `Task 1 must cover every automated scenario (missing ${scenario.id})`);
      }
      if (tasks.some((task) => task.n !== 1 && task.wave === 1)) add(first.line, 'Task 1 must be the only task in wave 1');
      for (const scenario of automated) {
        if (!tasks.some((task) => task.n !== 1 && task.covers.includes(scenario.id))) {
          add(first.line, `automated scenario ${scenario.id} is not covered by any task after Task 1`);
        }
      }
    }
    for (let index = 0; index < tasks.length; index += 1) {
      const a = tasks[index]!;
      for (const b of tasks.slice(index + 1)) {
        if (a.wave !== b.wave) continue;
        if (b.dependsOn.includes(a.n)) add(b.line, `Task ${a.n} and Task ${b.n} share wave ${a.wave} but Task ${b.n} depends on Task ${a.n}`);
        if (a.dependsOn.includes(b.n)) add(a.line, `Task ${b.n} and Task ${a.n} share wave ${a.wave} but Task ${a.n} depends on Task ${b.n}`);
        for (const file of a.files.filter((file) => b.files.includes(file))) {
          add(b.line, `Task ${a.n} and Task ${b.n} share wave ${a.wave} and both touch ${file}`);
        }
      }
    }
  }
}

function fieldValue(line: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return line.match(new RegExp(`^\\s*(?:\\*\\*${escaped}:\\*\\*|[-*+]\\s+${escaped}:)\\s*(.*?)\\s*$`, 'i'))?.[1] ?? null;
}

function list(value: string): string[] {
  return value.split(/[,;]/).map((part) => part.trim()).filter((part) => part.length > 0 && !/^(none|—|-)$/.test(part));
}

export function planTasks(d: Doc): PlanTask[] {
  return d.sections.flatMap((s) => {
    const match = s.level === 3 && s.title.match(/^Task (\d+)\.\s+(.+)$/);
    if (!match) return [];
    const get = (name: string) => d.lines.slice(s.line, s.end).map((line) => fieldValue(line, name)).find((value) => value !== null) ?? '';
    return [{ n: Number(match[1]), name: match[2]!, role: get('Role'), tier: get('Tier'), wave: Number(get('Wave') || NaN),
      dependsOn: list(get('Depends on')).map((value) => Number(value.replace(/^Task\s+/i, ''))).filter(Number.isFinite),
      files: list(get('Files')), covers: list(get('Covers')), line: s.line }];
  });
}

export function checkPath(root: string, relPath: string, roles: string[]): Finding[] {
  const type = docType(relPath);
  if (!type) return [{ path: relPath, line: 1, message: 'not a workflow doc' }];
  const path = resolve(root, relPath);
  const d = parseDoc(relPath, readFileSync(path, 'utf8'));
  const ctx: CheckCtx = { roles, exists: (relative) => existsSync(resolve(dirname(path), relative)) };
  if (type === 'ux' && /^\.maestro\/docs\/features\//.test(relPath)) ctx.mockupsDir = resolve(dirname(path), 'mockups');
  if (type === 'plan') {
    const qaPath = resolve(dirname(path), 'qa-plan.md');
    if (!existsSync(qaPath)) return [{ path: relPath, line: 1, message: 'missing qa-plan.md' }];
    ctx.scenarios = parseScenarios(parseDoc(resolve(dirname(relPath), 'qa-plan.md'), readFileSync(qaPath, 'utf8'))).rows;
  }
  return checkDoc(d, ctx);
}
