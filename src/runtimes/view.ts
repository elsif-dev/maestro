import type { Tokens } from "./runtime.ts";

const TOOL_INPUT_WIDTH = 140;

const isBlank = (input: unknown): boolean =>
  input === null || input === undefined || input === "" ||
  (Array.isArray(input) && input.length === 0) ||
  (typeof input === "object" && !Array.isArray(input) && Object.keys(input as object).length === 0);

/** A live-view line for a tool call: name and input on one line, input cut to 140 chars. */
export function toolLine(name: string, input: unknown): string {
  if (isBlank(input)) return `→ ${name}`;
  const text = typeof input === "string" ? input : (JSON.stringify(input) ?? "");
  return `→ ${name} ${text.replace(/\s*\n\s*/g, " ").slice(0, TOOL_INPUT_WIDTH)}`;
}

const delimited = (n: number): string => Math.trunc(n).toLocaleString("en-US");

/** The live view's last line, or null for a run with no usage. */
export function usageLine(t: Tokens | undefined): string | null {
  if (!t) return null;
  return `── done: in ${delimited(t.input)} · out ${delimited(t.output)} · cached ${delimited(t.cache_read + t.cache_write)}`;
}
