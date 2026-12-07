import { UsageError } from "../dispatch/launch.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseDoc, section, tableIn, type Doc } from "./doc.ts";
import { issueLabel, type FeatureRef } from "./ref.ts";

export type Scenario = { id: string; scenario: string; source: string; mode: "automated" | "manual"; userFacing: boolean; test: string; line: number };
export type QaVerdict = "Pass" | "Fail" | "Unverified";
export type UserVerdict = "Works" | "Broken" | "";
export type SignoffRow = { id: string; scenario: string; mode: Scenario["mode"]; userFacing: boolean; qa: QaVerdict; user: UserVerdict; note: string };
export type Readiness = "Verified" | "Unverified";
export type ReadinessRow = { scenario: string; url: string; steps: string; login: string; data: string; line: number };
export type ReadinessPlan = { rows: ReadinessRow[]; setupCommand: string };
export type ReadinessState = { readiness: Readiness; readinessNote?: string };

export function readReadiness(doc: Doc): ReadinessPlan {
  const part = section(doc, "Sign-off readiness", 2);
  const table = part && tableIn(doc, part);
  const rows = table?.header.join("|") === "Scenario|URL|Steps|Login|Data"
    ? table.rows.map(({ cells, line }) => ({ scenario: cells[0] ?? "", url: cells[1] ?? "", steps: cells[2] ?? "", login: cells[3] ?? "", data: cells[4] ?? "", line })) : [];
  const setup = section(doc, "Setup command", 3);
  const setupCommand = setup && part && setup.line > part.line && setup.line <= part.end
    ? doc.lines.slice(setup.line, setup.end).map(line => line.trim()).filter(Boolean).join("\n") : "";
  return { rows, setupCommand };
}

export function readinessFor(plan: ReadinessPlan, id: string): ReadinessRow | undefined {
  return plan.rows.find(row => row.scenario === id) ?? plan.rows.find(row => row.scenario === "shared");
}

export function readinessProblems(plan: ReadinessPlan, scenarios: Pick<Scenario, "id" | "userFacing">[]): { line: number; message: string }[] {
  const visible = scenarios.filter(row => row.userFacing);
  const problems: { line: number; message: string }[] = [];
  for (const row of plan.rows) {
    if (row.scenario !== "shared" && !visible.some(s => s.id === row.scenario)) problems.push({ line: row.line, message: `readiness ${row.scenario} is unknown or not user-facing` });
    if (!row.url.trim()) problems.push({ line: row.line, message: `readiness ${row.scenario}: URL is required` });
    if (!row.steps.trim()) problems.push({ line: row.line, message: `readiness ${row.scenario}: Steps are required` });
    if (row.login !== "none" && !/^account:[^\s:]+$/.test(row.login)) problems.push({ line: row.line, message: `readiness ${row.scenario}: Login must be none or account:<name>` });
  }
  for (const row of visible) if (!readinessFor(plan, row.id)) problems.push({ line: 1, message: `${row.id} has no sign-off readiness row` });
  return problems;
}

export function readReadinessState(text: string): ReadinessState {
  const fields = parseDoc("signoff.md", text).fields;
  return { readiness: fields.readiness?.value === "Verified" ? "Verified" : "Unverified",
    ...(fields["readiness note"]?.value ? { readinessNote: fields["readiness note"].value } : {}) };
}

export function signoffKey(branch: string): string { return branch.replaceAll("/", "-"); }
export function branchSignoffPath(root: string, branch: string): string { return join(root, ".maestro/signoff", `${signoffKey(branch)}.md`); }
export function credentialsPath(root: string, key: string): string { return join(root, ".maestro/signoff", `${key}.local.json`); }
export function featureCredentialsKey(ref: FeatureRef): string { return `${ref.prd}-${ref.id}`; }
function credentialsReadPath(root: string, key: string, legacyKey?: string): string {
  const scopedPath = credentialsPath(root, key);
  return existsSync(scopedPath) || !legacyKey || !existsSync(credentialsPath(root, legacyKey)) ? scopedPath : credentialsPath(root, legacyKey);
}

