import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Facts } from "./facts.ts";
import { lint, type Conflict } from "./lint.ts";
import { LEGACY_RULE_IDS, RULE_RENAMES, RULES } from "./manifest.ts";
import { bodyHash, renderBlock } from "./render.ts";

export type FileName = "AGENTS.md" | "CLAUDE.md";
export type Report = {
  file: FileName;
  block: "current" | "outdated" | "broken" | "legacy" | "missing";
  stamp: { v: string; h: string; rules: string[] } | null;
  edited: boolean;
  missing: { id: string; title: string; since: string }[];
  removed: { id: string }[];
  conflicts: Conflict[];
  proposed: string;
  /** Only `configureCheck` (surface.ts) computes real warnings here; `checkFile`/`checkInstructions` always report none. */
  featureWarnings: string[];
};

export function resolveTarget(input: { agents: string | null; claude: string | null }): { file: FileName; text: string | null } {
  if (input.agents !== null || input.claude === null || /@AGENTS\.md\b/.test(input.claude)) return { file: "AGENTS.md", text: input.agents };
  return { file: "CLAUDE.md", text: input.claude };
}

export function checkFile(main: string, facts: Facts): Report {
  const read = (name: FileName) => existsSync(join(main, name)) ? readFileSync(join(main, name), "utf8") : null;
  const { file, text } = resolveTarget({ agents: read("AGENTS.md"), claude: read("CLAUDE.md") });
  return checkInstructions({ text, facts, file, projectName: main.split("/").at(-1) });
}

const BEGIN = /<!-- maestro:begin[^\n]*-->/g;
const END = /<!-- maestro:end -->/g;
const STAMP = /^<!-- maestro:begin v=(\S+) h=([a-f0-9]{8}) rules=([a-z0-9,-]+) \(managed by \/maestro:configure; edits inside are replaced\) -->$/;

export function checkInstructions(input: { text: string | null; facts: Facts; file: FileName; projectName?: string }): Report {
  const { facts, file } = input;
  const text = (input.text ?? `# ${input.projectName ?? "Project"}\n`).replaceAll("\r\n", "\n");
  const expected = renderBlock(facts);
  const begins = [...text.matchAll(BEGIN)];
  const ends = [...text.matchAll(END)];
  const paired = begins.length === 1 && ends.length === 1 && begins[0]!.index < ends[0]!.index;
  const start = paired ? begins[0]!.index : -1;
  const finish = paired ? ends[0]!.index + ends[0]![0].length : -1;
  const actual = paired ? text.slice(start, finish) + (text[finish] === "\n" ? "\n" : "") : "";
  const stampMatch = paired ? begins[0]![0].match(STAMP) : null;
  const stamp = stampMatch ? { v: stampMatch[1]!, h: stampMatch[2]!, rules: stampMatch[3]!.split(",") } : null;
  const body = paired ? text.slice(begins[0]!.index + begins[0]![0].length + 1, ends[0]!.index) : "";
  const edited = !!stamp && bodyHash(body) !== stamp.h;
  const hasLegacySection = /^## Dynamic ports\s*$/m.test(text);
  let block: Report["block"];
  if (paired) block = (actual.endsWith("\n") ? actual : `${actual}\n`) === expected.text ? "current" : "outdated";
  else if (begins.length || ends.length) block = "broken";
  else if (hasLegacySection) block = "legacy";
  else block = "missing";
  const present: readonly string[] = (stamp?.rules ?? (paired || hasLegacySection ? LEGACY_RULE_IDS : [])).map((id) => RULE_RENAMES[id] ?? id);
  const missing = RULES.filter((rule) => expected.ids.includes(rule.id) && !present.includes(rule.id)).map(({ id, title, since }) => ({ id, title, since }));
  const removed = (stamp?.rules ?? []).filter((id) => !expected.ids.includes(RULE_RENAMES[id] ?? id)).map((id) => ({ id }));
  let proposed: string;
  if (paired) proposed = text.slice(0, start) + expected.text + text.slice(finish + (text[finish] === "\n" ? 1 : 0));
  else {
    let kept = text;
    if (block === "broken") {
      kept = kept.replace(/<!-- maestro:begin[^\n]*-->[\s\S]*?<!-- maestro:end -->\n?/g, "");
      kept = kept.replace(/^.*<!-- maestro:(?:begin|end)[^\n]*\n?/gm, "");
    }
    if (block === "legacy") kept = kept.replace(/^## Dynamic ports\s*\n[\s\S]*?(?=^#{1,2} |$(?![\s\S]))/m, "");
    proposed = kept.trimEnd() + "\n\n" + expected.text;
  }
  if (!proposed.endsWith("\n")) proposed += "\n";
  return { file, block, stamp, edited, missing, removed, conflicts: lint(text, facts), proposed, featureWarnings: [] };
}
