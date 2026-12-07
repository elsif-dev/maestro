import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "bin.ts");
const payload = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });
const invoke = (input: string, ...args: string[]) => spawnSync(process.execPath, [BIN, "_host-guard", ...args], {
  input, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--no-warnings" },
});
const decision = (out: string) => JSON.parse(out).hookSpecificOutput as {
  hookEventName: string; permissionDecision: string; permissionDecisionReason: string;
};

test("_host-guard bin fast path denies a wrapped host command with exit 0 JSON", () => {
  const r = invoke(payload("mix test a_test.exs 2>&1 | tail -150"), "--command", "mix test *");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  const d = decision(r.stdout);
  assert.equal(d.hookEventName, "PreToolUse");
  assert.equal(d.permissionDecision, "deny");
  assert.match(d.permissionDecisionReason, /mix test a_test\.exs/);
});

test("_host-guard writes nothing for a plain command, malformed JSON or bad arguments", () => {
  for (const [input, args] of [
    [payload("mix test a_test.exs"), ["--command", "mix test *"]],
    ["{broken", ["--command", "mix test *"]],
    [payload("mix test | tail"), []],
    [payload("mix test | tail"), ["--unexpected", "mix test *"]],
  ] as const) {
    const r = invoke(input, ...args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
  }
});
