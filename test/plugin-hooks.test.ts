import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ROLE_PREAMBLE } from "../src/inbox/framing.ts";

const hooksPath = new URL("../plugin/hooks/hooks.json", import.meta.url);

test("controller plugin hooks remind after tool calls and prompts, without Stop", () => {
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
  };
  for (const event of ["PostToolUse", "UserPromptSubmit"]) {
    const command = hooks.hooks[event]?.[0]?.hooks[0];
    assert.ok(command?.command.includes("_inbox-pending --controller"));
    assert.equal(command.timeout, 10);
    // An older `maestro` on PATH exits 2 on the unknown command, which PostToolUse would feed to the model.
    assert.ok(command.command.endsWith("2>/dev/null || true"));
  }
  assert.equal("Stop" in hooks.hooks, false);
});

test("role preamble mentions inbox reminders", () => {
  assert.ok(ROLE_PREAMBLE.includes("may remind you"));
});

test("F10 S12 controller plugin registers Bash lease hook without masking errors", () => {
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>> };
  const entry = hooks.hooks.PreToolUse?.find((candidate) => candidate.matcher === "Bash");
  assert.ok(entry, "Bash PreToolUse matcher");
  const hook = entry.hooks[0]!;
  assert.equal(hook.timeout, 5);
  assert.match(hook.command, /maestro _lease-hook/);
  assert.ok(!hook.command.includes("|| true") && !hook.command.includes("2>/dev/null"));
  for (const event of ["SessionStart", "PostToolUse", "UserPromptSubmit"]) assert.ok(hooks.hooks[event]);
});
