import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { main } from "../../src/cli/main.ts";
import { loadConfig } from "../../src/config/load.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import { currentRef, FeatureError } from "../../src/feature/ref.ts";
import { deriveStage } from "../../src/feature/stage.ts";
import { featureGate, featureStage, refFor } from "../../src/feature/surface.ts";
import { approvalMessage } from "../../src/feature/stages.ts";
import { createServer } from "../../src/mcp/tools.ts";
import { noneMux } from "../../src/mux/none.ts";
import {
  type FeatureAudit, auditWorld, checkoutBase, expectedComplete, seedComplete, seedCorrupt,
} from "../helpers/audit-fixture.ts";
import { initRepo } from "../helpers/git.ts";
import { upProbe } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { gateKey, gatePath, gateRepo } from "../helpers/gate.ts";
import { openStore } from "../../src/store/sqlite.ts";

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

test("F5 S13 gate-ask CLI and MCP share an idempotent result and reject a foreign document", async () => {
  const paths = [[".maestro/docs/features/demo/F2-gate/architecture.md", "hld"],
    [".maestro/docs/features/demo/F2-gate/qa-plan.md", "qa-plan"], [gatePath, "plan"]] as const;
  for (const [path, stage] of paths) {
    const pCli = gateRepo(false);
    const pMcp = gateRepo(false);
    const sCli = await surfaces(pCli);
    const sMcp = await surfaces(pMcp);
    try {
      const cli = await sCli.cli("gate-ask", path, "--json");
      const mcp = await sMcp.mcp("feature_gate_ask", { path });
      assert.equal(cli.code, 0, cli.stderr);
      assert.deepEqual(Object.keys(mcp.structuredContent).sort(), ["feature_key", "stage", "path", "revision_hash", "recorded"].sort());
      const { recorded: cliRecorded, ...cliFields } = JSON.parse(cli.stdout);
      const { recorded: mcpRecorded, ...mcpFields } = mcp.structuredContent;
      assert.equal(cliRecorded, true);
      assert.equal(mcpRecorded, true);
      assert.deepEqual(cliFields, mcpFields);
      // A repeat through the other surface on the same fixture is a no-op that keeps the first start.
      const before = pCli.store.gateEvents.forGate(gateKey, stage, path).find((event) => event.type === "gate_start");
      assert.ok(before);
      const repeated = await sCli.mcp("feature_gate_ask", { path });
      assert.equal(repeated.structuredContent.recorded, false);
      const after = pCli.store.gateEvents.forGate(gateKey, stage, path).find((event) => event.type === "gate_start");
      assert.equal(after?.at, before.at);
    } finally {
      await sCli.close();
      await sMcp.close();
      pCli.store.close();
      pMcp.store.close();
    }
  }
  const p = gateRepo(false);
  const s = await surfaces(p);
  try {
    const invalid = await s.mcp("feature_gate_ask", { path: "README.md" });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.error.code, "gate_evidence");
  } finally { await s.close(); p.store.close(); }
});

test("F5 S11-S12 unlisted direct approval records human-path when the optional store opens, and survives open failure", async () => {
  const p = gateRepo(false);
  try {
    const ask = await import("../../src/feature/surface.ts");
    assert.equal(typeof ask.featureGateAsk, "function", "surface must export featureGateAsk");
    const docs = [[".maestro/docs/features/demo/F2-gate/architecture.md", "hld"],
      [".maestro/docs/features/demo/F2-gate/qa-plan.md", "qa-plan"], [gatePath, "plan"]] as const;
    for (const [path, stage] of docs) {
      const started = await ask.featureGateAsk({ store: p.store, env: p.env }, p.root, path);
      assert.equal(started.recorded, true);
      const fixedNow = Date.parse("2031-04-05T06:08:09Z");
      const result = await (await import("../../src/feature/surface.ts")).featureApprove(p.root, p.env, path, ["dev"], undefined, () => fixedNow);
      assert.ok(result.commit);
      const wait = p.store.gateEvents.forGate(gateKey, stage, path).find((event) => event.type === "gate_wait");
      assert.equal(wait?.at, fixedNow, "gate_wait.at must use featureApprove's injected clock");
    }
    const { featureAudit } = await import("../../src/feature/audit.ts");
    const audit = featureAudit(p.store, p.ref);
    assert.deepEqual(audit?.gates, []);
    assert.deepEqual(audit?.waits?.map((wait) => wait.stage), docs.map(([, stage]) => stage));
    assert.equal(p.store.gateEvents.forGate(gateKey, "plan", gatePath).some((event) => event.type === "human_verdict"), false);
    for (const wait of audit?.waits ?? []) {
      const start = p.store.gateEvents.forGate(gateKey, wait.stage, wait.path).find((event) => event.type === "gate_start")!;
      const approvalSeconds = Number(execFileSync("git", ["-C", p.root, "show", "-s", "--format=%ct", wait.approval_commit], { encoding: "utf8" }).trim());
      assert.equal(wait.cohort, "human-path");
      assert.equal(wait.ready_at, new Date(start.at).toISOString());
      assert.equal(wait.ready_source, "gate_start");
      assert.equal(wait.approval_at, new Date(approvalSeconds * 1000).toISOString());
      assert.equal(wait.wait_ms, approvalSeconds * 1000 - start.at);
    }
    assert.deepEqual(audit, { feature_key: gateKey, gates: [], waits: audit?.waits });
  } finally { p.store.close(); }
});

