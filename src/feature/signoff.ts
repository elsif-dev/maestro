import { UsageError } from "../dispatch/launch.ts";
import { parseDoc, section, tableIn, type Doc } from "./doc.ts";
import { issueLabel, type FeatureRef } from "./ref.ts";

export type Scenario = { id: string; scenario: string; source: string; mode: "automated" | "manual"; userFacing: boolean; test: string; line: number };
export type QaVerdict = "Pass" | "Fail" | "Unverified";
export type UserVerdict = "Works" | "Broken" | "";
export type SignoffRow = { id: string; scenario: string; mode: Scenario["mode"]; userFacing: boolean; qa: QaVerdict; user: UserVerdict; note: string };

export function signoffHeading(ref: FeatureRef): { title: string; headerLine: string } {
  return { title: `# Sign-off: ${ref.id} ${ref.title}`,
    headerLine: `**Feature:** ${ref.id} ${ref.title}${ref.issue ? ` (${issueLabel(ref.issue)})` : ''}` };
}

export function scenarios(qaPlan: Doc): Scenario[] {
  const found = section(qaPlan, "Scenarios");
  if (!found) return [];
  const table = tableIn(qaPlan, found);
  if (!table) return [];
  const columns = table.header.map((cell) => cell.toLocaleLowerCase());
  const index = (name: string) => columns.indexOf(name);
  const id = index("id"), scenario = index("scenario"), source = index("source"), mode = index("mode");
  const userFacing = index("user-facing"), test = index("test");
  if ([id, scenario, source, mode, userFacing, test].some((column) => column < 0)) return [];
  return table.rows.flatMap((row) => {
    const cells = row.cells;
    const rowMode = cells[mode]?.toLocaleLowerCase();
    const visible = cells[userFacing]?.toLocaleLowerCase();
    if (cells.length !== columns.length || !/^S\d+$/.test(cells[id] ?? "") || !cells[scenario]?.trim() || !cells[source]?.trim()
      || (rowMode !== "automated" && rowMode !== "manual") || (visible !== "y" && visible !== "n") || (rowMode === "automated" && !cells[test]?.trim())) return [];
    return [{ id: cells[id]!, scenario: cells[scenario]!, source: cells[source]!, mode: rowMode, userFacing: visible === "y", test: cells[test] ?? "", line: row.line }];
  });
}

export function readSignoff(text: string): SignoffRow[] {
  const doc = parseDoc("signoff.md", text);
  const table = tableIn(doc, { level: 1, title: "", line: 1, end: doc.lines.length });
  if (!table) return [];
  const headers = table.header.map((cell) => cell.toLocaleLowerCase());
  const indexes = ["id", "scenario", "mode", "user-facing", "qa", "user", "note"].map((name) => headers.indexOf(name));
  if (indexes.some((index) => index < 0)) return [];
  return table.rows.flatMap(({ cells }) => {
    const [id, scenario, mode, visible, qa, user, note] = indexes.map((index) => cells[index] ?? "");
    if (!/^S\d+$/.test(id!) || (mode !== "automated" && mode !== "manual") || (visible !== "y" && visible !== "n")
      || !["Pass", "Fail", "Unverified"].includes(qa!) || !["Works", "Broken", ""].includes(user!)) return [];
    return [{ id: id!, scenario: scenario!, mode: mode as Scenario["mode"], userFacing: visible === "y", qa: qa as QaVerdict, user: user as UserVerdict, note: note! }];
  });
}

export function renderSignoff(title: string, headerLine: string, rows: SignoffRow[]): string {
  const lines = [title, headerLine, "", "| Id | Scenario | Mode | User-facing | QA | User | Note |", "|---|---|---|---|---|---|---|"];
  for (const row of rows) lines.push(`| ${cell(row.id)} | ${cell(row.scenario)} | ${row.mode} | ${row.userFacing ? "y" : "n"} | ${row.qa} | ${row.user} | ${cell(row.note)} |`);
  return `${lines.join("\n")}\n`;
}

export function rebuildSignoff(sc: Scenario[], prev: SignoffRow[]): SignoffRow[] {
  const previous = new Map(prev.map((row) => [row.id, row]));
  return sc.map((scenario) => {
    const old = previous.get(scenario.id);
    return { id: scenario.id, scenario: scenario.scenario, mode: scenario.mode, userFacing: scenario.userFacing,
      qa: old?.qa ?? "Unverified", user: old?.user ?? "", note: old?.note ?? "" };
  });
}

export function setVerdict(rows: SignoffRow[], id: string, by: "qa" | "user", v: string, note?: string): SignoffRow[] {
  if (!rows.some((row) => row.id === id)) throw new UsageError(`unknown scenario ${id}`);
  const valid = by === "qa" ? ["Pass", "Fail", "Unverified"] : ["Works", "Broken"];
  if (!valid.includes(v)) throw new UsageError(`verdict must be one of ${valid.join(", ")}`);
  return rows.map((row) => row.id === id ? { ...row, [by]: v, ...(note === undefined ? {} : { note }) } : row);
}

export function signoffGate(rows: SignoffRow[], userVisible: boolean): { ok: boolean; blocking: string[] } {
  const blocking = rows.filter((row) => (row.mode === "automated" && row.qa !== "Pass")
    || (userVisible && row.userFacing && row.user !== "Works")).map((row) => row.id);
  return { ok: blocking.length === 0, blocking };
}

function cell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}
