import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/config/load.ts";
import { renderGateAudit, revisionHash } from "../../src/feature/gate-doc.ts";
import { setStatus } from "../../src/feature/doc.ts";
import { approval, blocking, blockingReasons, gateDoc, gateFixtures, gateKey, gatePath, gateRepo } from "../helpers/gate.ts";

type P = ReturnType<typeof gateRepo>;
async function step(p: P, authorRunId: string | undefined = p.authorId) {
  const { stepFeatureGate } = await import("../../src/feature/gate.ts");
  return stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId, config: loadConfig(p.root),
    store: p.store, dispatch: p.dispatch, now: () => Date.now(), env: p.env });
}
const events = (p: P) => p.store.gateEvents.forGate(gateKey, "plan", gatePath);

function preOptInRepo() {
  const p = gateRepo(false);
  execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
    env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
  });
  const date = "2030-01-01T00:00:00.000Z";
  const file = join(p.root, ".maestro/config.yml");
  writeFileSync(file, readFileSync(file, "utf8").replace("auto_approve: []", "auto_approve: [plan]"));
  execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
  execFileSync("git", ["-C", p.root, "commit", "-qm", "enable plan gate"], {
    env: { ...p.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return p;
}

test("gate audit insertion and replacement plus Status stamping preserve the revision hash", () => {
  const source = gateDoc;
  const hash = revisionHash(source, gatePath);
  const event = { key: gateKey, stage: "plan", path: gatePath, version: 1, type: "round", unique_key: "round-1", at: 1,
    data: { outcome: "approve", revision_hash: hash, round_number: 1, findings: [], strongest_objection: "Risk", same_runtime: false } };
  const inserted = renderGateAudit(source, [event]);
  assert.equal(revisionHash(inserted, gatePath), hash);
  const replaced = renderGateAudit(inserted, [event]);
  assert.equal(revisionHash(replaced, gatePath), hash);
  assert.equal(revisionHash(setStatus(replaced, "Approved"), gatePath), hash);
  assert.notEqual(revisionHash(inserted.replace("Keep the rollout safe.", "Keep the rollout safer."), gatePath), hash);
});

test("F12 S4 pre-opt-in gate is stable, reports ISO boundaries, and starts no reviewer round", async () => {
  const p = preOptInRepo();
  try {
    const first = await step(p);
    const second = await step(p);
    assert.equal(first.action, "pre_opt_in_ask");
    assert.equal(first.entry_reason, "pre-opt-in ask");
    assert.equal(first.opted_in_at, "2030-01-01T00:00:00.000Z");
    assert.equal(new Date(first.ready_at).toISOString(), first.ready_at);
    assert.equal(first.revision_hash, second.revision_hash);
    assert.equal(first.ready_at, second.ready_at);
    assert.equal(first.opted_in_at, second.opted_in_at);
    assert.equal(first.round_count, 0);
    assert.equal("critic_run_id" in first, false);
    assert.equal(p.calls.length, 0);
    assert.equal(events(p).filter((event) => event.type === "attempt_reserved").length, 0);
  } finally { p.store.close(); }
});

test("F12 live critic reservation takes precedence over a newly discovered pre-opt-in ask", async () => {
  const p = preOptInRepo();
  try {
    const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    const attemptKey = "existing-in-flight-critic";
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
      type: "attempt_reserved", unique_key: "round-1-attempt-1", at: 12, revision_hash: hash,
      data: { attempt_key: attemptKey, author_run_id: p.authorId, revision_hash: hash, round_number: 1, attempt_number: 1 } });
    p.store.insertRun({ ...p.store.getRun(p.authorId)!, id: "critic-in-flight", role: "reviewer", status: "pending",
      tags: { gate_attempt: attemptKey } });
    const result = await step(p);
    assert.equal(result.action, "wait");
    assert.equal(result.critic_run_id, "critic-in-flight");
    assert.equal(events(p).some(event => event.type === "human_path"), false);
    assert.equal(p.calls.length, 0);
  } finally { p.store.close(); }
});

test("F12 a prior round owns the gate after revision even when opt-in evidence is discovered", async () => {
  const p = preOptInRepo();
  try {
    const oldHash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    writeFileSync(join(p.root, p.path), readFileSync(join(p.root, p.path), "utf8").replace("Keep the rollout safe.", "Keep the rollout safer."));
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
      type: "round", unique_key: "round-1", at: 12, revision_hash: oldHash,
      data: { round_number: 1, revision_hash: oldHash, outcome: "revise", findings: [], strongest_objection: "Risk", same_runtime: false } });
    const result = await step(p);
    assert.equal(result.action, "wait");
    assert.notEqual(result.action, "pre_opt_in_ask");
    assert.equal(result.round_count, 1);
    assert.equal(p.calls.length, 1);
    assert.equal(events(p).some(event => event.type === "human_path"), false);
  } finally { p.store.close(); }
});

