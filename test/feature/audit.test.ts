import assert from "node:assert/strict";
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
