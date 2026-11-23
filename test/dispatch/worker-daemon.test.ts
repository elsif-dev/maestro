import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch, mcpUrlForAttempt } from "../../src/dispatch/launch.ts";
import type { Report } from "../../src/dispatch/launch.ts";
import { makeProject } from "../helpers/project.ts";

const URL = "http://127.0.0.1:47990/mcp";

test("#299: an opencode dispatch points its worker MCP at the daemon with the run token", async () => {
  const p = makeProject();
  const r = await dispatch(p.ctx({ mcpDaemon: async () => ({ url: URL }) }), { role: "explorer", brief: "look", cwd: p.root, detach: false }) as Report;
  assert.equal(r.runtime, "opencode");
  const call = p.calls("opencode")[0]!;
  const server = JSON.parse(call.env.OPENCODE_CONFIG_CONTENT!).mcp.servers.maestro;
  assert.equal(server.type, "remote");
  assert.equal(server.url, URL);
  assert.equal(server.headers.Authorization, "Bearer {env:MAESTRO_RUN_TOKEN}");
  assert.equal(call.env.MAESTRO_RUN_TOKEN, p.store.getAttempt(r.run_id, 1)!.env.MAESTRO_RUN_TOKEN);
  assert.ok(!call.env.OPENCODE_CONFIG_CONTENT!.includes("--worker"));
});

test("#299: a codex dispatch points its worker MCP at the daemon with the run token", async () => {
  const p = makeProject();
  const r = await dispatch(p.ctx({ mcpDaemon: async () => ({ url: URL }) }), { role: "explorer", tier: "luna", brief: "look", cwd: p.root, detach: false }) as Report;
  assert.equal(r.runtime, "codex");
  const call = p.calls("codex")[0]!;
  assert.ok(call.argv.includes(`mcp_servers.maestro.url=${JSON.stringify(URL)}`));
  assert.ok(call.argv.includes('mcp_servers.maestro.bearer_token_env_var="MAESTRO_RUN_TOKEN"'));
  assert.ok(!call.argv.join(" ").includes("--worker"));
  assert.ok(call.env.MAESTRO_RUN_TOKEN);
});

test("#299: every inbox runtime resolves the daemon URL; others and the stdio opt-out do not", async () => {
  let ensures = 0;
  const ctx = { mcpDaemon: async () => { ensures++; return { url: URL }; } } as unknown as Parameters<typeof mcpUrlForAttempt>[0];
  for (const runtime of ["claude", "codex", "grok", "opencode"]) assert.equal(await mcpUrlForAttempt(ctx, runtime), URL);
  assert.equal(await mcpUrlForAttempt(ctx, "watch"), undefined);
  assert.equal(ensures, 4);
  assert.equal(await mcpUrlForAttempt({} as Parameters<typeof mcpUrlForAttempt>[0], "codex"), undefined);
});