test("F12 local auto-approve opt-in is observed when committed config is clean", async () => {
  const p = gateRepo(false);
  try {
    const doc = join(p.root, p.path);
    execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
    });
    writeFileSync(join(p.root, ".maestro/config.local.yml"), "workflow:\n  auto_approve: [plan]\n");
    const config = loadConfig(p.root);
    const { stepFeatureGate } = await import("../../src/feature/gate.ts");
    const result = await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
      config, store: p.store, dispatch: p.dispatch, now: () => Date.parse("2030-01-01T00:00:00Z"), env: p.env });
    assert.equal(result.action, "pre_opt_in_ask");
    assert.equal(p.calls.length, 0);
    const load = p.store.gateEvents.forGate(config.mainCheckout, "plan", ".maestro/config.yml")[0];
    assert.equal(load?.type, "opt_in_load");
    assert.equal(load?.at, Date.parse("2030-01-01T00:00:00Z"));
  } finally { p.store.close(); }
});

test("F12 untracked config opt-in records load evidence and classifies the prior ready plan", async () => {
  const p = gateRepo(false);
  try {
    const configText = readFileSync(join(p.root, ".maestro/config.yml"), "utf8").replace("auto_approve: []", "auto_approve: [plan]");
    execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
    });
    execFileSync("git", ["-C", p.root, "rm", "--cached", ".maestro/config.yml"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "remove committed config"]);
    writeFileSync(join(p.root, ".maestro/config.yml"), configText);
    const config = loadConfig(p.root);
    const { stepFeatureGate } = await import("../../src/feature/gate.ts");
    const result = await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
      config, store: p.store, dispatch: p.dispatch, now: () => Date.parse("2030-01-01T00:00:00Z"), env: p.env });
    assert.equal(result.action, "pre_opt_in_ask");
    assert.equal(p.calls.length, 0);
    assert.equal(p.store.gateEvents.forGate(config.mainCheckout, "plan", ".maestro/config.yml").length, 1);
  } finally { p.store.close(); }
});

test("F12 S6 direct human verdict on a normal critic gate is rejected without a source-string bypass", async () => {
  const p = gateRepo();
  try {
    await step(p);
    const { recordHumanVerdict } = await import("../../src/feature/gate.ts");
    assert.throws(() => recordHumanVerdict({ root: p.root, path: p.path, ref: p.ref, store: p.store,
      now: () => 123, verdict: "approve", reason: "forged", source: "pre-opt-in ask" } as never),
    { code: "verdict_not_eligible" });
    assert.equal(events(p).filter((event) => event.type === "human_verdict").length, 0);
  } finally { p.store.close(); }
});

test("F12 S7 classification store failure stops before reviewer dispatch or human-verdict mutation", async () => {
  const p = preOptInRepo();
  const original = p.store.gateEvents.forGate;
  p.store.gateEvents.forGate = (() => { throw new Error("injected history store read failure"); }) as typeof original;
  try {
    await assert.rejects(step(p), { code: "pre_opt_in_classification" });
    assert.equal(p.calls.length, 0);
  } finally {
    p.store.gateEvents.forGate = original;
    const stored = events(p);
    assert.equal(stored.some((event) => event.type === "human_verdict"), false);
    assert.equal(stored.some((event) => event.type === "attempt_reserved"), false);
    p.store.close();
  }
});

test("F12 S7 feature gate-verdict rejects classification store errors without recording a verdict", async () => {
  const p = preOptInRepo();
  const original = p.store.gateEvents.forGate;
  p.store.gateEvents.forGate = (() => { throw new Error("injected classification store read failure"); }) as typeof original;
  try {
    const { featureGateVerdict } = await import("../../src/feature/surface.ts");
    await assert.rejects(featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "approve", "Reviewed."),
      { code: "pre_opt_in_classification" });
  } finally {
    p.store.gateEvents.forGate = original;
    assert.equal(events(p).some((event) => event.type === "human_verdict"), false);
    p.store.close();
  }
});

