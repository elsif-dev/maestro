import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createDaemon } from "../../src/mcp/daemon.ts";
import { mintToken } from "../../src/inbox/tokens.ts";
import { controllerRecipient } from "../../src/inbox/inbox.ts";
import { runLeaseHook } from "../../src/lease/hook.ts";
import { runInboxPending } from "../../src/inbox/nudge-cli.ts";
import { CONFIG, makeProject, type Project } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

const now = 1_000;
const clock = { now: () => now, sleep: async (_ms: number) => {} };
const config = CONFIG.replace("roles:\n", "workflow:\n  test_command: npm test\n  lease_hook: deny\nroles:\n");

function fixture() {
  const a = makeProject(config);
  const b = makeProject(config);
  const stateDir = tempDir("maestro-hook-state-");
  const loaded: string[] = [];
  const daemon = createDaemon({
    env: { HOME: stateDir, XDG_STATE_HOME: stateDir },
    stateDir, build: "test", clock,
    loadCtx: checkout => {
      loaded.push(checkout);
      if (checkout === a.root) return a.ctx();
      if (checkout === b.root) return b.ctx();
      throw new Error(`unexpected checkout ${checkout}`);
    },
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    daemon.handle(new Request(`http://127.0.0.1${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    }));
  const note = (project: Project, id: string) => {
    project.store.insertMessage({
      id, kind: "note", run_scope: id, sender: id, recipient: controllerRecipient(project.root),
      body: `private ${id}`, created_at: now - 100,
    }, [controllerRecipient(project.root)]);
  };
  return { a, b, daemon, loaded, post, note };
}

test("S18: token from A with checkout B is 401 and never downgraded to local trust", async () => {
  const f = fixture();
  const token = (mintToken as (...args: unknown[]) => string)(f.a.store, "a-controller", now, [],
    { checkout: f.a.root, kind: "controller", scope: "project" });
  const response = await f.post("/hooks/lease", { cwd: f.b.root, tool_name: "Bash", tool_input: { command: "npm test" } },
    { authorization: `Bearer ${token}`, "x-maestro-checkout": f.b.root });
  assert.equal(response.status, 401);
  assert.doesNotMatch(await response.text(), /hookSpecificOutput/, "a mismatch must not return a local-trust hook result");
  await f.daemon.close();
});

test("malformed or duplicated hook credentials never fall through to local trust", async () => {
  const f = fixture();
  const body = { cwd: f.a.root, tool_name: "Read", tool_input: {} };
  try {
    for (const headers of [
      { authorization: "Bearer , Bearer fake", "x-maestro-checkout": "" },
      { authorization: "Basic fake", "x-maestro-checkout": "" },
      { authorization: "Bearer", "x-maestro-checkout": `${f.a.root}, ${f.a.root}` },
    ]) assert.equal((await f.post("/hooks/lease", body, headers)).status, 401);

    const { port } = await f.daemon.listen(0);
    for (const duplicate of [
      { Authorization: ["Bearer", "Bearer fake"], "X-Maestro-Checkout": "" },
      { Authorization: "Bearer", "X-Maestro-Checkout": [f.a.root, f.a.root] },
    ]) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/hooks/lease", method: "POST",
          headers: { "Content-Type": "application/json", ...duplicate } }, res => {
          res.resume(); res.on("end", () => resolve(res.statusCode!));
        });
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
      assert.equal(status, 401, JSON.stringify(duplicate));
    }
  } finally { await f.daemon.close(); }
});

test("S21: lease and inbox route bodies equal existing CLI output, including empty 2xx", async () => {
  const f = fixture();
  const leasePayload = { cwd: f.a.root, tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "tool-1" };
  const expectedLease = runLeaseHook({
    payload: leasePayload, cwd: f.a.root, env: {}, strategy: "deny",
    configured: [{ kind: "test", command: "npm test" }], bootId: "test-boot", ancestors: [],
    procStart: () => null, appendEvent: () => {}, scriptPath: "/maestro/bin.ts", now: () => now,
  }).stdout;
  assert.ok(expectedLease.includes("hookSpecificOutput"), "fixture must exercise a nonempty lease response");
  const leaseResponse = await f.post("/hooks/lease", leasePayload);
  assert.equal(leaseResponse.status, 200);
  assert.deepEqual(await leaseResponse.json(), JSON.parse(expectedLease));

  const emptyResponse = await f.post("/hooks/lease", { cwd: f.a.root, tool_name: "Read", tool_input: {} });
  assert.ok(emptyResponse.ok);
  assert.equal(await emptyResponse.text(), "");

  f.note(f.a, "note-a");
  const expectedProject = makeProject(config);
  expectedProject.store.insertMessage({
    id: "note-a", kind: "note", run_scope: "note-a", sender: "note-a", recipient: controllerRecipient(f.a.root),
    body: "private note-a", created_at: now - 100,
  }, [controllerRecipient(f.a.root)]);
  const inboxPayload = { cwd: f.a.root };
  const chunks: string[] = [];
  await runInboxPending(["--event", "PostToolUse", "--controller"], {
    cwd: f.a.root, env: {}, now: () => now,
    stdin: (async function* () { yield JSON.stringify(inboxPayload); })(),
    stdout: { write: value => { chunks.push(value); } },
    openStore: () => expectedProject.store,
  });
  assert.ok(chunks.join("").includes("hookSpecificOutput"), "fixture must exercise a nonempty inbox response");
  const inboxResponse = await f.post("/hooks/inbox-pending?event=PostToolUse", inboxPayload);
  assert.equal(inboxResponse.status, 200);
  assert.deepEqual(await inboxResponse.json(), JSON.parse(chunks.join("")));
  await f.daemon.close();
});

test("S22: unauthenticated A hooks cannot read or mark B's pending inbox state", async () => {
  const f = fixture();
  f.note(f.a, "note-a");
  f.note(f.b, "note-b");
  const bBefore = f.b.store.deliveries({ recipient: controllerRecipient(f.b.root) });
  const loadB = await f.post("/hooks/lease", { cwd: f.b.root, tool_name: "Bash", tool_input: { command: "npm test" } });
  assert.ok(loadB.ok);
  assert.ok(f.loaded.includes(f.b.root), "B must be loaded in the daemon before A's request");
  const lease = await f.post("/hooks/lease", { cwd: f.a.root, tool_name: "Bash", tool_input: { command: "npm test" } });
  assert.equal(lease.status, 200);
  const inbox = await f.post("/hooks/inbox-pending?event=PostToolUse", { cwd: f.a.root });
  assert.equal(inbox.status, 200);
  const body = await inbox.text();
  assert.match(body, /note-a/);
  assert.doesNotMatch(body, /note-b/);
  assert.ok(f.a.store.deliveries({ recipient: controllerRecipient(f.a.root) })[0]?.reminded_at !== undefined);
  assert.deepEqual(f.b.store.deliveries({ recipient: controllerRecipient(f.b.root) }), bBefore);
  await f.daemon.close();
});

test("repeat hook calls use cached checkout paths without invoking git", async () => {
  const f = fixture();
  const payload = { cwd: f.a.root, tool_name: "Bash", tool_input: { command: "npm test" } };
  try {
    assert.equal((await f.post("/hooks/lease", payload)).status, 200);
    f.note(f.a, "cached-note");
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = tempDir("maestro-no-git-");
      const lease = await f.post("/hooks/lease", payload);
      assert.equal(lease.status, 200);
      assert.equal((await lease.json() as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, "deny");
      const inbox = await f.post("/hooks/inbox-pending?event=PostToolUse", { cwd: f.a.root });
      assert.match(await inbox.text(), /cached-note/);
    } finally { process.env.PATH = originalPath; }
  } finally { await f.daemon.close(); }
});

test("invalid hook requests return 400 without loading a project or creating state", async () => {
  const f = fixture();
  try {
    const malformed = await f.daemon.handle(new Request("http://127.0.0.1/hooks/lease", {
      method: "POST", body: "{not json", headers: { "content-type": "application/json" },
    }));
    assert.equal(malformed.status, 400);
    assert.equal((await f.post("/hooks/inbox-pending?event=Wrong", { cwd: f.a.root })).status, 400);
    assert.equal((await f.post("/hooks/lease", { cwd: "relative/path" })).status, 400);
    assert.equal((await f.post("/hooks/lease", { cwd: `${f.a.root}/missing` })).status, 400);
    assert.deepEqual(f.loaded, []);
    assert.deepEqual(f.a.store.deliveries({ recipient: controllerRecipient(f.a.root) }), []);
  } finally { await f.daemon.close(); }
});

test("oversized MCP and hook request bodies return 413 before loading a project", async () => {
  const f = fixture();
  try {
    const body = JSON.stringify({ cwd: f.a.root, padding: "x".repeat(1024 * 1024) });
    for (const path of ["/mcp", "/hooks/lease", "/hooks/inbox-pending?event=PostToolUse"]) {
      const response = await f.daemon.handle(new Request(`http://127.0.0.1${path}`, {
        method: "POST", body, headers: { "content-type": "application/json" },
      }));
      assert.equal(response.status, 413, path);
    }
    assert.deepEqual(f.loaded, []);
  } finally { await f.daemon.close(); }
});

