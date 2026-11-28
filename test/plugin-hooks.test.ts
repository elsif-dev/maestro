import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ROLE_PREAMBLE } from "../src/inbox/framing.ts";

const mcpPath = new URL("../plugin/.mcp.json", import.meta.url);
const hooksPath = new URL("../plugin/hooks/hooks.json", import.meta.url);

test("S28 plugin config uses the shared HTTP MCP daemon and HTTP hooks", () => {
  const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
    mcpServers: Record<string, { type?: string; url?: string; headersHelper?: string }>;
  };
  assert.deepEqual(Object.keys(mcp.mcpServers), ["maestro"]);
  assert.deepEqual(mcp.mcpServers.maestro, {
    type: "http",
    url: "${MAESTRO_MCP_URL:-http://127.0.0.1:47990/mcp}",
    headersHelper: "maestro _mcp-headers --project ${CLAUDE_PROJECT_DIR}",
  });

  const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
    hooks: Record<string, Array<{
      matcher?: string;
      hooks: Array<{
        type: string;
        command?: string;
        url?: string;
        headers?: Record<string, string>;
        allowedEnvVars?: string[];
        timeout?: number;
        onFailure?: string;
      }>;
    }>>;
  };
  const sessionStart = hooks.hooks.SessionStart?.[0]?.hooks[0];
  assert.deepEqual(sessionStart, {
    type: "command",
    command: "maestro configure check --hook 2>/dev/null || true",
    timeout: 5,
  });

  const expected = [
    { event: "PreToolUse", matcher: "Bash", url: "http://127.0.0.1:47990/hooks/lease", timeout: 5 },
    { event: "PostToolUse", url: "http://127.0.0.1:47990/hooks/inbox-pending?event=PostToolUse", timeout: 10 },
    { event: "UserPromptSubmit", url: "http://127.0.0.1:47990/hooks/inbox-pending?event=UserPromptSubmit", timeout: 10 },
  ];
  for (const { event, matcher, url, timeout } of expected) {
    const entry = hooks.hooks[event]?.[0];
    assert.ok(entry, `${event} hook exists`);
    if (matcher) assert.equal(entry.matcher, matcher);
    const hook = entry.hooks[0]!;
    assert.equal(hook.type, "http");
    assert.equal(hook.url, url);
    assert.deepEqual(hook.headers, {
      Authorization: "Bearer ${MAESTRO_MCP_CALLER}",
      "X-Maestro-Checkout": "${MAESTRO_MCP_CHECKOUT}",
      // Worker sessions load the plugin too; the run id tells the daemon to leave them to the worker's own hooks (#351).
      "X-Maestro-Run-Id": "${MAESTRO_RUN_ID}",
    });
    assert.deepEqual(hook.allowedEnvVars, ["MAESTRO_MCP_CALLER", "MAESTRO_MCP_CHECKOUT", "MAESTRO_RUN_ID"]);
    assert.equal(hook.timeout, timeout);
    assert.equal(hook.onFailure, "continue");
  }

  for (const entry of Object.values(hooks.hooks).flat()) {
    for (const hook of entry.hooks) {
      if (hook.type !== "http") continue;
      const allowed = new Set(hook.allowedEnvVars ?? []);
      for (const value of Object.values(hook.headers ?? {})) {
        for (const [, variable] of value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
          assert.ok(allowed.has(variable), `${variable} in ${value} is listed in allowedEnvVars`);
        }
      }
    }
  }

  assert.doesNotMatch(JSON.stringify(hooks), /maestro _inbox-pending|maestro _lease-hook/);
});

test("role preamble mentions inbox reminders", () => {
  assert.ok(ROLE_PREAMBLE.includes("may remind you"));
});