test("F12 S5 and S8 pre-opt-in verdict stores the person's rationale and binds each revision", async () => {
  const p = preOptInRepo();
  try {
    const opened = await step(p);
    const { featureGateVerdict } = await import("../../src/feature/surface.ts");
    const verdict = await featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "changes-requested", "Add rollback evidence.");
    assert.equal(verdict.source, "pre-opt-in ask");
    assert.equal(verdict.path_reason, "pre-opt-in ask");
    assert.equal(verdict.reason, "Add rollback evidence.");
    assert.equal(verdict.revision_hash, opened.revision_hash);
    edit(p, "Keep the rollout safe.", "Keep the rollout reversible.");
    const revised = await step(p);
    assert.equal(revised.action, "pre_opt_in_ask");
    assert.notEqual(revised.revision_hash, opened.revision_hash);
    assert.equal(p.calls.length, 0);
    const { featureApprove } = await import("../../src/feature/surface.ts");
    await assert.rejects(featureApprove(p.root, p.env, p.path, ["dev"]), { code: "stale_hash" });
    const revisedVerdict = await featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "approve", "Reviewed revised plan.");
    assert.equal(revisedVerdict.revision_hash, revised.revision_hash);
    assert.equal(revisedVerdict.reason, "Reviewed revised plan.");
    const savedVerdict = events(p).filter(event => event.type === "human_verdict").at(-1);
    assert.equal(savedVerdict?.data.source, "pre-opt-in ask");
    assert.equal(savedVerdict?.data.path_reason, "pre-opt-in ask");
    await featureApprove(p.root, p.env, p.path, ["dev"]);
    assert.match(readFileSync(join(p.root, p.path), "utf8"), /\*\*Status:\*\* Approved/);
  } finally { p.store.close(); }
});

test("critic escalation takes precedence over a pre-opt-in classification for verdict and approval", async () => {
  const p = preOptInRepo();
  try {
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "escalation",
      unique_key: "critic-escalation", at: 1, data: { revision_hash: "critic-opened" } });
    const { featureGateVerdict, featureApprove } = await import("../../src/feature/surface.ts");
    const verdict = await featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "approve", "Reviewed after escalation.");
    assert.equal(verdict.source, "escalated");
    await featureApprove(p.root, p.env, p.path, ["dev"]);
    assert.match(readFileSync(join(p.root, p.path), "utf8"), /\*\*Status:\*\* Approved/);
  } finally { p.store.close(); }
});

test("critic human_path takes precedence over a pre-opt-in classification for verdict and approval", async () => {
  const p = preOptInRepo();
  try {
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "human_path",
      unique_key: "critic-human-path", at: 1, data: { revision_hash: "critic-opened", source: "critic" } });
    const { featureGateVerdict, featureApprove } = await import("../../src/feature/surface.ts");
    const verdict = await featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "approve", "Reviewed on human path.");
    assert.equal(verdict.source, "human_path");
    await featureApprove(p.root, p.env, p.path, ["dev"]);
    assert.match(readFileSync(join(p.root, p.path), "utf8"), /\*\*Status:\*\* Approved/);
  } finally { p.store.close(); }
});

test("F12 S10 gate_start is revision-bound before dispatch and repeated submission keeps its first time", async () => {
  const p = gateRepo();
  let firstAt: number | undefined;
  const dispatch = p.dispatch;
  p.dispatch = async (options) => {
    const start = events(p).find((event) => event.type === "gate_start");
    assert.ok(start, "gate_start must be durable before reviewer reservation/dispatch");
    firstAt ??= start.at;
    return dispatch(options);
  };
  try {
    await step(p);
    await step(p);
    const starts = events(p).filter((event) => event.type === "gate_start");
    assert.equal(starts.length, 1);
    assert.ok(starts[0]?.revision_hash);
    assert.equal(starts[0]?.at, firstAt);
  } finally { p.store.close(); }
});

test("F5 S1 gate-ask and critic submission share the durable gate_start identity across restart", async () => {
  const p = gateRepo();
  try {
    await step(p);
    const before = events(p).find((event) => event.type === "gate_start");
    assert.ok(before, "critic path must append gate_start");
    const hash = before.data.revision_hash;
    assert.equal(before.unique_key, `gate-start-${hash}`);
    assert.deepEqual(before.data, { revision_hash: hash });
    const firstAt = before.at;
    p.reopen();
    const { recordGateStart } = await import("../../src/feature/gate.ts");
    assert.equal(typeof recordGateStart, "function", "gate.ts must export recordGateStart for gate-ask parity");
    const result = recordGateStart({ root: p.root, env: p.env, ref: p.ref, path: p.path, now: () => firstAt + 99 });
    assert.equal(result.recorded, false);
    const after = events(p).filter((event) => event.type === "gate_start");
    assert.equal(after.length, 1);
    assert.equal(after[0]?.at, firstAt);
  } finally { p.store.close(); }
});