test("F5 S12 unlisted approval succeeds when optional event-store open fails", async () => {
  const p = gateRepo(false);
  const database = join(p.root, ".maestro", "maestro.db");
  const backup = join(p.root, ".maestro", "maestro.db.backup");
  let closed = false;
  let reopened: ReturnType<typeof openStore> | undefined;
  try {
    const surface = await import("../../src/feature/surface.ts");
    assert.equal(typeof surface.featureGateAsk, "function", "surface must export featureGateAsk");
    await surface.featureGateAsk({ store: p.store, env: p.env }, p.root, gatePath);
    p.store.close();
    closed = true;
    renameSync(database, backup);
    mkdirSync(database);
    const result = await surface.featureApprove(p.root, p.env, gatePath, ["dev"]);
    assert.ok(result.commit);
    assert.equal(result.type, "plan");
    assert.equal(result.key, gateKey);
    assert.equal("error" in result, false);
    assert.equal("stage" in result, false);
    rmSync(database, { recursive: true, force: true });
    renameSync(backup, database);
    reopened = openStore(database);
    const { featureAudit } = await import("../../src/feature/audit.ts");
    assert.equal(featureAudit(reopened, p.ref)?.waits, undefined);
    const retry = await surface.featureApprove(p.root, p.env, gatePath, ["dev"]);
    assert.deepEqual(retry, result);
    assert.equal(featureAudit(reopened, p.ref)?.waits?.[0]?.cohort, "human-path");
  } finally {
    if (!closed) p.store.close();
    reopened?.close();
  }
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

function withoutAudit<T extends object>(report: T): Omit<T, "audit"> {
  const copy = { ...report } as T & { audit?: unknown };
  delete copy.audit;
  return copy;
}

test("F6 audit S1 a canonical feature cwd resolves through refFor and feature stage includes its audit", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const resolved = await refFor(world.alpha.cwd, world.env);
    assert.equal(resolved.key, world.alpha.ref.key);
    assert.equal(resolved.branch, world.alpha.ref.branch);
    const report = await featureStage(world.alpha.cwd, world.env) as { ref: { key: string }; audit?: FeatureAudit };
    assert.equal(report.ref.key, world.alpha.ref.key);
    assert.equal(Object.hasOwn(report, "audit"), true, "feature stage must append audit for a canonical feature cwd with F2 records");
    assert.equal(Object.keys(report).at(-1), "audit");
    assert.deepEqual(report.audit, expectedComplete(world.alpha));
  } finally { world.close(); }
});

test("F6 audit S1 a plain repository cwd keeps the existing not_found resolution and adds no audit", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    await assert.rejects(() => featureStage(world.plain, world.env), (error: unknown) => {
      assert.ok(error instanceof FeatureError);
      assert.equal(error.code, "not_found");
      assert.match(error.message, /not in a PRD or feature worktree/);
      return true;
    });
  } finally { world.close(); }
});

