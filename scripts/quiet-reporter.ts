import { resolve } from "node:path";
import { inspect } from "node:util";
import type { TestEvent } from "node:test/reporters";

type TestFailEvent = Extract<TestEvent, { type: "test:fail" }>;

interface AssertionDetails {
  message: string;
  stack?: string;
  actual?: unknown;
  expected?: unknown;
  operator?: unknown;
}

function isSubtestsFailedWrapper(error: Error & { code?: unknown; failureType?: unknown }): boolean {
  return error.code === "ERR_TEST_FAILURE" && error.failureType === "subtestsFailed";
}

function assertionDetails(error: Error & { cause?: unknown }): AssertionDetails {
  const cause = error.cause;
  if (cause instanceof Error) {
    const { actual, expected, operator } = cause as Error & { actual?: unknown; expected?: unknown; operator?: unknown };
    return { message: cause.message, stack: cause.stack, actual, expected, operator };
  }
  return { message: error.message, stack: error.stack };
}

function formatLocation(data: { file?: string; line?: number; column?: number }): string {
  const file = data.file ?? "<unknown file>";
  if (data.line === undefined) return file;
  if (data.column === undefined) return `${file}:${data.line}`;
  return `${file}:${data.line}:${data.column}`;
}

function formatValue(value: unknown): string {
  return inspect(value, { depth: null, maxStringLength: Infinity, breakLength: Infinity });
}

function formatFailure(event: TestFailEvent): string {
  const error = event.data.details.error as Error & { cause?: unknown };
  const details = assertionDetails(error);
  const lines = [`FAIL ${event.data.name}`, `  at ${formatLocation(event.data)}`, `  ${details.message}`];
  if (details.operator !== undefined) lines.push(`  operator: ${formatValue(details.operator)}`);
  if (details.actual !== undefined) lines.push(`  actual:   ${formatValue(details.actual)}`);
  if (details.expected !== undefined) lines.push(`  expected: ${formatValue(details.expected)}`);
  if (details.stack) lines.push(details.stack);
  return `${lines.join("\n")}\n\n`;
}

function formatTotals(diagnostics: string[]): string {
  return diagnostics
    .map((line) => {
      const match = line.match(/^duration_ms (\d+(?:\.\d+)?)$/);
      return match ? `duration_ms ${Math.round(Number(match[1]))}` : line;
    })
    .join(" | ");
}

export default async function* quietReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const diagnostics: string[] = [];
  const stderrByFile = new Map<string, string[]>();
  const failedFiles = new Set<string>();
  for await (const event of source) {
    if (event.type === "test:fail") {
      const error = event.data.details.error as Error & { code?: unknown; failureType?: unknown };
      if (isSubtestsFailedWrapper(error)) continue;
      if (event.data.file !== undefined) failedFiles.add(resolve(event.data.file));
      yield formatFailure(event);
    } else if (event.type === "test:stderr") {
      const file = resolve(event.data.file);
      const messages = stderrByFile.get(file) ?? [];
      messages.push(event.data.message);
      stderrByFile.set(file, messages);
    } else if (event.type === "test:diagnostic" && event.data.nesting === 0) {
      diagnostics.push(event.data.message);
    }
  }
  for (const [file, messages] of stderrByFile) {
    if (!failedFiles.has(file)) continue;
    yield `stderr ${file}:\n${messages.join("")}\n`;
  }
  if (diagnostics.length > 0) yield `${formatTotals(diagnostics)}\n`;
}
