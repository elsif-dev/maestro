import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const setup = () => readFileSync(new URL("../../docs/setup.md", import.meta.url), "utf8");

test("S14: docs/setup.md documents the features block, its defaults, and the four merge_queue x auto_merge combinations", () => {
  const body = setup();
  assert.match(body, /features:/);
  assert.match(body, /merge_queue/);
  assert.match(body, /auto_merge/);
  assert.match(body, /default[^.\n]*true|true[^.\n]*default/i);
  assert.match(body, /config\.local\.yml/);
  assert.match(body, /ready for human merge/);
  assert.match(body, /pr_watch\s*\{until:\s*"merged"\}/);
});

test("S14: docs/setup.md documents the user_requested/--user-requested override and that skills never set it themselves", () => {
  const body = setup();
  assert.match(body, /user_requested/);
  assert.match(body, /--user-requested/);
  assert.match(body, /never[^.\n]*(?:set|pass)[^.\n]*(?:user_requested|--user-requested)|skills? (?:do not|never)[^.\n]*user_requested/i);
});

test("S14: docs/setup.md documents GitHub-native-queue auto-detection, re-detection, and the both-active warning", () => {
  const body = setup();
  assert.match(body, /auto-detected/);
  assert.match(body, /gh pr merge --auto/);
  assert.match(body, /both active|both.*active/i);
});

test("S18: docs/setup.md documents maestro features [--json], its columns, and that new toggles appear automatically", () => {
  const body = setup();
  assert.match(body, /maestro features/);
  assert.match(body, /--json/);
  assert.match(body, /\bvalue\b/);
  assert.match(body, /\bsource\b/);
  assert.match(body, /\bnote\b/);
  assert.match(body, /automatically/);
});
