import assert from "node:assert/strict";
import test from "node:test";
import { repoFromRemote } from "../../src/tracker/repo.ts";

test("repoFromRemote parses GitHub remote forms", () => {
  const cases: [string, string | null][] = [
    ["git@github.com:o/r.git", "o/r"],
    ["git@github.com:o/r", "o/r"],
    ["ssh://git@github.com/o/r.git", "o/r"],
    ["https://github.com/o/r.git", "o/r"],
    ["https://github.com/o/r/", "o/r"],
    ["https://user@github.com/O-1/r.x", "O-1/r.x"],
    ["git@gitlab.com:o/r.git", null],
    ["https://github.example.com/o/r", null],
    ["not a url", null],
  ];
  for (const [input, expected] of cases) assert.equal(repoFromRemote(input), expected, input);
});
