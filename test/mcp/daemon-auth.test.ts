import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createDaemon } from "../../src/mcp/daemon.ts";
import { createWorkerServer } from "../../src/mcp/worker.ts";
import { mintToken } from "../../src/inbox/tokens.ts";
import type { Run } from "../../src/store/store.ts";
import { commitInit, makeProject, type Project } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

function setup(project = makeProject()) {
  const dir = tempDir("maestro-daemon-auth-");
  mkdirSync(dir, { recursive: true });
  const daemon = createDaemon({ env: { HOME: dir, XDG_STATE_HOME: dir }, stateDir: dir, build: "test", loadCtx: () => project.ctx() });
  const token = (kind: string, scope: string, checkout = project.root) =>
    (mintToken as any)(project.store, `run-${kind}-${scope}`, Date.now(), [], { checkout, kind, scope });
  const request = (method: string, tokenValue?: string, checkout = project.root, args: unknown = method === "initialize" ? {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "daemon-auth-test", version: "1" },
  } : {}, sessionId?: string) => daemon.handle(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(tokenValue ? { authorization: `Bearer ${tokenValue}` } : {}), ...(sessionId ? { "mcp-session-id": sessionId } : {}), "x-maestro-checkout": checkout },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: args }),
  }));
  const raw = (body: string, tokenValue: string, sessionId: string) => daemon.handle(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: `Bearer ${tokenValue}`, "mcp-session-id": sessionId, "x-maestro-checkout": project.root },
    body,
  }));
  return { project, daemon, token, request, raw };
}

async function directWorkerTools(project: Project, token: string): Promise<string[]> {
  const server = createWorkerServer({
    store: project.store, token, now: Date.now, runsDir: project.runsDir, askWaitMs: 1,
    ctx: project.ctx(),
  });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  let id = 0;
  const pending = new Map<number, (message: any) => void>();
  client.onmessage = message => { if ("id" in message) pending.get(Number(message.id))?.(message); };
  const request = (method: string, params: unknown): Promise<any> => new Promise(resolve => {
    const next = ++id;
    pending.set(next, resolve);
    void client.send({ jsonrpc: "2.0", id: next, method, params });
  });
  try {
    const initialized = await request("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "daemon-auth-test", version: "1" },
    });
    assert.ok(initialized.result, JSON.stringify(initialized));
    await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const listed = await request("tools/list", {});
    assert.ok(listed.result?.tools, JSON.stringify(listed));
    return listed.result.tools.map((tool: { name: string }) => tool.name);
  } finally {
    await client.close();
  }
}

test("S6: checkout mismatch is rejected before MCP parsing", async () => {
  const f = setup();
  const token = f.token("controller", "worktree");
  const response = await f.request("not/a/mcp/method", token, join(f.project.root, "other"));
  assert.equal(response.status, 401);
  await f.daemon.close();
});

test("S8: worktree scope rejects foreign cwd on tools with cwd inputs", async () => {
  const f = setup(); const token = f.token("controller", "worktree");
  const init = await f.request("initialize", token);
  const sid = init.headers.get("mcp-session-id");
  assert.ok(sid);
  const own = await f.request("tools/call", token, f.project.root, { name: "configure_check", arguments: {} }, sid);
  assert.equal(own.status, 200);
  for (const [name, args] of [
    ["open_page", { url: "http://localhost", cwd: join(f.project.root, "foreign") }],
    ["dispatch", { role: "explorer", brief: "x", cwd: join(f.project.root, "foreign") }],
  ] as Array<[string, Record<string, unknown>]>) {
    const response = await f.request("tools/call", token, f.project.root, { name, arguments: args }, sid);
    assert.equal(response.status >= 400 || (await response.clone().text()).includes("scope"), true, `${name} must reject foreign scope`);
  }
  await f.daemon.close();
});

test("S9: project scope allows sibling worktrees and rejects an outside checkout", async () => {
  const f = setup(); const token = f.token("controller", "project");
  commitInit(f.project.root);
  const sibling = join(tempDir("maestro-sibling-wt-"), "sibling");
  execFileSync("git", ["-C", f.project.root, "worktree", "add", "-q", sibling, "-b", "sibling-scope"]);
  const good = await f.request("initialize", token, sibling);
  assert.notEqual(good.status, 401);
  const outside = await f.request("initialize", token, join(tempDir("maestro-outside-"), "repo"));
  assert.equal(outside.status, 401);
  await f.daemon.close();
});

