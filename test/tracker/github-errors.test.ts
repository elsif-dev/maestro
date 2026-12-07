import assert from "node:assert/strict";
import test from "node:test";
import { classify, isAuthFailure, TIMEOUT_EXIT } from "../../src/tracker/github-errors.ts";

test("auth classification distinguishes login failures from timeouts", () => {
  assert.equal(isAuthFailure(4, ""), true);
  assert.equal(isAuthFailure(1, "gh: Bad credentials (HTTP 401)"), true);
  assert.equal(isAuthFailure(TIMEOUT_EXIT, "gh auth login"), false);
});

test("classify maps gh failures", () => {
  const cases: [number, string, string][] = [
    [0, "", "ok"],
    [TIMEOUT_EXIT, "", "unavailable"],
    [4, "To get started with GitHub CLI, please run:  gh auth login", "unavailable"],
    [1, "gh: Bad credentials (HTTP 401)", "unavailable"],
    [1, "gh: Not Found (HTTP 404)", "not_found"],
    [1, "gh: This issue was deleted (HTTP 410)", "not_found"],
    [1, "gh: API rate limit exceeded for user ID 1. (HTTP 403)", "rate_limited"],
    [1, "gh: You have exceeded a secondary rate limit (HTTP 429)", "rate_limited"],
    [1, "gh: Resource not accessible by integration (HTTP 403)", "forbidden"],
    [1, "gh: Validation Failed (HTTP 422)", "invalid"],
    [1, "gh: Validation Failed: maximum number of sub-issues reached (HTTP 422)", "limit"],
    [1, "something odd", "invalid"],
    // gh decoding an empty or truncated 5xx body (#416): the HTTP status is lost, so it is a blip.
    [1, "unexpected end of JSON input", "unavailable"],
    [1, "unexpected EOF", "unavailable"],
    [1, "invalid character '<' looking for beginning of value", "unavailable"],
  ];
  for (const [exit, stderr, expected] of cases) assert.equal(classify(exit, stderr), expected, stderr);
});
