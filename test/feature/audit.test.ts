import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { renderGateAudit } from "../../src/feature/gate-doc.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import type { Store } from "../../src/store/store.ts";
import {
  type AuditRound, type FeatureAudit, auditWorld, expectedChangesRequested, expectedComplete, expectedReversedRounds,
  seedChangesRequested, seedComplete, seedCorrupt, seedReversedRounds, seedUnreportable,
} from "../helpers/audit-fixture.ts";

const DOC = "# Plan\n**Status:** Draft\n\nKeep the rollout safe.\n";

type AuditModule = {
  featureAudit: (store: Store, ref: FeatureRef) => FeatureAudit | undefined;
};

async function loadFeatureAudit(): Promise<AuditModule> {
  try {
    const loaded = await import("../../src/feature/audit.ts") as Partial<AuditModule>;
    assert.equal(typeof loaded.featureAudit, "function", "src/feature/audit.ts must export featureAudit");
    return loaded as AuditModule;
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    const message = error instanceof Error ? error.message : String(error);
    assert.fail(`featureAudit is not implemented (${code || message})`);
  }
}

function assertNoPlaceholders(audit: FeatureAudit): void {
  const serialized = JSON.stringify(audit);
  for (const absent of ["critic_run_id", "author_run_id", "revision_hash", "author_revision", "attempt_reserved", ":null"]) {
    assert.equal(serialized.includes(absent), false, `audit must omit ${absent}`);
  }
}

test("F6 audit S2 approved, blocked, failed, human verdict, and same-runtime evidence keep the frozen fields in stored gate order", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const { featureAudit } = await loadFeatureAudit();
    const audit = featureAudit(world.store, world.alpha.ref);
    assert.deepEqual(audit, expectedComplete(world.alpha));
    assertNoPlaceholders(audit!);
  } finally { world.close(); }
});

test("F6 audit S2 a later human changes-requested verdict takes precedence over the blocked round", async () => {
  const world = auditWorld();
  try {
    seedChangesRequested(world.store, world.alpha);
    const { featureAudit } = await loadFeatureAudit();
    const audit = featureAudit(world.store, world.alpha.ref);
    assert.deepEqual(audit, expectedChangesRequested(world.alpha));
    assert.equal(audit?.gates[0]?.rounds[0]?.verdict, "blocked");
    assert.equal(audit?.gates[0]?.verdict, "changes-requested");
  } finally { world.close(); }
});

test("F6 audit S2 rounds follow stored event order rather than round number", async () => {
  const world = auditWorld();
  try {
    seedReversedRounds(world.store, world.alpha);
    const { featureAudit } = await loadFeatureAudit();
    const audit = featureAudit(world.store, world.alpha.ref);
    assert.deepEqual(audit, expectedReversedRounds(world.alpha));
    assert.deepEqual(audit?.gates[0]?.rounds.map((round) => round.round_number), [2, 1]);
  } finally { world.close(); }
});

test("F6 audit S2 an attempt reservation without a round or human verdict is not an audit", async () => {
  const world = auditWorld();
  try {
    seedUnreportable(world.store, world.alpha);
    const { featureAudit } = await loadFeatureAudit();
    assert.equal(featureAudit(world.store, world.alpha.ref), undefined);
  } finally { world.close(); }
});

test("F6 audit S3 featureAudit returns no audit when the feature has no reportable events", async () => {
  const world = auditWorld();
  try {
    const { featureAudit } = await loadFeatureAudit();
    assert.equal(featureAudit(world.store, world.alpha.ref), undefined);
    assert.equal(featureAudit(world.store, world.beta.ref), undefined);
  } finally { world.close(); }
});

