import { test } from "node:test";
import assert from "node:assert/strict";
import { workerEnv } from "../../src/runtimes/env.ts";

test("worker env keeps the allowlist and passthrough, drops agent-session vars", () => {
  const base = {
    CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", CMUX_TUI_SOCKET: "/x", HERDR_PANE: "p",
    ANTHROPIC_API_KEY: "k", HOME: "/home/u", LC_ALL: "C",
  };
  const env = workerEnv(base, ["ANTHROPIC_API_KEY"], "20261016T000000-dev-abc123");
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "HOME", "LC_ALL", "MAESTRO_RUN_ID"]);
  assert.equal(env.MAESTRO_RUN_ID, "20261016T000000-dev-abc123");
});

test("worker env: every allowlisted name passes, others do not", () => {
  const names = ["HOME", "PATH", "TERM", "LANG", "USER", "SHELL", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "LC_CTYPE"];
  const base: Record<string, string> = { OTHER: "x", LCX: "y", XDG_CACHE_HOME: "z" };
  for (const n of names) base[n] = n;
  const env = workerEnv(base, [], "r");
  assert.deepEqual(Object.keys(env).sort(), [...names, "MAESTRO_RUN_ID"].sort());
});

test("passthrough cannot override MAESTRO_RUN_ID", () => {
  assert.equal(workerEnv({ MAESTRO_RUN_ID: "evil" }, ["MAESTRO_RUN_ID"], "real").MAESTRO_RUN_ID, "real");
});

test("Task 6: MAESTRO_RUN_TOKEN is allowlisted so the worker's real env can expand runtime injection references", () => {
  const env = workerEnv({ HOME: "/home/u", MAESTRO_RUN_TOKEN: "deadbeef" }, [], "r");
  assert.equal(env.MAESTRO_RUN_TOKEN, "deadbeef");
});

test("agent event prefix passes the worker env allowlist", () => {
  assert.equal(workerEnv({ MAESTRO_AGENT_EVENT: '["node","main","_agent-event","r/1"]' }, [], "r").MAESTRO_AGENT_EVENT,
    '["node","main","_agent-event","r/1"]');
});