test("F12 S10 opt-in change leaves an already Approved stage and its approval commit untouched", async () => {
  const p = preOptInRepo();
  try {
    const file = join(p.root, p.path);
    writeFileSync(file, setStatus(readFileSync(file, "utf8"), "Approved"));
    execFileSync("git", ["-C", p.root, "add", p.path]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "approve existing plan"]);
    const before = readFileSync(file, "utf8");
    const head = execFileSync("git", ["-C", p.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const result = await step(p);
    assert.equal(result.action, "approved");
    assert.equal(result.already_approved, true);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(execFileSync("git", ["-C", p.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), head);
    assert.equal(events(p).some((event) => event.type === "human_verdict"), false);
    assert.equal(p.calls.length, 0);
  } finally { p.store.close(); }
});

test("F12 S9 next independently listed stage starts the normal reviewer path", async () => {
  const p = gateRepo(false);
  try {
    const archPath = join(p.ref.folder!, "architecture.md");
    const archFile = join(p.root, archPath);
    const validArchitecture = readFileSync(archFile, "utf8");
    writeFileSync(archFile, "# Incomplete\n");
    execFileSync("git", ["-C", p.root, "add", archPath]);
    execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
    });
    const configFile = join(p.root, ".maestro/config.yml");
    writeFileSync(configFile, readFileSync(configFile, "utf8").replace("auto_approve: []", "auto_approve: [hld, plan]"));
    execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "enable listed stages"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" },
    });
    writeFileSync(archFile, validArchitecture.replace("**Status:** Draft", "**Status:** Draft\n**User-visible:** yes — the person reviews the architecture."));
    execFileSync("git", ["-C", p.root, "add", archPath]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "ready architecture"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2031-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2031-01-01T00:00:00Z" },
    });
    const { stepFeatureGate } = await import("../../src/feature/gate.ts");
    const result = await stepFeatureGate({ root: p.root, path: archPath, ref: p.ref, authorRunId: p.authorId,
      config: loadConfig(p.root), store: p.store, dispatch: p.dispatch, now: () => 3, env: p.env });
    assert.equal(result.action, "wait");
    assert.equal(p.calls.length, 1);
    assert.equal(p.calls[0]?.role, "reviewer");
  } finally { p.store.close(); }
});
async function finish(p: P, verdict: unknown, status: "done" | "timeout" | "error" | "never_started" = "done", runtime = "claude") {
  const wait = await step(p);
  assert.equal(wait.action, "wait");
  p.conclude(wait.critic_run_id, status, verdict, runtime);
  return step(p);
}
function edit(p: P, old: string, next: string) {
  const file = join(p.root, p.path);
  writeFileSync(file, readFileSync(file, "utf8").replace(old, next));
}

test("S2 dispatches reviewer with author, attempt, and checkout evidence", async () => {
  const p = gateRepo();
  const wait = await step(p);
  assert.equal(wait.action, "wait");
  assert.equal(wait.round_count, 0);
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0]?.role, "reviewer");
  assert.equal(p.calls[0]?.cwd, p.root);
  assert.equal(p.calls[0]?.worktree, false);
  assert.equal((p.calls[0]?.tags as Record<string, string>).reviews, p.authorId);
  assert.ok((p.calls[0]?.tags as Record<string, string>).gate_attempt);
  assert.match(String(p.calls[0]?.brief), /findings|revision/i);
});

for (const runtime of ["codex", "claude"]) test(`S3 ${runtime} runtime evidence persists and audit names same runtime`, async () => {
  const p = gateRepo();
  const answer = await finish(p, approval(), "done", runtime);
  assert.equal(answer.action, "approved");
  assert.equal(answer.same_runtime, runtime === "codex");
  assert.equal(events(p).find(e => e.type === "round")?.data.same_runtime, runtime === "codex");
  const audit = readFileSync(join(p.root, p.path), "utf8");
  assert.match(audit, runtime === "codex" ? /Same runtime: yes/ : /Same runtime: no/);
  if (runtime !== "codex") assert.doesNotMatch(audit, /Same runtime: yes/);
});

