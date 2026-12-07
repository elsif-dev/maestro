import type { Config } from "../config/schema.ts";
import { normalizeCommand } from "./size.ts";

export type ConfiguredCommand = { kind: "setup" | "prepare" | "test"; command: string };
export type MatchedCommand = ConfiguredCommand & { raw: string };
export type HeavyCommandMatch =
  | { matched: false; wrapped: boolean }
  | { matched: true; commands: MatchedCommand[]; background: boolean };

export function configuredCommands(config: Config): ConfiguredCommand[] {
  const commands: ConfiguredCommand[] = [{ kind: "test", command: normalizeCommand(config.workflow.test_command) }];
  if (config.workflow.setup_command) commands.push({ kind: "setup", command: normalizeCommand(config.workflow.setup_command) });
  for (const role of Object.values(config.roles)) {
    for (const command of role.prepare ?? []) commands.push({ kind: "prepare", command: normalizeCommand(command) });
  }
  return commands;
}

export type Segment = { words: string[]; end: "continue" | "background" | "end" };

export function tokenize(input: string): Segment[] {
  const segments: Segment[] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  // After a redirection operator, the next word is its target, not a command word (#341).
  let redirectTarget = false;
  let quotedWord = false;
  // A `<<` / `<<-` target is a here-doc delimiter; its body starts at the next newline and is input, not commands (#348).
  let heredocNext: "" | "plain" | "strip" = "";
  const heredocs: Array<{ delimiter: string; strip: boolean }> = [];
  const finishWord = () => {
    if (started) {
      if (redirectTarget) {
        if (heredocNext) heredocs.push({ delimiter: word, strip: heredocNext === "strip" });
        redirectTarget = false; heredocNext = "";
      } else words.push(word);
    }
    word = ""; started = false; quotedWord = false;
  };
  // Skips each pending here-doc body after the newline at `at`; returns the index of the last newline consumed.
  // A body whose terminator line is missing is not skipped at all, so a misread delimiter fails closed.
  const skipHeredocs = (at: number): number => {
    let lineStart = at + 1;
    for (const { delimiter, strip } of heredocs) {
      for (;;) {
        if (lineStart >= input.length) { heredocs.length = 0; return at; }
        const newline = input.indexOf("\n", lineStart);
        const lineEnd = newline === -1 ? input.length : newline;
        // The tokenizer drops a delimiter's trailing `\r` as whitespace, so a CRLF line compares without it.
        let line = input.slice(lineStart, lineEnd).replace(/\r$/, "");
        if (strip) line = line.replace(/^\t+/, "");
        lineStart = lineEnd + 1;
        if (line === delimiter) break;
      }
    }
    heredocs.length = 0;
    return Math.min(lineStart, input.length) - 1;
  };
  const startRedirection = (at: number): number => {
    // A bare digit word (`2>`) or `{name}` word (`{fd}>`) right before the operator is its descriptor, not a command word.
    if (started && !quotedWord && /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(word)) { word = ""; started = false; }
    else finishWord();
    let end = at + 1;
    const op = input[at]!;
    if (op === ">" && (input[end] === ">" || input[end] === "|")) end++;
    else if (op === "<" && input[end] === "<") {
      end++;
      if (input[end] === "<") end++; // `<<<` is a here-string: one word, no body.
      else if (input[end] === "-") { end++; heredocNext = "strip"; } // `<<-` strips leading tabs from a here-doc.
      else heredocNext = "plain";
    }
    else if (op === "<" && input[end] === ">") end++;
    // Only `>&` and `<&` duplicate a descriptor; after `>>` and the rest a `&` is a terminator.
    else if (input[end] === "&") end++;
    redirectTarget = true;
    return end - 1;
  };
  // `<(…)`, `>(…)`, `$(…)` and `${…}` are one word, spaces, quotes and nesting included.
  const balancedEnd = (at: number, open = "(", close = ")"): number => {
    let depth = 0;
    for (let j = at + 1; j < input.length; j++) {
      const ch = input[j]!;
      if (ch === "\\") { j++; continue; }
      if (ch === "'" || ch === '"') {
        // A single-quoted span ends at the next `'`; a double-quoted one skips `\"` and other escapes.
        let k = j + 1;
        while (k < input.length && input[k] !== ch) k += ch === '"' && input[k] === "\\" ? 2 : 1;
        if (k >= input.length) return input.length - 1;
        j = k; continue;
      }
      if (ch === open) depth++;
      else if (ch === close && --depth === 0) return j;
    }
    return input.length - 1;
  };
  const finishSegment = (end: Segment["end"]) => {
    finishWord();
    redirectTarget = false; heredocNext = "";
    segments.push({ words, end });
    words = [];
  };
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && input[i + 1] === "\n") i++; // A backslash-newline is a line continuation.
      else if (c === "\\" && quote !== "'" && i + 1 < input.length) { word += input[++i]!; started = true; }
      else { word += c; started = true; }
      continue;
    }
    if (c === "\\" && input[i + 1] === "\n") { i++; continue; } // A backslash-newline is a line continuation.
    if (c === "\\" && i + 1 < input.length) { word += input[++i]!; started = true; quotedWord = true; continue; }
    if (c === "'" || c === '"' || c === "`") { quote = c; started = true; quotedWord = true; continue; }
    if (/\s/.test(c)) {
      finishWord();
      if (c === "\n") { finishSegment("end"); if (heredocs.length) i = skipHeredocs(i); }
      continue;
    }
    // Redirections (`> f`, `2>&1`, `>>f`, `<f`, `>| f`) are not command words; neither is their target (#341).
    // The `&` in a descriptor redirection (`2>&1`, `>&2`, `<&3`) is part of the operator, not a terminator (#335).
    if (((c === ">" || c === "<" || c === "$") && input[i + 1] === "(") || (c === "$" && input[i + 1] === "{")) {
      const end = input[i + 1] === "{" ? balancedEnd(i, "{", "}") : balancedEnd(i);
      word += input.slice(i, end + 1); started = true; i = end; continue;
    }
    // An unquoted `#` that starts a word comments out the rest of the line.
    if (c === "#" && !started) {
      const newline = input.indexOf("\n", i);
      i = newline === -1 ? input.length - 1 : newline - 1;
      continue;
    }
    if (c === ">" || c === "<") { i = startRedirection(i); continue; }
    // `&>` / `&>>` redirect both streams in the foreground (#335).
    if (c === "&" && input[i + 1] === ">") { finishWord(); i = startRedirection(i + 1); continue; }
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

