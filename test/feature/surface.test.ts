import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { main } from "../../src/cli/main.ts";
import { loadConfig } from "../../src/config/load.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import { featureGate } from "../../src/feature/surface.ts";
import { createServer } from "../../src/mcp/tools.ts";
import { noneMux } from "../../src/mux/none.ts";
import { upProbe } from "../helpers/project.ts";
import { gateKey, gatePath, gateRepo } from "../helpers/gate.ts";

type P = ReturnType<typeof gateRepo>;

test("S2 S15 featureGate persists one detached reviewer dispatch in the feature checkout", async () => {
  const p = gateRepo();
  mkdirSync(join(p.root, ".maestro", "runs"), { recursive: true });
  const cfg = loadConfig(p.root, p.env);
  cfg.roles.reviewer = { ...cfg.roles.explorer!, name: "reviewer", default_tier: "sonnet", worktree: true };
  const hosts: string[] = [];
  const ctx: Ctx = { cfg, store: p.store, probe: upProbe, now: Date.now, env: p.env,
    self: [process.execPath, "fake-entry.ts"],
    mux: { name: "none", capabilities: new Set(), async host(o) { hosts.push(o.runId); return { fake: true }; },
      async alive() { return true; }, async close() { return "gone"; }, async label() {} } };

  const first = await featureGate(ctx, p.root, gatePath, p.authorId);
  assert.equal(first.action, "wait");
  if (first.action !== "wait") return;
  const run = p.store.getRun(first.critic_run_id)!;
  assert.equal(run.role, "reviewer");
  assert.equal(run.tags.reviews, p.authorId);
  assert.match(run.tags.gate_attempt, /^[0-9a-f-]{36}$/);
  assert.equal(run.cwd, p.root);
  assert.equal(run.checkout, p.root);
  assert.equal(run.worktree, undefined);
  assert.equal(run.status, "pending");
  assert.deepEqual(hosts, [run.id]);
  assert.equal(p.store.attempts(run.id).length, 1);

  const second = await featureGate(ctx, p.root, gatePath, p.authorId);
  assert.equal(second.action, "wait");
  if (second.action === "wait") assert.equal(second.critic_run_id, run.id);
  assert.deepEqual(hosts, [run.id]);
  assert.equal(p.store.listRuns({}).filter(candidate => candidate.role === "reviewer").length, 1);
});

async function surfaces(p: P) {
  const cli = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const stream = (f: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { f(chunk.toString()); done(); } });
    const code = await main(["feature", ...args], { cwd: p.root, env: p.env, stdout: stream(s => stdout += s), stderr: stream(s => stderr += s) });
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  };
  const ctx = { cfg: loadConfig(p.root), store: p.store, mux: noneMux({ runsDir: join(p.root, ".maestro", "runs"), store: p.store }),
    probe: upProbe, now: Date.now, env: p.env, self: [process.execPath, "fake-entry.ts"] };
  const server = createServer(() => ctx, p.root, p.env);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (message: any) => void>();
  client.onmessage = message => { if ("id" in message) pending.get(Number(message.id))?.(message); };
  await server.connect(transport); await client.start();
  let id = 0;
  const request = (method: string, params: unknown): Promise<any> => new Promise(resolve => {
    const next = ++id; pending.set(next, resolve);
    void client.send({ jsonrpc: "2.0", id: next, method, params });
  });
  assert.ok((await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result);
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const mcp = async (name: string, args: unknown) => (await request("tools/call", { name, arguments: args })).result;
  return { cli, mcp, close: () => client.close() };
}

test("S17 CLI and MCP return the same approved envelope from stored evidence", async () => {
  const p = gateRepo();
  const hash = (await import("../../src/feature/gate-doc.ts")).revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "round", unique_key: "round-1",
    at: 100, data: { round_number: 1, revision_hash: hash, outcome: "approve", findings: [], strongest_objection: "Delivery risk", same_runtime: false, critic_run_id: "critic-1", attempt_run_ids: ["critic-1"] } });
  const s = await surfaces(p);
  try {
    const cli = await s.cli("gate", gatePath);
    const mcp = await s.mcp("feature_gate", { path: gatePath });
    assert.equal(cli.code, 0, cli.stderr);
    assert.deepEqual(Object.keys(mcp.structuredContent).sort(), ["action", "feature_key", "path", "revision_hash", "round_count", "same_runtime", "stage", "strongest_objection"].sort());
    assert.equal(mcp.structuredContent.action, "approved");
    assert.equal(mcp.structuredContent.revision_hash, hash);
    assert.match(cli.stdout, /ACTION:\s*approved/i);
    assert.match(cli.stdout, new RegExp(hash));
    assert.match(cli.stdout, /STRONGEST OBJECTION:\s*Delivery risk/i);
  } finally { await s.close(); }
});

for (const code of ["unlisted_stage", "invalid_audit", "stale_hash", "gate_evidence"]) test(`S17 CLI and MCP agree on ${code} error fields`, async () => {
  const p = gateRepo(code !== "unlisted_stage");
  const file = join(p.root, gatePath);
  if (code === "invalid_audit") writeFileSync(file, readFileSync(file, "utf8") + "<!-- maestro:gate-audit:start -->\nbroken");
  if (code === "stale_hash") p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
    type: "round", unique_key: "round-1", at: 100, data: { round_number: 1, revision_hash: "a".repeat(64), outcome: "approve",
      findings: [], strongest_objection: "Risk", same_runtime: false, critic_run_id: "critic-1", attempt_run_ids: ["critic-1"] } });
  const s = await surfaces(p);
  try {
    const command = code === "gate_evidence" || code === "stale_hash" ? ["approve", gatePath] : ["gate", gatePath, "--author-run", p.authorId];
    const tool = code === "gate_evidence" || code === "stale_hash" ? "feature_approve" : "feature_gate";
    const args = tool === "feature_approve" ? { path: gatePath } : { path: gatePath, author_run_id: p.authorId };
    const cli = await s.cli(...command);
    const mcp = await s.mcp(tool, args);
    assert.equal(cli.code, 1);
    assert.equal(mcp.isError, true);
    assert.equal(mcp.structuredContent.error.code, code);
    assert.equal(mcp.structuredContent.error.path, gatePath);
    assert.ok((cli.stderr + cli.stdout).includes(`ERROR [${code}]`));
    if (code === "stale_hash") {
      assert.equal(mcp.structuredContent.error.verdict_revision_hash, "a".repeat(64));
      assert.match(mcp.structuredContent.error.current_revision_hash, /^[0-9a-f]{64}$/);
    }
  } finally { await s.close(); }
});