for (const reason of blockingReasons) test(`S4 ${reason} blocks with its original reason`, async () => {
  const p = gateRepo();
  const answer = await finish(p, blocking(reason));
  assert.equal(answer.action, "revise");
  assert.deepEqual(answer.blocking_findings.map((f: {reason: string}) => f.reason), [reason]);
  assert.deepEqual(events(p).find(e => e.type === "round")?.data.findings, blocking(reason).findings);
});
test("S4 nit is unblocked; missing and unsupported blocking reasons retry", async () => {
  const nit = gateRepo();
  assert.equal((await finish(nit, gateFixtures.nit)).action, "approved");
  for (const key of ["missing_reason", "invalid_reason"]) {
    const p = gateRepo();
    assert.equal((await finish(p, gateFixtures[key])).action, "wait");
    assert.equal(p.calls.length, 2);
    assert.equal(events(p).filter(e => e.type === "round").length, 0);
  }
});
test("S5 approval requires complete findings and strongest objection", async () => {
  const good = gateRepo();
  assert.equal((await finish(good, approval())).strongest_objection, approval().strongest_objection);
  for (const key of ["missing_findings", "missing_objection"]) {
    const p = gateRepo();
    assert.equal((await finish(p, gateFixtures[key])).action, "wait");
    assert.equal(p.calls.length, 2);
    assert.equal(events(p).filter(e => e.type === "round").length, 0);
    p.conclude("critic-2", "done", gateFixtures[key]);
    const failed = await step(p);
    assert.equal(failed.action, "revise");
    assert.equal(failed.round_count, 1);
    assert.equal(events(p).filter(e => e.type === "round").length, 1);
    assert.equal(p.calls.length, 2);
  }
  const contradictory = gateRepo();
  assert.equal((await finish(contradictory, { ...blocking("correctness"), recommendation: "approve" })).action, "wait");
  assert.equal(contradictory.calls.length, 2);
});

test("S6 round and author revision record run, findings, objection, and old/new hashes", async () => {
  const p = gateRepo();
  const first = await finish(p, blocking("correctness"));
  const saved = events(p).find(e => e.type === "round")!;
  assert.equal(saved.data.round_number, 1);
  assert.equal(saved.data.critic_run_id, "critic-1");
  assert.equal(saved.data.revision_hash, first.revision_hash);
  assert.deepEqual(saved.data.findings, blocking("correctness").findings);
  assert.equal(saved.data.strongest_objection, blocking("correctness").strongest_objection);
  edit(p, "Keep the rollout safe.", "Keep the rollout reversible.");
  const next = await step(p);
  assert.equal(next.action, "wait");
  const revision = events(p).find(e => e.type === "author_revision")!;
  assert.equal(revision.data.previous_revision_hash, first.revision_hash);
  assert.equal(revision.data.revision_hash, next.revision_hash);
});
test("S7 revision hash excludes Status and audit but keeps prose; malformed docs refuse", async () => {
  const { revisionHash } = await import("../../src/feature/gate-doc.ts");
  const doc = gateDoc + "<!-- maestro:gate-audit:start -->\nold\n<!-- maestro:gate-audit:end -->\n";
  assert.equal(revisionHash(doc), revisionHash(doc.replace("Draft", "Approved").replace("old", "new")));
  assert.notEqual(revisionHash(doc), revisionHash(doc.replace("Keep the rollout safe.", "Changed.")));
  assert.throws(() => revisionHash(doc + "<!-- maestro:gate-audit:start -->"), { code: "invalid_audit" });
  assert.throws(() => revisionHash(doc.replace("**Status:** Draft\n", "")), { code: "missing_status" });
  assert.throws(() => revisionHash(doc.replace("**Status:** Draft", "**Status:** Draft\n**Status:** Approved")), { code: "missing_status" });
});

for (const [label, status, payload] of [["timeout", "timeout", null], ["error", "error", null], ["never-started", "never_started", null],
  ["malformed", "done", gateFixtures.malformed], ["missing-findings", "done", gateFixtures.missing_findings],
  ["missing-objection", "done", gateFixtures.missing_objection], ["invalid-reason", "done", gateFixtures.invalid_reason]] as const)
  test(`S8 ${label} retries once and two failures count one round`, async () => {
    const p = gateRepo();
    assert.equal((await finish(p, payload, status)).action, "wait");
    p.conclude("critic-2", "error", "retry failed");
    const failed = await step(p);
    assert.equal(failed.action, "revise");
    assert.equal(failed.round_count, 1);
    assert.equal(events(p).filter(e => e.type === "round").length, 1);
    assert.equal(p.calls.length, 2);
    const recovered = gateRepo();
    assert.equal((await finish(recovered, payload, status)).action, "wait");
    recovered.conclude("critic-2", "done", approval());
    const approved = await step(recovered);
    assert.equal(approved.action, "approved");
    assert.equal(approved.round_count, 1);
    assert.equal(events(recovered).filter(e => e.type === "round").length, 1);
  });
