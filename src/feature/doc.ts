export type DocType = 'prd' | 'notes' | 'architecture' | 'ux' | 'qa-plan' | 'plan' | 'signoff';
export type Status = 'Draft' | 'Approved';
export type Section = { level: number; title: string; line: number; end: number };
export type Table = { header: string[]; rows: { cells: string[]; line: number }[]; line: number };
export type Doc = {
  path: string;
  type: DocType;
  lines: string[];
  title: string | null;
  status: Status | null;
  fields: Record<string, { value: string; line: number }>;
  sections: Section[];
};

export function docType(path: string): DocType | null {
  const normalized = path.replaceAll('\\', '/');
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (name === 'architecture.md') return 'architecture';
  if (name === 'ux.md') return 'ux';
  if (name === 'qa-plan.md') return 'qa-plan';
  if (name === 'plan.md') return 'plan';
  if (name === 'signoff.md') return 'signoff';
  if (/(^|\/)prd\//.test(normalized) && name.endsWith('.md')) {
    return name.endsWith('.notes.md') ? 'notes' : 'prd';
  }
  return null;
}

export function parseDoc(path: string, text: string): Doc {
  const lines = text.replaceAll('\r\n', '\n').split('\n').map((line) => line.trimEnd());
  const type = docType(path) ?? 'prd';
  const fields: Doc['fields'] = {};
  const sections: Section[] = [];
  let title: string | null = null;
  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;
  let firstSectionLine = lines.length + 1;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLength = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLength) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1]!.length;
      const sectionTitle = heading[2]!.trim();
      if (level === 1 && title === null) title = sectionTitle;
      if (level >= 2) {
        if (firstSectionLine === lines.length + 1) firstSectionLine = index + 1;
        sections.push({ level, title: sectionTitle, line: index + 1, end: lines.length });
      }
      continue;
    }
    if (index + 1 < firstSectionLine) {
      const field = line.match(/^\*\*([^*]+):\*\*\s*(.*?)\s*$/);
      if (field) fields[field[1]!.toLowerCase()] = { value: field[2]!, line: index + 1 };
    }
  }

  for (let index = 0; index < sections.length; index += 1) {
    const current = sections[index]!;
    const next = sections.slice(index + 1).find((candidate) => candidate.level <= current.level);
    current.end = next ? next.line - 1 : lines.length;
  }

  const fieldStatus = fields.status?.value;
  return {
    path,
    type,
    lines,
    title,
    status: fieldStatus === 'Draft' || fieldStatus === 'Approved' ? fieldStatus : null,
    fields,
    sections,
  };
}

export function section(d: Doc, title: string, level?: number): Section | undefined {
  const expected = title.toLocaleLowerCase();
  return d.sections.find((candidate) => candidate.title.toLocaleLowerCase() === expected
    && (level === undefined || candidate.level === level));
}

export function tableIn(d: Doc, s: Section): Table | null {
  const start = s.line;
  const end = s.end;
  for (let index = start; index <= end; index += 1) {
    const headerLine = d.lines[index - 1] ?? '';
    if (!headerLine.includes('|')) continue;
    const header = splitCells(headerLine);
    const separatorLine = d.lines[index] ?? '';
    if (!separatorLine.includes('|') || !splitCells(separatorLine).every(isSeparatorCell)) continue;
    const rows: Table['rows'] = [];
    let rowIndex = index + 1;
    while (rowIndex < end) {
      const line = d.lines[rowIndex] ?? '';
      if (!line.includes('|')) break;
      rows.push({ cells: splitCells(line), line: rowIndex + 1 });
      rowIndex += 1;
    }
    return { header, rows, line: index };
  }
  return null;
}

export function setStatus(text: string, status: Status): string {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const existing = lines.findIndex((line) => /^\s*\*\*Status:\*\*/i.test(line));
  if (existing >= 0) {
    lines[existing] = lines[existing]!.replace(/^(\s*\*\*Status:\*\*)\s*.*$/i, `$1 ${status}`);
  } else {
    const title = lines.findIndex((line) => /^\s{0,3}#\s+/.test(line));
    lines.splice(title >= 0 ? title + 1 : 0, 0, `**Status:** ${status}`);
  }
  return lines.join(newline);
}

export function splitCells(line: string): string[] {
  const cells: string[] = [];
  let value = '';
  let ticks = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (char === '`' && (index === 0 || line[index - 1] !== '\\')) {
      let run = 1;
      while (line[index + run] === '`') run += 1;
      ticks = ticks === 0 ? run : (ticks === run ? 0 : ticks);
      value += '`'.repeat(run);
      index += run - 1;
    } else if (char === '|' && ticks === 0 && (index === 0 || line[index - 1] !== '\\')) {
      cells.push(value.trim().replaceAll('\\|', '|'));
      value = '';
    } else {
      value += char;
    }
  }
  cells.push(value.trim().replaceAll('\\|', '|'));
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells;
}

function isSeparatorCell(cell: string): boolean {
  return /^:?-{3,}:?$/.test(cell.trim());
}