const TEST_FILE_SUFFIX = /\.(exs|ts|tsx|js|jsx|py|rb|go)$|_test\.|test_|\.test\./;

function isFileLike(word: string): boolean {
  return !word.startsWith("-") && (word.includes("/") || TEST_FILE_SUFFIX.test(word));
}

function isWrapped(words: string[], index: number): boolean {
  if (words[index] !== "lease" || words[index + 1] !== "exec") return false;
  let cursor = index + 2;
  if (words[cursor] === "--attach") cursor += 2;
  if (words[cursor] === "--tool-use-id") cursor += 2;
  return words[cursor] === "--";
}

export function matchHeavyCommand(raw: string, configured: ConfiguredCommand[]): HeavyCommandMatch {
  const segments = tokenize(raw);
  const wrapped = segments.some(segment => segment.words.some((_, index) => isWrapped(segment.words, index)));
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

  const matches: MatchedCommand[] = [];
  let background = false;
  const seen = new Set<string>();
  for (const list of lists) {
    for (const segment of list.segments) {
      const words = segment.words.slice();
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
      const found = configured.find(command => {
        const expected = wordsFor(command.command);
        if (words.length === expected.length) return words.every((word, index) => word === expected[index]);
        if (words.length === expected.length + 1 && expected.every((word, index) => word === words[index])) {
          return isFileLike(words[words.length - 1]!);
        }
        return false;
      });
      if (found) {
        const raw = words.join(" ");
        const identity = `${found.kind}\0${raw}`;
        if (!seen.has(identity)) { matches.push({ ...found, raw }); seen.add(identity); }
        if (list.background) background = true;
      }
    }
  }
  return matches.length ? { matched: true, commands: matches, background } : { matched: false, wrapped: false };
}