test("S8 launch failure retries once; success on retry is the sole round", async () => {
  const p = gateRepo();
  const dispatch = p.dispatch;
  let count = 0;
  p.dispatch = async options => { if (++count === 1) throw new Error("launch failed"); return dispatch(options); };
  assert.equal((await step(p)).action, "wait");
  p.conclude("critic-1", "done", approval());
  assert.equal((await step(p)).action, "approved");
  assert.equal(count, 2);
  assert.equal(events(p).filter(e => e.type === "round").length, 1);
});

test("S9-S10 restart retains round count and third blocker escalates without judge", async () => {
  const p = gateRepo();
  for (let i = 0; i < 2; i++) {
    assert.equal((await finish(p, blocking("correctness"))).action, "revise");
    edit(p, "Keep the rollout safe", `Keep the rollout safe ${i}`);
  }
  p.reopen();
  const answer = await finish(p, blocking("missing_requirement"));
  assert.equal(answer.action, "escalate");
  assert.equal(answer.round_count, 3);
  assert.ok(answer.author_position);
  assert.ok(answer.critic_position);
  assert.deepEqual(answer.open_blocking_findings, ["A requirement is missing."]);
  assert.equal(answer.strongest_objection, blocking("missing_requirement").strongest_objection);
  assert.equal((await step(p)).action, "escalate");
  assert.equal(p.calls.length, 3);
});
test("S9 approval terminates dispatch loop", async () => {
  const p = gateRepo();
  assert.equal((await finish(p, approval())).action, "approved");
  assert.equal((await step(p)).action, "approved");
  assert.equal(p.calls.length, 1);
});
test("S11 human change request stays on human path after revision and restart", async () => {
  const p = gateRepo();
  for (let i = 0; i < 3; i++) {
    const result = await finish(p, blocking("correctness"));
    if (i < 2) edit(p, "Keep the rollout safe", `Keep the rollout safe ${i}`);
    else assert.equal(result.action, "escalate");
  }
  const { featureGateVerdict } = await import("../../src/feature/surface.ts");
  await featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "changes-requested", "Revise safety");
  edit(p, "Keep the rollout safe", "Keep the rollout safer");
  p.reopen();
  assert.equal((await step(p)).action, "human_path");
  assert.equal(p.calls.length, 3);
  assert.equal(events(p).filter(e => e.type === "human_verdict").length, 1);
});
test("S13 audit rebuild touches only markers and preserves check sections", async () => {
  const p = gateRepo();
  const original = readFileSync(join(p.root, p.path), "utf8");
  await finish(p, approval());
  const withAudit = readFileSync(join(p.root, p.path), "utf8");
  assert.match(withAudit, /maestro:gate-audit:start/);
  assert.equal(withAudit.replace(/<!-- maestro:gate-audit:start -->[\s\S]*?<!-- maestro:gate-audit:end -->\n?/, ""), original);
  writeFileSync(join(p.root, p.path), original);
  assert.equal((await step(p)).action, "approved");
  assert.match(readFileSync(join(p.root, p.path), "utf8"), /strongest objection/i);
});
test("S15 concurrent and repeated calls recover one reservation and tagged run", async () => {
  const p = gateRepo();
  const [a, b] = await Promise.all([step(p), step(p)]);
  assert.equal(a.critic_run_id, b.critic_run_id);
  assert.equal((await step(p)).critic_run_id, a.critic_run_id);
  assert.equal(p.calls.length, 1);
  assert.equal(events(p).filter(e => e.type === "attempt_reserved").length, 1);
  const q = gateRepo();
  q.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "attempt_reserved",
    unique_key: "round-1-attempt-1", at: 1, data: { attempt_key: "recovered", author_run_id: q.authorId, revision_hash: a.revision_hash, round_number: 1, attempt_number: 1 } });
  q.store.insertRun({ ...q.store.getRun(q.authorId)!, id: "recovered-critic", role: "reviewer", status: "pending", tags: { reviews: q.authorId, gate_attempt: "recovered" } });
  assert.equal((await step(q)).critic_run_id, "recovered-critic");
  assert.equal(q.calls.length, 0);
});
test("S15 reuses an unlaunched reservation after a crash", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "attempt_reserved",
    unique_key: "round-1-attempt-1", at: 1, data: { attempt_key: "reserved-key", author_run_id: p.authorId,
      revision_hash: hash, round_number: 1, attempt_number: 1 } });
  const waiting = await step(p);
  assert.equal(waiting.action, "wait");
  assert.equal(p.calls.length, 1);
  assert.equal((p.calls[0]?.tags as Record<string, string>).gate_attempt, "reserved-key");
  assert.equal(events(p).filter(e => e.type === "attempt_reserved").length, 1);
  assert.equal(events(p).filter(e => e.type === "attempt_failed" || e.type === "round").length, 0);
  assert.equal((await step(p)).critic_run_id, waiting.critic_run_id);
  assert.equal(p.calls.length, 1);
});

