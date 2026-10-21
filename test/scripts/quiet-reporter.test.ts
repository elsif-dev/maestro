import assert from "node:assert/strict";
import { AssertionError } from "node:assert";
import test from "node:test";
import type { TestEvent } from "node:test/reporters";
import quietReporter from "../../scripts/quiet-reporter.ts";

async function run(events: TestEvent[]): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of quietReporter(asAsyncIterable(events))) {
    chunks.push(chunk);
  }
  return chunks.join("");
}

async function* asAsyncIterable<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

function diagnostic(message: string): TestEvent {
  return { type: "test:diagnostic", data: { nesting: 0, message, level: "info" } };
}

test("quiet reporter prints nothing for passing tests", async () => {
  const output = await run([
    { type: "test:pass", data: { name: "passes", nesting: 0, testNumber: 1, testId: 1, parentId: undefined, tags: [], details: { duration_ms: 1, type: "test" }, file: "test/a.test.ts", line: 3, column: 1 } },
    diagnostic("tests 1"),
    diagnostic("suites 0"),
    diagnostic("pass 1"),
    diagnostic("fail 0"),
    diagnostic("cancelled 0"),
    diagnostic("skipped 0"),
    diagnostic("todo 0"),
    diagnostic("duration_ms 12.3"),
  ]);

  const lines = output.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(lines[0], "tests 1 | suites 0 | pass 1 | fail 0 | cancelled 0 | skipped 0 | todo 0 | duration_ms 12");
  assert.doesNotMatch(output, /passes/);
});

test("quiet reporter prints a failing test's name, location, message, assertion details and stack, skips the subtestsFailed parent wrapper, and ends with totals", async () => {
  const assertionError = new AssertionError({
    message: "should be equal",
    actual: 1,
    expected: 2,
    operator: "strictEqual",
  });
  const testFailureError = Object.assign(new Error("should be equal"), {
    code: "ERR_TEST_FAILURE",
    failureType: "testCodeFailure",
    cause: assertionError,
  });
  const parentWrapperError = Object.assign(new Error("1 subtest failed"), {
    code: "ERR_TEST_FAILURE",
    failureType: "subtestsFailed",
    cause: "1 subtest failed",
  });

  const output = await run([
    { type: "test:pass", data: { name: "passes", nesting: 1, testNumber: 1, testId: 2, parentId: 1, tags: [], details: { duration_ms: 1, type: "test" }, file: "test/a.test.ts", line: 4, column: 3 } },
    {
      type: "test:fail",
      data: {
        name: "fails",
        nesting: 1,
        testNumber: 2,
        testId: 3,
        parentId: 1,
        tags: [],
        file: "test/a.test.ts",
        line: 8,
        column: 3,
        details: { duration_ms: 2, type: "test", error: testFailureError },
      },
    },
    {
      type: "test:fail",
      data: {
        name: "outer",
        nesting: 0,
        testNumber: 1,
        testId: 1,
        parentId: undefined,
        tags: [],
        file: "test/a.test.ts",
        line: 3,
        column: 1,
        details: { duration_ms: 5, type: "test", error: parentWrapperError },
      },
    },
    diagnostic("tests 2"),
    diagnostic("suites 0"),
    diagnostic("pass 1"),
    diagnostic("fail 1"),
    diagnostic("cancelled 0"),
    diagnostic("skipped 0"),
    diagnostic("todo 0"),
    diagnostic("duration_ms 41234.5"),
  ]);

  assert.doesNotMatch(output, /passes/);
  assert.doesNotMatch(output, /1 subtest failed/);
  assert.match(output, /fails/);
  assert.match(output, /test\/a\.test\.ts:8:3/);
  assert.match(output, /should be equal/);
  assert.match(output, /strictEqual/);
  assert.match(output, /actual.*1/);
  assert.match(output, /expected.*2/);
  assert.match(output, new RegExp(assertionError.stack!.split("\n")[1]!.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(output, /tests 2 \| suites 0 \| pass 1 \| fail 1 \| cancelled 0 \| skipped 0 \| todo 0 \| duration_ms 41235$/m);
});

test("quiet reporter surfaces buffered stderr for a file that had a printed failure, but not for a file with only passing tests", async () => {
  const testFailureError = Object.assign(new Error("boom"), {
    code: "ERR_TEST_FAILURE",
    failureType: "testCodeFailure",
    cause: "boom",
  });

  const output = await run([
    { type: "test:stderr", data: { file: "test/passing.test.ts", message: "noise from a passing file\n" } },
    { type: "test:pass", data: { name: "passes", nesting: 0, testNumber: 1, testId: 1, parentId: undefined, tags: [], details: { duration_ms: 1, type: "test" }, file: "test/passing.test.ts", line: 1, column: 1 } },
    { type: "test:stderr", data: { file: "test/crashed.test.ts", message: "ReferenceError: x is not defined\n    at Object.<anonymous> (test/crashed.test.ts:3:1)\n" } },
    {
      type: "test:fail",
      data: {
        name: "test/crashed.test.ts",
        nesting: 0,
        testNumber: 1,
        testId: 2,
        parentId: undefined,
        tags: [],
        file: "test/crashed.test.ts",
        line: 1,
        column: 1,
        details: { duration_ms: 3, type: "test", error: testFailureError },
      },
    },
    diagnostic("tests 1"),
    diagnostic("suites 0"),
    diagnostic("pass 1"),
    diagnostic("fail 1"),
    diagnostic("cancelled 0"),
    diagnostic("skipped 0"),
    diagnostic("todo 0"),
    diagnostic("duration_ms 5"),
  ]);

  assert.doesNotMatch(output, /noise from a passing file/);
  assert.match(output, /stderr .*test\/crashed\.test\.ts:/);
  assert.match(output, /ReferenceError: x is not defined/);
  const stderrIndex = output.indexOf("ReferenceError");
  const totalsIndex = output.indexOf("tests 1 | suites 0");
  assert.ok(stderrIndex >= 0 && totalsIndex >= 0 && stderrIndex < totalsIndex, "stderr block should appear before the totals line");
});

test("quiet reporter surfaces a file that failed to load with no inner tests", async () => {
  const loadError = Object.assign(new Error("test failed"), {
    code: "ERR_TEST_FAILURE",
    failureType: "testCodeFailure",
    cause: "test failed",
    exitCode: 1,
    signal: null,
  });

  const output = await run([
    {
      type: "test:fail",
      data: {
        name: "broken.test.ts",
        nesting: 0,
        testNumber: 1,
        testId: 1,
        parentId: undefined,
        tags: [],
        file: "test/broken.test.ts",
        line: 1,
        column: 1,
        details: { duration_ms: 10, type: "test", error: loadError },
      },
    },
    diagnostic("tests 1"),
    diagnostic("suites 0"),
    diagnostic("pass 0"),
    diagnostic("fail 1"),
    diagnostic("cancelled 0"),
    diagnostic("skipped 0"),
    diagnostic("todo 0"),
    diagnostic("duration_ms 5"),
  ]);

  assert.match(output, /broken\.test\.ts/);
  assert.match(output, /test\/broken\.test\.ts:1:1/);
  assert.match(output, /test failed/);
});
