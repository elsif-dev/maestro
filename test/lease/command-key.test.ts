import { test } from "node:test";
import assert from "node:assert/strict";
import { profileKey } from "../../src/lease/command-key.ts";

// S3: the profile key is deliberately narrower than lease identity. Only a single
// file-like argument collapses to a placeholder; everything else is left alone.
const cases: Array<[string, string]> = [
  ["mix test test/foo_test.exs", "mix test <file>"],
  ["mix test test/foo_test.exs --trace", "mix test <file> --trace"],
  ["mix precommit", "mix precommit"],
  ["npm ci", "npm ci"],
  ["npm run test:quiet", "npm run test:quiet"],
  ["mix test --failed", "mix test --failed"],
  ["mix test test/foo_test.exs test/bar_test.exs", "mix test test/foo_test.exs test/bar_test.exs"],
  ["test/foo_test.exs", "test/foo_test.exs"],
];

for (const [command, expected] of cases) {
  test(`S3 profileKey keeps one stable profile bucket: ${command}`, () => {
    assert.equal(profileKey(command), expected);
  });
}