test("S15 resumes a stored launch failure without replaying it", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "attempt_reserved",
    unique_key: "round-1-attempt-1", at: 1, data: { attempt_key: "failed-key", author_run_id: p.authorId,
      revision_hash: hash, round_number: 1, attempt_number: 1 } });
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "attempt_failed",
    unique_key: "failed-failed-key", at: 2, data: { attempt_key: "failed-key", round_number: 1,
      revision_hash: hash, failure_reason: "Critic launch failed.", stale: false } });
  assert.equal((await step(p)).action, "wait");
  assert.equal(p.calls.length, 1);
  assert.equal(events(p).filter(e => e.type === "attempt_failed").length, 1);
});

test("gate requires a concluded author run before reserving a critic", async () => {
  const p = gateRepo();
  p.store.insertRun({ ...p.store.getRun(p.authorId)!, id: "pending-author", status: "running" });
  await assert.rejects(step(p, "pending-author"), { code: "missing_author_run", message: /author run has not concluded/i });
  assert.equal(p.calls.length, 0);
  assert.equal(events(p).length, 0);
});

test("gate rejects document check findings before reserving a critic", async () => {
  const p = gateRepo();
  edit(p, "## Waves", "## Missing waves");
  await assert.rejects(step(p), { code: "findings", message: /findings; run maestro feature check/ });
  assert.equal(p.calls.length, 0);
  assert.equal(events(p).length, 0);
});

test("S8 round and audit retain both attempts and their outcomes", async () => {
  for (const retrySucceeds of [true, false]) {
    const p = gateRepo();
    const first = await step(p);
    p.conclude(first.critic_run_id, "timeout", null);
    const retry = await step(p);
    p.conclude(retry.critic_run_id, retrySucceeds ? "done" : "error", retrySucceeds ? approval() : null);
    await step(p);
    const round = events(p).find(e => e.type === "round")!;
    assert.deepEqual(round.data.attempts, [
      { run_id: first.critic_run_id, outcome: "failed", reason: `Critic ${first.critic_run_id} returned incomplete report or runtime evidence.` },
      { run_id: retry.critic_run_id, outcome: retrySucceeds ? "complete" : "failed",
        ...(retrySucceeds ? {} : { reason: `Critic ${retry.critic_run_id} returned incomplete report or runtime evidence.` }) },
    ]);
    assert.match(readFileSync(join(p.root, p.path), "utf8"), new RegExp(`failed ${first.critic_run_id}; ${retrySucceeds ? "complete" : "failed"} ${retry.critic_run_id}`));
  }
});
test("S16 prose edit during review resubmits and stores old verdict only for old hash", async () => {
  const p = gateRepo();
  const waiting = await step(p);
  edit(p, "Keep the rollout safe.", "Keep the rollout safer.");
  p.conclude(waiting.critic_run_id, "done", approval());
  const result = await step(p);
  assert.equal(result.action, "resubmit");
  assert.equal(result.previous_revision_hash, waiting.revision_hash);
  assert.notEqual(result.revision_hash, waiting.revision_hash);
  assert.equal(result.reason, "document_changed_during_review");
  assert.equal(events(p).find(e => e.type === "round")?.data.revision_hash, waiting.revision_hash);
});