test("F6 audit S1 S3 a PRD ref in a fresh repository without config.yml stays the discover report, opens no store, and emits no audit", async () => {
  const root = tempDir("maestro-audit-prd-");
  initRepo(root);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  execFileSync("git", ["-C", root, "checkout", "-qb", "prd/fresh-idea"]);
  const env = { PATH: process.env.PATH ?? "", HOME: root, MAESTRO_HOME: root };
  const today = "2026-11-17";
  const report = await featureStage(root, env, undefined, today);
  const ref = currentRef(root, "prd/fresh-idea", today);
  assert.ok(ref);
  const base = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal(report.stage, "discover");
  assert.equal(report.track, "prd");
  assert.equal(Object.hasOwn(report, "audit"), false);
  assert.equal(JSON.stringify(report).includes('"audit"'), false);
  assert.equal(JSON.stringify(report), JSON.stringify(deriveStage(root, ref, base, env)));
  assert.equal(existsSync(join(root, ".maestro", "maestro.db")), false);
  assert.equal(existsSync(join(root, ".maestro", "config.yml")), false);
});

test("F6 audit S1 S3 a feature ref without config.yml includes reportable stored events", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    // Remove config only from the feature worktree; the checkout store still holds reportable events.
    const config = join(world.alpha.cwd, ".maestro", "config.yml");
    assert.equal(existsSync(config), true);
    rmSync(config);
    assert.equal(existsSync(config), false);
    const ref = await refFor(world.alpha.cwd, world.env);
    const report = await featureStage(world.alpha.cwd, world.env);
    const baseline = deriveStage(world.alpha.cwd, ref, checkoutBase(world.alpha.cwd, world.env), world.env);
    assert.equal(report.ref.key, world.alpha.ref.key);
    assert.equal(Object.hasOwn(report, "audit"), true);
    assert.equal(Object.keys(report).at(-1), "audit");
    assert.deepEqual(report, { ...baseline, audit: expectedComplete(world.alpha) });
    assert.equal(existsSync(join(world.root, ".maestro", "maestro.db")), true);
  } finally { world.close(); }
});

test("F6 audit S1 S3 feature stage without config.yml returns the original report when the shared store is missing", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const ref = await refFor(world.alpha.cwd, world.env);
    const baseline = deriveStage(world.alpha.cwd, ref, checkoutBase(world.alpha.cwd, world.env), world.env);
    const config = join(world.alpha.cwd, ".maestro", "config.yml");
    const storePath = join(world.root, ".maestro", "maestro.db");
    assert.equal(existsSync(config), true);
    rmSync(config);
    rmSync(storePath);
    assert.equal(existsSync(storePath), false);

    const report = await featureStage(world.alpha.cwd, world.env);

    assert.deepEqual(report, baseline);
    assert.equal(Object.hasOwn(report, "audit"), false);
    assert.equal(existsSync(storePath), false, "the no-config fallback must not open or recreate the missing shared store");
  } finally { world.close(); }
});

test("feature stage keeps UX gate events active without config.yml", async () => {
  const world = auditWorld();
  try {
    const folder = world.alpha.ref.folder!;
    const architecturePath = join(folder, "architecture.md");
    const uxPath = join(folder, "ux.md");
    const mockupsPath = join(folder, "mockups");
    mkdirSync(join(world.alpha.cwd, folder), { recursive: true });
    mkdirSync(join(world.alpha.cwd, mockupsPath), { recursive: true });
    writeFileSync(join(world.alpha.cwd, architecturePath), "# Architecture\n**Status:** Approved\n**User-visible:** yes\n\n## Decisions\nUse UX review.\n");
    writeFileSync(join(world.alpha.cwd, uxPath), "# UX\n**Status:** Approved\n\n## Flows\nReview the mockup.\n");
    writeFileSync(join(world.alpha.cwd, mockupsPath, "screen.html"), "<p>Current mockup</p>");
    for (const [path, type] of [[architecturePath, "architecture"], [uxPath, "ux"]] as const) {
      execFileSync("git", ["-C", world.alpha.cwd, "add", "--", path, path === uxPath ? join(folder, "mockups") : path]);
      execFileSync("git", ["-C", world.alpha.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", approvalMessage(type, world.alpha.ref.key)]);
    }
    world.store.gateEvents.appendOnce({ key: world.alpha.ref.key, stage: "ux", path: uxPath, version: 1,
      type: "gate_start", unique_key: "gate_start", at: 1, revision_hash: null, data: {} });
    rmSync(join(world.alpha.cwd, ".maestro", "config.yml"));

    const report = await featureStage(world.alpha.cwd, world.env);

    assert.equal(report.stage, "ux");
    assert.equal(report.reason, "UX gate started but approval is incomplete");
  } finally { world.close(); }
});

test("F6 audit S2 feature stage appends the complete audit as the last field", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const ref = await refFor(world.alpha.cwd, world.env);
    const report = await featureStage(world.alpha.cwd, world.env) as ReturnType<typeof deriveStage> & { audit?: FeatureAudit };
    const baseline = deriveStage(world.alpha.cwd, ref, checkoutBase(world.alpha.cwd, world.env), world.env);
    assert.equal(Object.keys(report).at(-1), "audit", "audit must be the last stage field");
    assert.deepEqual(withoutAudit(report), baseline);
    assert.deepEqual(report.audit, expectedComplete(world.alpha));
  } finally { world.close(); }
});