test("project scope accepts a file in its checkout and rejects outside and escaping files", async () => {
  const f = setup(); const token = f.token("controller", "project");
  const init = await f.request("initialize", token);
  const sid = init.headers.get("mcp-session-id"); assert.ok(sid);
  const inside = join(f.project.root, "inside.md");
  const outside = join(tempDir("maestro-outside-file-"), "outside.md");
  const escape = join(f.project.root, "escape.md");
  writeFileSync(inside, "inside");
  writeFileSync(outside, "outside");
  symlinkSync(outside, escape);
  try {
    for (const [path, expected] of [[inside, 200], [outside, 403], [escape, 403]] as const) {
      const response = await f.request("tools/call", token, f.project.root,
        { name: "open_page", arguments: { path } }, sid);
      assert.equal(response.status, expected, path);
    }
  } finally { await f.daemon.close(); }
});

test("S10: worker token exposes only worker tools for its own run checkout", async () => {
  const project = makeProject();
  const token = (mintToken as any)(project.store, "run-worker-worker", Date.now(), [],
    { checkout: project.root, kind: "worker", scope: "worker" }) as string;
  project.store.insertRun({
    id: "run-worker-worker", role: "explorer", requested_tier: "sonnet", label: "worker",
    tags: {}, brief_path: join(project.root, "brief.md"), checkout: project.root,
    cwd: project.root, timeout_s: 60, created_at: Date.now(), status: "running",
  } satisfies Run);
  const expected = await directWorkerTools(project, token);
  const f = setup(project);
  const init = await f.request("initialize", token);
  const sid = init.headers.get("mcp-session-id"); assert.ok(sid);
  const response = await f.request("tools/list", token, f.project.root, {}, sid);
  const body = await response.json() as { result?: { tools?: Array<{ name: string }> } };
  const actual = body.result?.tools?.map(tool => tool.name);
  // The daemon always wires lease deps for workers (#314); the bare direct server has none.
  assert.deepEqual(actual?.sort(), [...expected, "lease_acquire", "lease_cancel", "lease_poll", "lease_release"].sort());
  for (const controllerOnly of ["start_work", "create_worktree", "remove_worktree", "feature_start", "feature_finish", "issue_create"]) {
    assert.ok(!actual?.includes(controllerOnly), `${controllerOnly} must not leak into the worker server`);
  }
  assert.ok(actual?.every(name => !name.startsWith("issue_")), "a worker without issues scope must not see issue tools");
  const other = makeProject();
  assert.equal((await f.request("tools/list", token, other.root, {}, sid)).status, 401,
    "worker token must remain bound to its own run checkout");
  await f.daemon.close();
  other.store.close();
});

test("S11: missing, revoked and mismatched tokens get 401 before parsing", async () => {
  const f = setup();
  assert.equal((await f.request("not/mcp", undefined)).status, 401);
  const revoked = f.token("worker", "worker"); f.project.store.revokeTokens(`run-worker-worker`, Date.now());
  assert.equal((await f.request("not/mcp", revoked)).status, 401);
  const mismatched = f.token("controller", "worktree");
  assert.equal((await f.request("not/mcp", mismatched, join(f.project.root, "other"))).status, 401);
  await f.daemon.close();
});

test("S12: revocation takes effect on the next call of an open connection", async () => {
  const f = setup(); const token = f.token("worker", "worker");
  const init = await f.request("initialize", token); const sid = init.headers.get("mcp-session-id"); assert.ok(sid);
  const first = await f.request("tools/list", token, f.project.root, {}, sid);
  assert.equal(first.status, 200);
  f.project.store.revokeTokens("run-worker-worker", Date.now());
  const second = await f.request("tools/list", token, f.project.root, {}, sid);
  assert.equal(second.status, 401);
  await f.daemon.close();
});

test("JSON-RPC batches are rejected before either scoped or unscoped tools run", async () => {
  const f = setup(); const token = f.token("controller", "worktree");
  const init = await f.request("initialize", token);
  const sid = init.headers.get("mcp-session-id"); assert.ok(sid);
  for (const cwd of [join(f.project.root, "foreign"), f.project.root]) {
    const body = JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "dispatch", arguments: { role: "not-a-role", brief: "must not run", cwd } } }]);
    const response = await f.raw(body, token, sid);
    assert.equal(response.status, 400, `batch with ${cwd} must be rejected before tool handling`);
    assert.equal(f.project.store.listRuns({}).length, 0);
  }
  await f.daemon.close();
});

test("non-object and malformed JSON-RPC bodies return 400", async () => {
  const f = setup(); const token = f.token("controller", "worktree");
  const init = await f.request("initialize", token);
  const sid = init.headers.get("mcp-session-id"); assert.ok(sid);
  for (const body of ["null", "42", '"text"', "{invalid"]) {
    assert.equal((await f.raw(body, token, sid)).status, 400, body);
  }
  await f.daemon.close();
});
