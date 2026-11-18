import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createDaemon } from "../../src/mcp/daemon.ts";
import { MAIN_FILE } from "../../src/cli/context.ts";
import { mintToken } from "../../src/inbox/tokens.ts";
import { recordPath, stopServe } from "../../src/serve/lifecycle.ts";
import { commitInit, makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

function fixture(serverEntry = false) {
  const project = makeProject(); const stateDir = tempDir("maestro-daemon-cwd-"); mkdirSync(stateDir, { recursive: true });
  const daemon = createDaemon({ env: { HOME: stateDir, XDG_STATE_HOME: stateDir }, stateDir, build: "test",
    loadCtx: () => project.ctx(serverEntry ? { self: [process.execPath, MAIN_FILE] } : {}) });
  const token = (kind: string, scope: string, scopes: string[] = []) =>
    (mintToken as any)(project.store, `cwd-${kind}`, Date.now(), scopes, { checkout: project.root, kind, scope });
  const post = (method: string, value: string, params: unknown, sessionId?: string) => daemon.handle(new Request("http://localhost/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${value}`, ...(sessionId ? { "mcp-session-id": sessionId } : {}), "x-maestro-checkout": project.root }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
  return { project, daemon, token, post };
}

test("S19: controller cwd resolution table is enforced through daemon calls", async () => {
  const f = fixture(true); const token = f.token("controller", "project");
  const initialized = await f.post("initialize", token, { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const sid = initialized.headers.get("mcp-session-id"); assert.ok(sid);
  for (const [name, args] of [
    ["configure_check", {}],
    ["open_page", { url: "http://localhost", cwd: f.project.root }],
    ["dispatch", { role: "explorer", brief: "cwd coverage", cwd: f.project.root }],
  ] as Array<[string, Record<string, unknown>]>) {
    const response = await f.post("tools/call", token, { name, arguments: args }, sid);
    assert.equal(response.status, 200, `${name} should resolve through controller identity`);
    const payload = await response.json() as { result?: { isError?: boolean } };
    assert.notEqual(payload.result?.isError, true, `${name} should run with the identity checkout: ${JSON.stringify(payload)}`);
  }
  await f.daemon.close();
});

test("S20: worker serve resolves its token-bound run cwd on each call", async (t) => {
  const f = fixture(true);
  commitInit(f.project.root);
  const sibling = join(tempDir("maestro-worker-cwd-"), "worker");
  f.project.store.insertRun({
    id: "cwd-worker", role: "qa", requested_tier: "sonnet", label: "worker", tags: {},
    brief_path: join(f.project.root, "brief.md"), checkout: f.project.root, cwd: sibling,
    timeout_s: 60, created_at: Date.now(), status: "running",
  });
  const token = f.token("worker", "worker", ["signoff"]);
  t.after(async () => {
    try { await stopServe(f.project.ctx({ self: [process.execPath, MAIN_FILE] }), { cwd: sibling }); } catch { /* no server if setup failed */ }
    await f.daemon.close();
  });
  const initialized = await f.post("initialize", token, { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const sid = initialized.headers.get("mcp-session-id"); assert.ok(sid);
  const listed = await f.post("tools/list", token, {}, sid);
  const tools = (await listed.json() as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? [];
  assert.ok(tools.some(tool => tool.name === "inbox"));
  assert.ok(tools.some(tool => tool.name === "serve"), "signoff-scoped worker has serve");
  assert.ok(tools.every(tool => !["create_worktree", "remove_worktree"].includes(tool.name)));
  const before = await f.post("tools/call", token, { name: "serve", arguments: {} }, sid);
  assert.equal(before.status, 200);
  const missing = await before.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  assert.equal(missing.result?.isError, true);
  assert.match(missing.result?.content?.[0]?.text ?? "", /worker run cwd is unavailable/);
  assert.ok((missing.result?.content?.[0]?.text ?? "").includes(sibling));
  execFileSync("git", ["-C", f.project.root, "worktree", "add", "-q", sibling, "-b", "worker-cwd"]);
  const after = await f.post("tools/call", token, { name: "serve", arguments: {} }, sid);
  assert.equal(after.status, 200);
  const result = await after.json() as { result?: { isError?: boolean; structuredContent?: { url?: string } } };
  assert.notEqual(result.result?.isError, true);
  assert.match(result.result?.structuredContent?.url ?? "", /^http:\/\/127\.0\.0\.1:/);
  const record = recordPath(f.project.root, "worker-cwd");
  assert.equal(existsSync(record), true, "serve selected the run's worktree branch");
  assert.equal(JSON.parse(readFileSync(record, "utf8")).root, sibling);
});

test("queue worker cwd reaches handler for a sibling, but not another project", async t => {
  const f = fixture();
  const outside = makeProject();
  t.after(async () => { await f.daemon.close(); outside.store.close(); });
  commitInit(f.project.root);
  const sibling = join(tempDir("maestro-queue-sibling-"), "worker");
  execFileSync("git", ["-C", f.project.root, "worktree", "add", "-q", sibling, "-b", "queue-sibling"]);
  f.project.store.insertRun({
    id: "cwd-worker", role: "merge-queue", requested_tier: "sonnet", label: "queue", tags: {},
    brief_path: join(f.project.root, "brief.md"), checkout: f.project.root, cwd: f.project.root,
    timeout_s: 60, created_at: Date.now(), status: "running",
  });
  const token = f.token("worker", "worker", ["queue"]);
  const init = await f.post("initialize", token, { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const sid = init.headers.get("mcp-session-id"); assert.ok(sid);
  const call = async (name: string, cwd: string) => f.post("tools/call", token,
    { name, arguments: name === "dispatch" ? { role: "explorer", brief: "handler gate", cwd } : { cwd } }, sid);
  const siblingResponse = await call("dispatch", sibling);
  assert.equal(siblingResponse.status, 200, "same-project sibling reaches the worker handler");
  assert.match(await siblingResponse.text(), /queue dispatch may only start qa or reviewer|stale_queue_run/);
  const outsideResponse = await call("dispatch", outside.root);
  assert.equal(outsideResponse.status, 403);
  assert.match(await outsideResponse.text(), /scope violation/);
  const ordinaryResponse = await call("inbox", sibling);
  assert.equal(ordinaryResponse.status, 403, "ordinary worker tools remain bound to their own checkout");
});