function renderedRounds(rendered: string): string[] {
  return [...rendered.matchAll(/### Round (\d+) — (approved|blocked|failed)/g)].map((match) => `${match[1]}:${match[2]}`);
}

function assertSameRuntime(rendered: string, rounds: AuditRound[]): void {
  const sections = rendered.split(/### Round /).slice(1);
  assert.equal(sections.length, rounds.length);
  rounds.forEach((round, index) => {
    const section = sections[index] ?? "";
    if (round.same_runtime === true) assert.match(section, /Same runtime: yes/);
    if (round.same_runtime === false) assert.match(section, /Same runtime: no/);
    if (round.verdict === "failed") {
      assert.doesNotMatch(section, /Same runtime/);
      assert.doesNotMatch(section, /Strongest objection/);
    }
  });
}

test("F6 audit S7 structured outcomes, same-runtime evidence, and event order match renderGateAudit", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const expected = expectedComplete(world.alpha);
    for (const gate of expected.gates) {
      const events = world.store.gateEvents.forGate(world.alpha.ref.key, gate.stage, gate.path);
      const rendered = renderGateAudit(DOC, events);
      assert.deepEqual(renderedRounds(rendered), gate.rounds.map((round) => `${round.round_number}:${round.verdict}`));
      assertSameRuntime(rendered, gate.rounds);
    }
    const planEvents = world.store.gateEvents.forGate(world.alpha.ref.key, "plan", world.alpha.plan);
    assert.match(renderGateAudit(DOC, planEvents), /Author revision/);
    const { featureAudit } = await loadFeatureAudit();
    const audit = featureAudit(world.store, world.alpha.ref);
    assert.deepEqual(audit, expected);
    for (const gate of audit?.gates ?? []) {
      const rendered = renderGateAudit(DOC, world.store.gateEvents.forGate(world.alpha.ref.key, gate.stage, gate.path));
      assert.deepEqual(renderedRounds(rendered), gate.rounds.map((round) => `${round.round_number}:${round.verdict}`));
      assertSameRuntime(rendered, gate.rounds);
    }
  } finally { world.close(); }
});

test("F6 audit store failure: featureAudit rejects an unsupported event version instead of a partial audit", async () => {
  const world = auditWorld();
  try {
    seedCorrupt(world);
    const { featureAudit } = await loadFeatureAudit();
    assert.throws(() => featureAudit(world.store, world.alpha.ref), /unsupported gate event version/);
  } finally { world.close(); }
});

test("F12 S11 pre-opt-in audit is a flat branch with separate source and path reason", () => {
  const hash = "f".repeat(64);
  const event = { key: "demo/F12", stage: "plan", path: ".maestro/docs/features/demo/F12/plan.md", version: 1,
    type: "human_verdict", unique_key: "human-1", at: 12, revision_hash: hash,
    data: { verdict: "approve", source: "pre-opt-in ask", path_reason: "pre-opt-in ask", reason: "Reviewed rollback.",
      revision_hash: hash, ready_at: "2026-11-10T18:42:00.000Z", opted_in_at: "2026-11-13T16:10:00.000Z" } };
  const rendered = renderGateAudit(`${DOC}\n`, [event]);
  assert.match(rendered, /Human verdict: approve · source: pre-opt-in ask/);
  assert.match(rendered, /Path reason: pre-opt-in ask/);
  assert.match(rendered, /Person's reason: “Reviewed rollback\.”/);
  assert.match(rendered, new RegExp(`Revision hash: ${hash}`));
  assert.match(rendered, /Ready at: 2026-11-10T18:42:00\.000Z/);
  assert.match(rendered, /Opted in at: 2026-11-13T16:10:00\.000Z/);
  assert.match(rendered, /Critic rounds: none/);
  assert.doesNotMatch(rendered, /### Human verdict/);
});

test("F5 S5-S7 audit projects only each gate's latest valid wait and leaves gate records and Markdown unchanged", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const stage = "plan";
    const path = world.alpha.plan;
    const key = world.alpha.ref.key;
    const { featureAudit } = await loadFeatureAudit();
    const before = featureAudit(world.store, world.alpha.ref)!;
    const beforeMarkdown = before.gates.map((gate) => renderGateAudit(DOC, world.store.gateEvents.forGate(key, gate.stage, gate.path)));
    const addWait = (suffix: string, wait_ms: number) => world.store.gateEvents.appendOnce({ key, stage, path,
      version: 1, type: "gate_wait", unique_key: `gate-wait-${suffix}`, at: 200 + wait_ms,
      data: { revision_hash: suffix, cohort: "human-path", ready_at: new Date(100).toISOString(),
        ready_source: "gate_start", approval_commit: `commit-${suffix}`, approval_at: new Date(200).toISOString(), wait_ms } });
    addWait("old", 100);
    addWait("new", 250);
    const audit = featureAudit(world.store, world.alpha.ref);
    assert.deepEqual(audit?.gates, before.gates, "gate audit projection must remain identical after wait rows are appended");
    for (const gate of audit?.gates ?? []) assert.equal(Object.hasOwn(gate, "wait"), false, "waits are top-level, never per gate");
    assert.deepEqual(audit?.gates.map((gate) => renderGateAudit(DOC, world.store.gateEvents.forGate(key, gate.stage, gate.path))), beforeMarkdown,
      "F6 Markdown must remain identical after wait rows are appended");
    assert.equal(audit?.waits?.length, 1);
    assert.equal(audit?.waits?.[0]?.revision_hash, "new");
    assert.equal(audit?.waits?.[0]?.wait_ms, 250);
    assert.ok(audit?.gates);
    const noWaits = featureAudit(world.store, world.beta.ref);
    assert.equal(noWaits, undefined);
    assert.equal(Object.hasOwn(audit!, "wait"), false);
  } finally { world.close(); }
});

test("F5 S6 isFeatureAudit accepts a legacy snapshot without waits", async () => {
  const { isFeatureAudit } = await import("../../src/feature/gate-audit-events.ts");
  assert.equal(isFeatureAudit({ feature_key: "demo/F1", gates: [] }), true);
});

test("F5 S6 isFeatureAudit accepts a well-formed top-level waits array", async () => {
  const { isFeatureAudit } = await import("../../src/feature/gate-audit-events.ts");
  assert.equal(isFeatureAudit({ feature_key: "demo/F1", gates: [], waits: [{
    stage: "plan", path: ".maestro/docs/features/demo/F1-example/plan.md", revision_hash: "e".repeat(64), cohort: "human-path",
    ready_at: "2031-04-05T06:00:00.000Z", ready_source: "gate_start", approval_commit: "abc123",
    approval_at: "2031-04-05T06:07:08.000Z", wait_ms: 428000,
  }] }), true);
});

test("F5 S6 isFeatureAudit rejects a malformed waits value", async () => {
  const { isFeatureAudit } = await import("../../src/feature/gate-audit-events.ts");
  assert.equal(isFeatureAudit({ feature_key: "demo/F1", gates: [], waits: null }), false);
});

test("F5 S6 unlisted wait-only gate returns an audit with empty gates and one typed wait", async () => {
  const world = auditWorld();
  try {
    const path = world.alpha.plan;
    const key = world.alpha.ref.key;
    const data = { revision_hash: "d".repeat(64), cohort: "human-path", ready_at: new Date(100).toISOString(),
      ready_source: "gate_start", approval_commit: "approval-sha", approval_at: new Date(350).toISOString(), wait_ms: 250 };
    world.store.gateEvents.appendOnce({ key, stage: "plan", path, version: 1, type: "gate_wait", unique_key: "gate-wait-unlisted", at: 350, data });
    const { featureAudit } = await loadFeatureAudit();
    assert.deepEqual(featureAudit(world.store, world.alpha.ref), { feature_key: key, gates: [], waits: [{ stage: "plan", path, ...data }] });
  } finally { world.close(); }
});

test("F5 S6 a recordGateWait row projects stage and path from the gate identity", async () => {
  const world = auditWorld();
  try {
    const stage = "plan" as const;
    const path = world.alpha.plan;
    const hash = "e".repeat(64);
    const commit = execFileSync("git", ["-C", world.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const approvalAt = Number(execFileSync("git", ["-C", world.root, "show", "-s", "--format=%ct", commit], { encoding: "utf8" }).trim()) * 1000;
    world.store.gateEvents.appendOnce({ key: world.alpha.ref.key, stage, path, version: 1, type: "gate_start",
      unique_key: `gate-start-${hash}`, at: 100, data: { revision_hash: hash } });
    const { recordGateWait } = await import("../../src/feature/gate-wait.ts");
    recordGateWait({ root: world.root, env: world.env, ref: world.alpha.ref, stage, path,
      events: world.store.gateEvents, hash, commit, now: () => 200 });
    const { featureAudit } = await loadFeatureAudit();
    assert.deepEqual(featureAudit(world.store, world.alpha.ref), {
      feature_key: world.alpha.ref.key,
      gates: [],
      waits: [{
        stage, path, revision_hash: hash, cohort: "human-path", ready_at: new Date(100).toISOString(),
        ready_source: "gate_start", approval_commit: commit, approval_at: new Date(approvalAt).toISOString(),
        wait_ms: approvalAt - 100,
      }],
    });
  } finally { world.close(); }
});

for (const [label, data] of [["missing", {}], ["unknown", { outcome: "surprise" }]] as const) {
  test(`F6 audit rejects a round with ${label} outcome instead of approving it`, async () => {
    const world = auditWorld();
    try {
      world.store.gateEvents.appendOnce({ key: world.alpha.ref.key, stage: "plan", path: world.alpha.plan,
        version: 1, type: "round", unique_key: `invalid-${label}`, at: 100, data });
      const { featureAudit } = await loadFeatureAudit();
      assert.throws(() => featureAudit(world.store, world.alpha.ref), /unsupported gate round outcome/);
    } finally { world.close(); }
  });
}
