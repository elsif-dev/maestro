import type { Config } from "../config/schema.ts";
import { normalizeCommand } from "./size.ts";

export type ConfiguredCommand = { kind: "setup" | "prepare" | "test"; command: string };
export type HeavyCommandMatch =
  | { matched: false; wrapped: boolean }
  | { matched: true; commands: ConfiguredCommand[]; background: boolean };

export function configuredCommands(config: Config): ConfiguredCommand[] {
  const commands: ConfiguredCommand[] = [{ kind: "test", command: normalizeCommand(config.workflow.test_command) }];
  if (config.workflow.setup_command) commands.push({ kind: "setup", command: normalizeCommand(config.workflow.setup_command) });
  for (const role of Object.values(config.roles)) {
    for (const command of role.prepare ?? []) commands.push({ kind: "prepare", command: normalizeCommand(command) });
  }
  return commands;
}

type Segment = { words: string[]; end: "continue" | "background" | "end" };

function tokenize(input: string): Segment[] {
  const segments: Segment[] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  const finishWord = () => { if (started) words.push(word); word = ""; started = false; };
  const finishSegment = (end: Segment["end"]) => {
    finishWord();
    segments.push({ words, end });
    words = [];
  };
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote !== "'" && i + 1 < input.length) { word += input[++i]!; started = true; }
      else { word += c; started = true; }
      continue;
    }
    if (c === "\\" && i + 1 < input.length) { word += input[++i]!; started = true; continue; }
    if (c === "'" || c === '"' || c === "`") { quote = c; started = true; continue; }
    if (/\s/.test(c)) {
      finishWord();
      if (c === "\n") finishSegment("end");
      continue;
    }
    if (c === "&" || c === "|") {
      const pair = input.slice(i, i + 2);
      if (pair === "&&" || pair === "||" || pair === "|&") {
        finishSegment("continue"); i++; continue;
      }
      finishSegment(c === "&" ? "background" : "continue"); continue;
    }
    if (c === ";") { finishSegment("end"); continue; }
    word += c;
    started = true;
  }
  finishSegment("end");
  return segments;
}

function wordsFor(command: string): string[] {
  return normalizeCommand(command).split(" ").filter(Boolean);
}

export function matchHeavyCommand(raw: string, configured: ConfiguredCommand[]): HeavyCommandMatch {
  const segments = tokenize(raw);
  const wrapped = segments.some(segment => segment.words.some((word, index) =>
    word === "lease" && segment.words[index + 1] === "exec" && segment.words[index + 2] === "--",
  ));
  if (wrapped) return { matched: false, wrapped: true };

  const lists: Array<{ segments: Segment[]; background: boolean }> = [];
  let current: Segment[] = [];
  for (const segment of segments) {
    if (segment.words.length) current.push(segment);
    if (segment.end !== "continue") {
      lists.push({ segments: current, background: segment.end === "background" });
      current = [];
    }
  }

  const matches: ConfiguredCommand[] = [];
  let background = false;
  const seen = new Set<string>();
  for (const list of lists) {
    for (const segment of list.segments) {
      const words = segment.words.slice();
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
      const found = configured.find(command => {
        const expected = wordsFor(command.command);
        return words.length === expected.length && words.every((word, index) => word === expected[index]);
      });
      if (found) {
        const identity = `${found.kind}\0${normalizeCommand(found.command)}`;
        if (!seen.has(identity)) { matches.push(found); seen.add(identity); }
        if (list.background) background = true;
      }
    }
  }
  return matches.length ? { matched: true, commands: matches, background } : { matched: false, wrapped: false };
}
