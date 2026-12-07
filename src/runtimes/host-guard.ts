import { tokenize, type Segment } from "../lease/match.ts";

type Decision = { permissionDecision: "deny"; permissionDecisionReason: string };

const object = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
const meta = /[|&;<>`\n]/;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A `host_commands` pattern uses Claude permission-rule wildcards: `*` matches any run, anchored whole. */
function patternToRegExp(pattern: string): RegExp {
  let text = pattern.trim();
  // A trailing ` *` also matches the bare command, so `mix *` matches `mix` and `mix test x`, not `mixer`.
  const optionalTail = text.endsWith(" *");
  if (optionalTail) text = text.slice(0, -2);
  const source = text.split("*").map(escapeRegExp).join(".*") + (optionalTail ? "(?: .*)?" : "");
  return new RegExp(`^${source}$`);
}

function matchesHostCommand(words: string[], patterns: string[]): boolean {
  const command = words.slice();
  while (command.length && assignment.test(command[0]!)) command.shift();
  if (!command.length) return false;
  const joined = command.join(" ");
  return patterns.some((pattern) => patternToRegExp(pattern).test(joined));
}

/** The bodies of every `$(...)` in a word, so a host command inside a command substitution is still found. */
function substitutionBodies(word: string): string[] {
  const bodies: string[] = [];
  for (let i = 0; i + 1 < word.length; i++) {
    if (word[i] !== "$" || word[i + 1] !== "(") continue;
    let depth = 0;
    let quote = "";
    for (let j = i + 1; j < word.length; j++) {
      const char = word[j]!;
      if (quote) {
        if (char === quote) quote = "";
        else if (char === "\\" && quote === '"') j++;
        continue;
      }
      if (char === "\\") { j++; continue; }
      if (char === "'" || char === '"') { quote = char; continue; }
      if (char === "(") depth++;
      else if (char === ")" && --depth === 0) {
        bodies.push(word.slice(i + 2, j));
        i = j;
        break;
      }
    }
  }
  return bodies;
}

/** Segments nested inside `$(...)`, which the tokenizer keeps as one word, so a host command there is still found. */
function nestedSegments(segments: Segment[]): Segment[] {
  return segments.flatMap((segment) => segment.words.flatMap((word) =>
    substitutionBodies(word).flatMap((body) => {
      const inner = tokenize(body);
      return [...inner, ...nestedSegments(inner)];
    })));
}

/** The bodies of every backtick substitution outside single quotes; the tokenizer strips the backticks off them. */
function backtickBodies(command: string): string[] {
  const bodies: string[] = [];
  let single = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (single) { if (char === "'") single = false; continue; }
    if (char === "'") { single = true; continue; }
    if (char === "\\") { i++; continue; }
    if (char !== "`") continue;
    let j = i + 1;
    while (j < command.length && command[j] !== "`") j += command[j] === "\\" ? 2 : 1;
    bodies.push(command.slice(i + 1, j));
    i = j;
  }
  return bodies;
}

/** The command with quoted spans and escaped characters removed, so their operators are literals. */
function unquoted(command: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (quote) {
      if (char === quote) quote = "";
      else if (char === "\\" && quote === '"') i++;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char === "\\" && i + 1 < command.length) { i++; continue; }
    out += char;
  }
  return out;
}

/** A `$(...)` outside single quotes runs even inside double quotes, so it still makes a call wrapped. */
function substituted(command: string): boolean {
  let single = false;
  for (let i = 0; i + 1 < command.length; i++) {
    const char = command[i]!;
    if (single) {
      if (char === "'") single = false;
      continue;
    }
    if (char === "'") { single = true; continue; }
    if (char === "\\") { i++; continue; }
    if (char === "$" && command[i + 1] === "(") return true;
  }
  return false;
}

export function hostGuardDecision(payload: unknown, patterns: string[]): Decision | null {
  const input = object(payload);
  const name = input?.tool_name ?? input?.toolName;
  if (name !== "Bash") return null;
  const args = input?.tool_input ?? input?.toolInput;
  const raw = object(args)?.command;
  if (typeof raw !== "string" || raw.trim() === "") return null;

  const command = raw.trim();
  const top = tokenize(command);
  const ticks = backtickBodies(command);
  const backticked = ticks.map(tokenize).flatMap((inner) => [...inner, ...nestedSegments(inner)]);
  const segments = [...top, ...nestedSegments(top), ...backticked].filter((segment) => segment.words.length > 0);
  const matched = segments.find((segment) => matchesHostCommand(segment.words, patterns));
  if (!matched) return null;

  const plain = top.filter((segment) => segment.words.length > 0).length === 1 &&
    !meta.test(unquoted(command)) &&
    !substituted(command) &&
    !ticks.length &&
    !assignment.test(command);
  if (plain) return null;

  const words = matched.words.slice();
  while (words.length && assignment.test(words[0]!)) words.shift();
  const matchedCommand = words.join(" ");
  const patternList = patterns.map((pattern) => `\`${pattern}\``).join(", ");
  return {
    permissionDecision: "deny",
    permissionDecisionReason:
      `\`${matchedCommand}\` is a host command (host_commands: ${patternList}) and only runs outside the sandbox, ` +
      "with access to localhost services such as the database, when it is the entire Bash call. " +
      "Wrapped in a pipe, redirect, `&&`/`;` chain, `cd`, env prefix or `$(...)`, it runs sandboxed and cannot reach localhost " +
      "(it would fail with connection refused). " +
      `Run it bare, e.g. \`${matchedCommand}\`: the Bash tool already returns its stdout and stderr, so you need no \`| tail\`, \`2>&1\` or \`> file\`; ` +
      "the working directory is already the checkout, so no `cd` is needed.",
  };
}

export async function runHostGuard(args: string[], stdin: AsyncIterable<string | Uint8Array>, stdout: { write(s: string): unknown }): Promise<number> {
  let decision: Decision | null = null;
  try {
    const patterns: string[] = [];
    for (let i = 0; i < args.length; i += 2) {
      if (args[i] !== "--command" || args[i + 1] === undefined) throw new Error("Invalid guard arguments");
      patterns.push(args[i + 1]!);
    }
    let data = "";
    for await (const part of stdin) data += part.toString();
    decision = hostGuardDecision(JSON.parse(data), patterns);
  } catch { decision = null; }
  if (decision) {
    stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } })}\n`);
  }
  return 0;
}