const credentialsSchema = z.strictObject({ accounts: z.record(z.string(), z.strictObject({ username: z.string(), password: z.string() })) });
export function readCredentials(root: string, key: string, legacyKey?: string): z.infer<typeof credentialsSchema> {
  const path = credentialsReadPath(root, key, legacyKey);
  if (!existsSync(path)) return { accounts: {} };
  try { return credentialsSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (error) { throw new UsageError(`invalid credentials file ${path}: ${error instanceof Error ? error.message : String(error)}`); }
}

export function assertAccounts(root: string, key: string, plan: ReadinessPlan, rows: Pick<SignoffRow, "id" | "userFacing">[], legacyKey?: string): void {
  const accounts = readCredentials(root, key, legacyKey).accounts;
  const path = credentialsReadPath(root, key, legacyKey);
  for (const row of rows.filter(row => row.userFacing)) {
    const login = readinessFor(plan, row.id)?.login ?? "";
    if (login.startsWith("account:") && !accounts[login.slice(8)]) throw new UsageError(`missing account ${login.slice(8)} in ${path}`);
  }
}

export function signoffHeading(ref: FeatureRef): { title: string; headerLine: string } {
  return { title: `# Sign-off: ${ref.id} ${ref.title}`,
    headerLine: `**Feature:** ${ref.id} ${ref.title}${ref.issue ? ` (${issueLabel(ref.issue)})` : ''}` };
}

export type ScenarioProblem = { line: number; message: string; kind: "cells" | "outside" | "value" };

/**
 * Parses the QA plan's Scenarios table. A row that does not validate is a problem naming its
 * line, never a silent drop: sign-off rows are rebuilt from these, so a dropped row turns a later
 * verdict into "unknown scenario" (#428). A `| S<n> |` row for an Id the table lacks, cut off from
 * it by a blank line, is a problem too, since Markdown ends the table there; a later detail table
 * that repeats the table's Ids is fine.
 */
export function parseScenarios(qaPlan: Doc): { rows: Scenario[]; problems: ScenarioProblem[] } {
  const found = section(qaPlan, "Scenarios");
  if (!found) return { rows: [], problems: [] };
  const table = tableIn(qaPlan, found);
  if (!table) return { rows: [], problems: [] };
  const columns = table.header.map((cell) => cell.toLocaleLowerCase());
  const index = (name: string) => columns.indexOf(name);
  const id = index("id"), scenario = index("scenario"), source = index("source"), mode = index("mode");
  const userFacing = index("user-facing"), test = index("test");
  const missing = ["Id", "Scenario", "Source", "Mode", "User-facing", "Test"].filter((name) => index(name.toLocaleLowerCase()) < 0);
  if (missing.length) return { rows: [], problems: [{ line: table.line, kind: "value", message: `Scenarios table is missing columns: ${missing.join(", ")}` }] };
  const rows: Scenario[] = [], problems: ScenarioProblem[] = [];
  for (const { cells, line } of table.rows) {
    const rowId = cells[id] ?? "", rowMode = cells[mode] ?? "", visible = cells[userFacing] ?? "";
    const bad = (message: string, kind: ScenarioProblem["kind"] = "value") => { problems.push({ line, message, kind }); };
    if (cells.length !== columns.length) { bad(`${rowId}: row has ${cells.length} cells but the header has ${columns.length}; escape a | inside a cell as \\|`, "cells"); continue; }
    if (!/^S\d+$/.test(rowId)) { bad(`Id must be S<n> (got "${rowId}")`); continue; }
    if (!cells[scenario]?.trim()) { bad(`${rowId}: Scenario is required`); continue; }
    if (!cells[source]?.trim()) { bad(`${rowId}: Source is required`); continue; }
    const lowerMode = rowMode.toLocaleLowerCase(), lowerVisible = visible.toLocaleLowerCase();
    if (lowerMode !== "automated" && lowerMode !== "manual") { bad(`${rowId}: Mode must be automated or manual (got "${rowMode}")`); continue; }
    if (lowerVisible !== "y" && lowerVisible !== "n") { bad(`${rowId}: User-facing must be y or n (got "${visible}")`); continue; }
    if (lowerMode === "automated" && !cells[test]?.trim()) { bad(`${rowId}: an automated scenario needs a Test`); continue; }
    rows.push({ id: rowId, scenario: cells[scenario]!, source: cells[source]!, mode: lowerMode, userFacing: lowerVisible === "y", test: cells[test] ?? "", line });
  }
  const tableIds = new Set(table.rows.map(({ cells }) => cells[id] ?? ""));
  const after = table.rows.at(-1)?.line ?? table.line + 1;
  let fence = "";
  for (let line = after + 1; line <= found.end; line += 1) {
    const text = qaPlan.lines[line - 1] ?? "";
    const marker = text.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1];
    if (marker && !fence) { fence = marker; continue; }
    if (fence) { if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = ""; continue; }
    if (/^\s{0,3}#{1,6}\s+/.test(text)) break;
    const stray = text.match(/^\s*\|\s*(S\d+)\s*\|/);
    if (stray && !tableIds.has(stray[1]!)) problems.push({ line, kind: "outside", message: `${stray[1]} is outside the Scenarios table; a blank or non-table line above it ends the table` });
  }
  return { rows, problems };
}

/** The QA plan's scenarios; throws a UsageError naming the first row that does not parse. */
export function scenarios(qaPlan: Doc): Scenario[] {
  const { rows, problems } = parseScenarios(qaPlan);
  const first = problems[0];
  if (first) throw new UsageError(`${qaPlan.path} line ${first.line}: ${first.message}`);
  return rows;
}

/**
 * Parses the sign-off table. A table row that does not validate is an error naming its line,
 * row and cell, never a silent skip: callers rewrite the doc from these rows, so dropping one
 * would delete it from the file (#200).
 */
export function readSignoff(text: string): SignoffRow[] {
  const doc = parseDoc("signoff.md", text);
  const table = tableIn(doc, { level: 1, title: "", line: 1, end: doc.lines.length });
  if (!table) return [];
  const headers = table.header.map((cell) => cell.toLocaleLowerCase());
  if (headers[0] !== "id") return [];
  const names = ["Id", "Scenario", "Mode", "User-facing", "QA", "User", "Note"];
  const indexes = names.map((name) => headers.indexOf(name.toLocaleLowerCase()));
  const missing = names.filter((_, index) => indexes[index]! < 0);
  if (missing.length) throw new UsageError(`sign-off table is missing columns: ${missing.join(", ")}`);
  return table.rows.map(({ cells, line }) => {
    const [id, scenario, mode, visible, qa, user, note] = indexes.map((index) => cells[index] ?? "") as [string, string, string, string, string, string, string];
    const bad = (message: string): never => { throw new UsageError(`sign-off doc line ${line}: ${message}`); };
    if (!/^S\d+$/.test(id)) bad(`Id must be S<n> (got "${id}")`);
    if (mode !== "automated" && mode !== "manual") bad(`${id}: Mode must be automated or manual (got "${mode}")`);
    if (visible !== "y" && visible !== "n") bad(`${id}: User-facing must be y or n (got "${visible}")`);
    if (!["Pass", "Fail", "Unverified"].includes(qa)) bad(`${id}: QA must be Pass, Fail or Unverified (got "${qa}")`);
    if (!["Works", "Broken", ""].includes(user)) bad(`${id}: User must be blank, Works or Broken (got "${user}")`);
    return { id, scenario, mode: mode as Scenario["mode"], userFacing: visible === "y", qa: qa as QaVerdict, user: user as UserVerdict, note };
  });
}

export function renderSignoff(title: string, headerLine: string, rows: SignoffRow[], state: ReadinessState = { readiness: "Unverified" }, readinessSection = ""): string {
  const lines = [title, headerLine, `**Readiness:** ${state.readiness}`, ...(state.readinessNote ? [`**Readiness note:** ${cell(state.readinessNote)}`] : []), "", "| Id | Scenario | Mode | User-facing | QA | User | Note |", "|---|---|---|---|---|---|---|"];
  for (const row of rows) lines.push(`| ${cell(row.id)} | ${cell(row.scenario)} | ${row.mode} | ${row.userFacing ? "y" : "n"} | ${row.qa} | ${row.user} | ${cell(row.note)} |`);
  if (readinessSection) lines.push("", readinessSection.trimEnd());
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

/** `source` names where the rows came from, so an unknown id says where it is missing. */
export function setVerdict(rows: SignoffRow[], id: string, by: "qa" | "user", v: string, note?: string, source?: string): SignoffRow[] {
  if (!rows.some((row) => row.id === id)) throw new UsageError(`unknown scenario ${id}${source ? `: it is not in ${source}` : ""}`);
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