test("the listening HTTP route rejects an oversized hook body", async () => {
  const f = fixture();
  try {
    const { port } = await f.daemon.listen(0);
    const response = await fetch(`http://127.0.0.1:${port}/hooks/lease`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: f.a.root, padding: "x".repeat(1024 * 1024) }),
    });
    assert.equal(response.status, 413);
    assert.deepEqual(f.loaded, []);
  } finally { await f.daemon.close(); }
});

test("empty plugin credentials use local hook trust, while partial credentials fail closed", async () => {
  const f = fixture();
  try {
    const payload = { cwd: f.a.root, tool_name: "Read", tool_input: {} };
    const empty = { authorization: "Bearer ", "x-maestro-checkout": "" };
    assert.equal((await f.post("/hooks/lease", payload, empty)).status, 200);
    assert.deepEqual(f.loaded, [f.a.root]);
    assert.equal((await f.post("/hooks/lease", payload, { authorization: "Bearer token", "x-maestro-checkout": "" })).status, 401);
    assert.equal((await f.post("/hooks/lease", payload, { authorization: "Bearer ", "x-maestro-checkout": f.a.root })).status, 401);
    const mcp = await f.post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }, empty);
    assert.equal(mcp.status, 401);
  } finally { await f.daemon.close(); }
});