test("S16 stale failed attempt resubmits without retrying or counting a round", async () => {
  const p = gateRepo();
  const first = await step(p);
  edit(p, "Keep the rollout safe.", "Keep the rollout safer.");
  p.conclude(first.critic_run_id, "timeout", null);
  const stale = await step(p);
  assert.equal(stale.action, "resubmit");
  assert.equal(stale.previous_revision_hash, first.revision_hash);
  assert.equal(stale.round_count, 0);
  assert.equal(p.calls.length, 1);
  const next = await step(p);
  assert.equal(next.action, "wait");
  assert.equal(next.round_count, 0);
  assert.equal(p.calls.length, 2);
  assert.equal((await step(p)).critic_run_id, next.critic_run_id);
  assert.equal(p.calls.length, 2);
  assert.equal(events(p).filter(e => e.type === "round").length, 0);
});

test("S16 two stale failures keep an unbroken author revision chain and bounded launches", async () => {
  const p = gateRepo();
  const first = await step(p);
  edit(p, "Keep the rollout safe.", "Keep the rollout safer.");
  p.conclude(first.critic_run_id, "timeout", null);
  const secondHash = (await step(p)).revision_hash;
  const second = await step(p);
  assert.equal(second.action, "wait");
  edit(p, "Keep the rollout safer.", "Keep the rollout safest.");
  p.conclude(second.critic_run_id, "done", gateFixtures.malformed);
  const thirdHash = (await step(p)).revision_hash;
  const third = await step(p);
  assert.equal(third.action, "wait");
  assert.equal((await step(p)).critic_run_id, third.critic_run_id);
  assert.equal(p.calls.length, 3);
  assert.equal(third.round_count, 0);
  assert.deepEqual(events(p).filter(e => e.type === "author_revision").map(e => [e.data.previous_revision_hash, e.data.revision_hash]),
    [[first.revision_hash, secondHash], [secondHash, thirdHash]]);
  p.conclude(third.critic_run_id, "done", approval());
  assert.equal((await step(p)).action, "approved");
  assert.equal(events(p).filter(e => e.type === "round").length, 1);
  assert.equal(p.calls.length, 3);
});

test("S16 stale retry failure resubmits without counting the abandoned round", async () => {
  const p = gateRepo();
  const first = await step(p);
  p.conclude(first.critic_run_id, "timeout", null);
  const retry = await step(p);
  assert.equal(retry.action, "wait");
  edit(p, "Keep the rollout safe.", "Keep the rollout safer.");
  p.conclude(retry.critic_run_id, "error", null);
  const stale = await step(p);
  assert.equal(stale.action, "resubmit");
  assert.equal(stale.previous_revision_hash, first.revision_hash);
  assert.equal(stale.round_count, 0);
  const next = await step(p);
  assert.equal(next.action, "wait");
  assert.equal((await step(p)).critic_run_id, next.critic_run_id);
  assert.equal(p.calls.length, 3);
  assert.equal(events(p).filter(e => e.type === "round").length, 0);
});

test("S16 launch failure after an edit resubmits without retrying the old hash", async () => {
  const p = gateRepo();
  const dispatch = p.dispatch;
  let launches = 0;
  p.dispatch = async options => {
    if (++launches === 1) {
      edit(p, "Keep the rollout safe.", "Keep the rollout safer.");
      throw new Error("launch failed");
    }
    return dispatch(options);
  };
  const stale = await step(p);
  assert.equal(stale.action, "resubmit");
  assert.equal(stale.round_count, 0);
  assert.equal(launches, 1);
  const next = await step(p);
  assert.equal(next.action, "wait");
  assert.equal((await step(p)).critic_run_id, next.critic_run_id);
  assert.equal(launches, 2);
});

test("S16 restart after stored failure and later edit abandons the old retry", async () => {
  const p = gateRepo();
  const first = await step(p);
  const reservation = events(p).find(e => e.type === "attempt_reserved")!;
  p.conclude(first.critic_run_id, "timeout", null);
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "attempt_failed",
    unique_key: `failed-${reservation.data.attempt_key}`, at: Date.now(), revision_hash: first.revision_hash,
    data: { ...reservation.data, failure_reason: `Critic ${first.critic_run_id} returned incomplete report or runtime evidence.`, stale: false } });
  edit(p, "Keep the rollout safe.", "Keep the rollout safer.");
  p.reopen();
  const stale = await step(p);
  assert.equal(stale.action, "resubmit");
  assert.equal(stale.round_count, 0);
  const next = await step(p);
  assert.equal(next.action, "wait");
  assert.equal((await step(p)).critic_run_id, next.critic_run_id);
  assert.equal(p.calls.length, 2);
});
