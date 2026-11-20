import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { commitInit, makeProject } from "../helpers/project.ts";
import { gatePath, gateRepo } from "../helpers/gate.ts";

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "mcp-entry.ts");
class Client {
  child: ChildProcessWithoutNullStreams; n = 0; pending = new Map<number, (v: any) => void>();
  constructor(p: { root: string; env: Record<string, string> }) { this.child = spawn(process.execPath, [ENTRY, p.root], { cwd: p.root, env: { ...process.env, MCP_TEST_ENV: JSON.stringify({ ...p.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }) } }); let b = ""; this.child.stdout.on("data", d => { b += d; for (let i; (i = b.indexOf("\n")) >= 0;) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); this.pending.get(m.id)?.(m); } }); }
  req(method: string, params: unknown) { const id = ++this.n; return new Promise<any>(r => { this.pending.set(id, r); this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); }); }
  async init() { await this.req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } }); this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); }
  call(name: string, args: unknown) { return this.req("tools/call", { name, arguments: args }); }
  close() { return new Promise<void>(r => { this.child.once("exit", () => r()); this.child.stdin.end(); }); }
}
const doc = `# Demo\n**Status:** Draft\n\n## Problem\nP\n## Who it serves\nU\n## Outcomes\nO\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F9 | Demo | E1 | U | | |\n## Out of scope\nN\n## Risks and open questions\nR\n### F9. Demo\n- Given x When y Then z\n`;
test("feature MCP tools round-trip and FeatureError is a tool error", async () => {
  const p = makeProject(); mkdirSync(join(p.root, ".maestro/docs/prd"), { recursive: true }); writeFileSync(join(p.root, ".maestro/docs/prd/2026-10-20-demo.md"), doc); mkdirSync(join(p.root, ".maestro/docs/features/demo/F9-demo"), { recursive: true }); writeFileSync(join(p.root, ".maestro/docs/features/demo/F9-demo/qa-plan.md"), "# QA\n**Status:** Draft\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Works | F9 | automated | n | test |\n## Risk areas\nNone\n"); commitInit(p.root);
  const c = new Client({ root: p.root, env: p.ctx().env });
  try { await c.init();
    for (const [tool, args] of [["feature_resolve", { ref: "F9" }], ["feature_stage", { ref: "F9" }], ["feature_check", { target: ".maestro/docs/prd/2026-10-20-demo.md" }], ["feature_new", { type: "architecture", ref: "F9" }], ["feature_approve", { path: ".maestro/docs/prd/2026-10-20-demo.md" }], ["feature_signoff", { ref: "F9" }]] as const) {
      const result = await c.call(tool, args); assert.equal(result.result.isError, undefined, tool);
    }
    const uxStart = await c.call("feature_ux_start", { ref: "F9" });
    assert.equal(uxStart.result.isError, undefined);
    const started = uxStart.result.structuredContent;
    assert.equal(started.feature.key, "demo/F9-demo");
    assert.equal(started.stage, "ux");
    assert.equal(started.created, true);
    assert.equal(new Date(started.startedAt).toISOString(), started.startedAt);
    const repeat = await c.call("feature_ux_start", { ref: "F9" });
    assert.equal(repeat.result.structuredContent.created, false);
    assert.equal(repeat.result.structuredContent.startedAt, started.startedAt);
    assert.deepEqual(p.store.gateEvents.forGate("demo/F9-demo", "ux", ".maestro/docs/features/demo/F9-demo/ux.md").map((row) => row.type), ["gate_start"]);
    const brokenPath = ".maestro/docs/prd/2026-10-20-broken.md";
    writeFileSync(join(p.root, brokenPath), "# Broken\n");
    const broken = await c.call("feature_check", { target: brokenPath });
    assert.equal(broken.result.isError, undefined);
    assert.ok(broken.result.structuredContent.findings.length > 0);
    assert.deepEqual(Object.keys(broken.result.structuredContent), ["findings"]);
    const bad = await c.call("feature_resolve", { ref: "F88" }); assert.equal(bad.result.isError, true);
  } finally { await c.close(); p.store.close(); }
});

test("gate MCP tools preserve typed refusals", async () => {
  const p = gateRepo();
  const c = new Client(p);
  try {
    await c.init();
    const gate = await c.call("feature_gate", { path: gatePath });
    assert.equal(gate.result.isError, true);
    assert.equal(gate.result.structuredContent.error.code, "missing_author_run");
    assert.equal(gate.result.structuredContent.error.path, gatePath);
    assert.match(gate.result.structuredContent.error.message, /author run/i);
    const verdict = await c.call("feature_gate_verdict", { path: gatePath, verdict: "approve", reason: "Reviewed" });
    assert.equal(verdict.result.isError, true);
    assert.equal(verdict.result.structuredContent.error.code, "verdict_not_eligible");
    assert.equal(verdict.result.structuredContent.error.path, gatePath);
  } finally { await c.close(); p.store.close(); }
});

test("F5 S13 feature_gate_ask records a gate start and refuses paths outside the gate docs", async () => {
  const p = gateRepo(false);
  const c = new Client(p);
  try {
    await c.init();
    for (const path of [".maestro/docs/features/demo/F2-gate/architecture.md", ".maestro/docs/features/demo/F2-gate/qa-plan.md", gatePath]) {
      const first = await c.call("feature_gate_ask", { path });
      assert.ok(first.result, "MCP server must register feature_gate_ask");
      assert.equal(first.result.isError, undefined);
      assert.equal(first.result.structuredContent.recorded, true);
      const again = await c.call("feature_gate_ask", { path });
      assert.equal(again.result.structuredContent.recorded, false);
    }
    const invalid = await c.call("feature_gate_ask", { path: "README.md" });
    assert.equal(invalid.result.isError, true);
    assert.equal(invalid.result.structuredContent.error.code, "gate_evidence");
  } finally { await c.close(); p.store.close(); }
});

test("F12 S4 MCP preserves the structured pre-opt-in ask fields without launching a reviewer", async () => {
  const p = gateRepo(false);
  execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
    env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
  });
  const config = join(p.root, ".maestro/config.yml");
  writeFileSync(config, readFileSync(config, "utf8").replace("auto_approve: []", "auto_approve: [plan]"));
  execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
  execFileSync("git", ["-C", p.root, "commit", "-qm", "enable plan gate"], {
    env: { ...p.env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" },
  });
  const c = new Client(p);
  try {
    await c.init();
    const response = await c.call("feature_gate", { path: gatePath });
    const result = response.result.structuredContent;
    assert.equal(result.action, "pre_opt_in_ask");
    assert.equal(result.entry_reason, "pre-opt-in ask");
    assert.equal(result.opted_in_at, "2030-01-01T00:00:00.000Z");
    assert.equal(new Date(result.ready_at).toISOString(), result.ready_at);
    assert.ok(result.revision_hash);
    assert.equal("critic_run_id" in result, false);
    assert.equal(p.calls.length, 0);
  } finally { await c.close(); p.store.close(); }
});