test("F6 audit S3 a feature stage with no reportable records is byte-for-byte the existing envelope", async () => {
  const world = auditWorld();
  try {
    const ref = await refFor(world.alpha.cwd, world.env);
    const report = await featureStage(world.alpha.cwd, world.env);
    const baseline = deriveStage(world.alpha.cwd, ref, checkoutBase(world.alpha.cwd, world.env), world.env);
    assert.equal(Object.hasOwn(report, "audit"), false);
    assert.equal(JSON.stringify(report).includes('"audit"'), false);
    assert.equal(JSON.stringify(report), JSON.stringify(baseline));
  } finally { world.close(); }
});

test("F6 audit S8 CLI and MCP feature stage return the same enriched audit and preserve the envelope", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const today = new Date().toISOString().slice(0, 10);
    const direct = await featureStage(world.alpha.cwd, world.env, undefined, today) as ReturnType<typeof deriveStage> & { audit?: FeatureAudit };
    let stdout = "", stderr = "";
    const stream = (save: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { save(chunk.toString()); done(); } });
    const code = await main(["feature", "stage"], {
      cwd: world.alpha.cwd, env: world.env, stdout: stream((value) => { stdout += value; }), stderr: stream((value) => { stderr += value; }),
    });
    assert.equal(code, 0, stderr);
    const cli = JSON.parse(stdout) as { audit?: FeatureAudit };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer(() => world.ctx(), world.alpha.cwd, world.env);
    const pending = new Map<number, (message: { id?: number; result?: { structuredContent?: FeatureAudit & Record<string, unknown>; isError?: boolean } }) => void>();
    clientTransport.onmessage = (message) => {
      if (message && typeof message === "object" && "id" in message) pending.get(Number(message.id))?.(message as { id?: number; result?: { structuredContent?: FeatureAudit & Record<string, unknown> } });
    };
    await server.connect(serverTransport);
    await clientTransport.start();
    let id = 0;
    const request = (method: string, params: unknown) => new Promise<{ result?: { structuredContent?: { audit?: FeatureAudit } & Record<string, unknown>; isError?: boolean } }>((resolve) => {
      const next = ++id;
      pending.set(next, resolve);
      void clientTransport.send({ jsonrpc: "2.0", id: next, method, params });
    });
    assert.ok((await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result);
    await clientTransport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const mcp = (await request("tools/call", { name: "feature_stage", arguments: {} })).result;
    assert.equal(mcp?.isError, undefined);
    assert.deepEqual(cli, direct);
    assert.deepEqual(mcp?.structuredContent, direct);
    assert.equal(Object.keys(direct).at(-1), "audit");
    assert.deepEqual(direct.audit, expectedComplete(world.alpha));
    assert.deepEqual(withoutAudit(direct), withoutAudit(cli));
    await clientTransport.close();
  } finally { world.close(); }
});

test("F6 audit store failure: feature stage surfaces an unsupported event version instead of a partial audit", async () => {
  const world = auditWorld();
  try {
    seedCorrupt(world);
    await assert.rejects(
      () => featureStage(world.alpha.cwd, world.env),
      /unsupported gate event version/,
      "feature stage must surface the audit store failure",
    );
  } finally { world.close(); }
});
