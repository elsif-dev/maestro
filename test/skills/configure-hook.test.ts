import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readHooks = () => readFileSync(new URL("../../plugin/hooks/hooks.json", import.meta.url), "utf8");

test("hooks.json is valid JSON with a SessionStart hook", () => {
  const parsed = JSON.parse(readHooks());
  assert.ok(parsed.hooks);
  assert.ok(Array.isArray(parsed.hooks.SessionStart));
  assert.ok(parsed.hooks.SessionStart.length > 0);
});

test("SessionStart runs maestro configure check --hook with a 5s timeout", () => {
  const parsed = JSON.parse(readHooks());
  const entry = parsed.hooks.SessionStart[0];
  const command = entry.hooks[0];
  assert.equal(command.type, "command");
  assert.match(command.command, /maestro configure check --hook/);
  assert.equal(command.timeout, 5);
});
