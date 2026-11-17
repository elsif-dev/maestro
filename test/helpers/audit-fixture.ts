/*
 * Disposable F6 fixtures. Gate events live only in this checkout's
 * `.maestro/maestro.db`. The helper refuses a store path outside that checkout.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { findMainCheckout } from "../../src/config/checkout.ts";
import { loadConfig } from "../../src/config/load.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import { resolveRef } from "../../src/feature/ref.ts";
import { noneMux } from "../../src/mux/none.ts";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import { approval, blocking, gateFixtures } from "./gate.ts";
import { CONFIG, upProbe } from "./project.ts";
import { initRepo } from "./git.ts";
import { tempDir } from "./tmp.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

export type AuditFinding = { text: string; blocking: boolean; reason?: string };
export type AuditRound = {
  round_number: number;
  findings: AuditFinding[];
  verdict: "approved" | "blocked" | "failed";
  strongest_objection?: string;
  same_runtime?: boolean;
  failure_reason?: string;
};
export type AuditEscalation = {
  author_position: string;
  critic_position: string;
  open_blocking_findings: string[];
  strongest_objection: string;
};
export type AuditGate = {
  stage: "hld" | "qa-plan" | "plan";
  path: string;
  rounds: AuditRound[];
  verdict: "approved" | "blocked" | "failed" | "escalated" | "changes-requested";
  escalation?: AuditEscalation;
  human_verdict?: "approved" | "changes-requested";
  human_reason?: string;
  human_path?: true;
};
export type FeatureAudit = { feature_key: string; gates: AuditGate[] };

export type AuditFeature = {
  ref: FeatureRef;
  cwd: string;
  hld: string;
  qaPlan: string;
  plan: string;
};

export type AuditWorld = {
  parent: string;
  root: string;
  plain: string;
  numbered: string;
  store: Store;
  env: Record<string, string>;
  alpha: AuditFeature;
  beta: AuditFeature;
  ctx: () => Ctx;
  close: () => void;
};

export const RUNS = {
  alpha1: "alpha-1",
  beta1: "beta-1",
  alpha2: "alpha-2",
  plain: "plain-1",
  numbered: "numbered-1",
} as const;

export const FAILURE_REASON = "Both critic launches failed.";
export const HUMAN_APPROVED_REASON = "The revised plan now requires operator verification.";
export const HUMAN_CHANGES_REASON = "Please require an observable check.";
export const ESCALATION: AuditEscalation = {
  author_position: "The deployment checklist covers rollback.",
  critic_position: "This plan must make completion observable.",
  open_blocking_findings: ["Rollback completion has no observable check."],
  strongest_objection: "The checklist may not be followed.",
};

type VerdictFixture = { findings: AuditFinding[]; strongest_objection: string };

function verdictOf(value: Record<string, unknown>): VerdictFixture {
  return {
    findings: structuredClone(value.findings) as AuditFinding[],
    strongest_objection: String(value.strongest_objection),
  };
}

const NIT = verdictOf(gateFixtures.nit as Record<string, unknown>);
const APPROVED = verdictOf(approval());
const CORRECTNESS = verdictOf(blocking("correctness"));
const UNTESTABLE = verdictOf(blocking("untestable_plan"));

const PRD = `# Audit demo
**Status:** Approved

## Problem
P
## Who it serves
U
## Outcomes
O
## Sub-features
| Id | Sub-feature | Epic | Serves | Depends on | Issue |
|---|---|---|---|---|---|
| F1 | Alpha Gate | E1 | U | | |
| F2 | Beta Gate | E1 | U | | |
## Out of scope
N
## Risks and open questions
R
### F1. Alpha Gate
- Given x When y Then z
### F2. Beta Gate
- Given x When y Then z
`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function featureAt(root: string, ref: FeatureRef, cwd: string): AuditFeature {
  const folder = ref.folder ?? "";
  return {
    ref, cwd,
    hld: `${folder}/architecture.md`,
    qaPlan: `${folder}/qa-plan.md`,
    plan: `${folder}/plan.md`,
  };
}

function refuseOutside(parent: string, storePath: string): void {
  const rel = relative(parent, storePath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`refusing store outside the disposable checkout: ${storePath}`);
  }
}

/** A temp main checkout plus canonical feature worktrees. No model CLI, mux, or GitHub. */
export function auditWorld(): AuditWorld {
  const parent = tempDir("maestro-audit-");
  const root = join(parent, "main");
  const home = join(parent, "home");
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });
  initRepo(root);
  mkdirSync(join(root, ".maestro", "docs", "prd"), { recursive: true });
  mkdirSync(join(root, ".maestro", "runs"), { recursive: true });
  writeFileSync(join(root, ".maestro", "config.yml"), CONFIG);
  writeFileSync(join(root, ".maestro", "docs", "prd", "2026-10-20-audit-demo.md"), PRD);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  const alphaRef = resolveRef(root, "audit-demo F1");
  const betaRef = resolveRef(root, "audit-demo F2");
  const alphaCwd = join(parent, "alpha");
  const betaCwd = join(parent, "beta");
  const numbered = join(parent, "numbered");
  git(root, "worktree", "add", "-q", "-b", alphaRef.branch, alphaCwd, "HEAD");
  git(root, "worktree", "add", "-q", "-b", betaRef.branch, betaCwd, "HEAD");
  git(root, "worktree", "add", "-q", "-b", "feat/267-audit-on-feature-stage-and-status", numbered, "HEAD");
  const storePath = join(root, ".maestro", "maestro.db");
  refuseOutside(parent, storePath);
  const store = openStore(storePath);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    MAESTRO_HOME: home,
    LANG: process.env.LANG ?? "C.UTF-8",
  };
  if (process.env.MAESTRO_PORTS_RANGE) env.MAESTRO_PORTS_RANGE = process.env.MAESTRO_PORTS_RANGE;
  const world: AuditWorld = {
    parent, root, plain: root, numbered, store, env,
    alpha: featureAt(root, alphaRef, alphaCwd),
    beta: featureAt(root, betaRef, betaCwd),
    ctx: () => ({
      cfg: loadConfig(root, env),
      store,
      mux: noneMux({ runsDir: join(root, ".maestro", "runs"), store }),
      probe: upProbe,
      now: () => 1_700_000_000_000,
      env,
      self: [process.execPath, "fake-entry.ts"],
    }),
    close: () => store.close(),
  };
  return world;
}

export function checkoutBase(cwd: string, env: Record<string, string>): string {
  const main = findMainCheckout(cwd);
  const head = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  if (cwd === main) return head;
  const mainHead = execFileSync("git", ["-C", main, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  return execFileSync("git", ["-C", cwd, "merge-base", "HEAD", mainHead], { env, encoding: "utf8" }).trim();
}

type EventInput = {
  stage: string;
  path: string;
  type: string;
  unique: string;
  at: number;
  data: unknown;
  version?: number;
};

export function gateEvent(store: Store, ref: FeatureRef, event: EventInput): void {
  store.gateEvents.appendOnce({
    key: ref.key, stage: event.stage, path: event.path, version: event.version ?? 1, type: event.type,
    unique_key: event.unique, at: event.at, data: event.data,
  });
}

function roundData(round: number, outcome: "approve" | "blocked" | "failed", verdict: VerdictFixture, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    round_number: round,
    revision_hash: "a".repeat(64),
    critic_run_id: "critic-1",
    author_run_id: "author-1",
    findings: verdict.findings,
    ...(outcome === "failed" ? {} : { strongest_objection: verdict.strongest_objection }),
    outcome,
    attempts: [{ run_id: "critic-1", outcome: outcome === "failed" ? "failed" : "complete" }],
    ...extra,
  };
}

/** Approved hld, failed qa-plan, and a blocked plan that a human later approves. Plan events are stored first. */
export function seedComplete(store: Store, feature: AuditFeature): void {
  const { ref, hld, qaPlan, plan } = feature;
  gateEvent(store, ref, { stage: "plan", path: plan, type: "round", unique: "plan-round-1", at: 1,
    data: roundData(1, "blocked", CORRECTNESS, { same_runtime: true }) });
  gateEvent(store, ref, { stage: "plan", path: plan, type: "author_revision", unique: "plan-revision", at: 2,
    data: { previous_revision_hash: "a".repeat(64), revision_hash: "b".repeat(64), author_revised: true } });
  gateEvent(store, ref, { stage: "plan", path: plan, type: "round", unique: "plan-round-2", at: 3,
    data: roundData(2, "blocked", UNTESTABLE, { same_runtime: false }) });
  gateEvent(store, ref, { stage: "plan", path: plan, type: "escalation", unique: "plan-escalation", at: 4,
    data: { ...ESCALATION, revision_hash: "b".repeat(64) } });
  gateEvent(store, ref, { stage: "plan", path: plan, type: "human_verdict", unique: "plan-human", at: 5,
    data: { revision_hash: "b".repeat(64), verdict: "approve", reason: HUMAN_APPROVED_REASON, source: "escalated" } });
  gateEvent(store, ref, { stage: "plan", path: plan, type: "human_path", unique: "plan-human-path", at: 6,
    data: { revision_hash: "b".repeat(64), reason: HUMAN_APPROVED_REASON } });
  gateEvent(store, ref, { stage: "qa-plan", path: qaPlan, type: "round", unique: "qa-round-1", at: 7,
    data: roundData(1, "failed", { findings: [], strongest_objection: "" }, { failure_reason: FAILURE_REASON }) });
  gateEvent(store, ref, { stage: "hld", path: hld, type: "attempt_reserved", unique: "hld-reserved", at: 8,
    data: { attempt_key: "reserved", round_number: 1, revision_hash: "c".repeat(64) } });
  gateEvent(store, ref, { stage: "hld", path: hld, type: "round", unique: "hld-round-1", at: 9,
    data: roundData(1, "approve", NIT, { same_runtime: false }) });
}

export function expectedComplete(feature: AuditFeature): FeatureAudit {
  return {
    feature_key: feature.ref.key,
    gates: [
      {
        stage: "hld",
        path: feature.hld,
        rounds: [{
          round_number: 1,
          findings: structuredClone(NIT.findings),
          strongest_objection: NIT.strongest_objection,
          verdict: "approved",
          same_runtime: false,
        }],
        verdict: "approved",
      },
      {
        stage: "qa-plan",
        path: feature.qaPlan,
        rounds: [{ round_number: 1, findings: [], verdict: "failed", failure_reason: FAILURE_REASON }],
        verdict: "failed",
      },
      {
        stage: "plan",
        path: feature.plan,
        rounds: [
          {
            round_number: 1,
            findings: structuredClone(CORRECTNESS.findings),
            strongest_objection: CORRECTNESS.strongest_objection,
            verdict: "blocked",
            same_runtime: true,
          },
          {
            round_number: 2,
            findings: structuredClone(UNTESTABLE.findings),
            strongest_objection: UNTESTABLE.strongest_objection,
            verdict: "blocked",
            same_runtime: false,
          },
        ],
        escalation: structuredClone(ESCALATION),
        verdict: "approved",
        human_verdict: "approved",
        human_reason: HUMAN_APPROVED_REASON,
        human_path: true,
      },
    ],
  };
}

/** One approved hld round with same_runtime true, so a second feature is distinguishable. */
export function seedBeta(store: Store, feature: AuditFeature): void {
  gateEvent(store, feature.ref, { stage: "hld", path: feature.hld, type: "round", unique: "beta-round-1", at: 1,
    data: roundData(1, "approve", APPROVED, { same_runtime: true }) });
}

export function expectedBeta(feature: AuditFeature): FeatureAudit {
  return {
    feature_key: feature.ref.key,
    gates: [{
      stage: "hld",
      path: feature.hld,
      rounds: [{
        round_number: 1,
        findings: [],
        strongest_objection: APPROVED.strongest_objection,
        verdict: "approved",
        same_runtime: true,
      }],
      verdict: "approved",
    }],
  };
}

/** Human changes-requested stays current; the earlier blocked round stays blocked. */
export function seedChangesRequested(store: Store, feature: AuditFeature): void {
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "round", unique: "cr-round-1", at: 1,
    data: roundData(1, "blocked", CORRECTNESS, { same_runtime: true }) });
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "escalation", unique: "cr-escalation", at: 2,
    data: { ...ESCALATION, revision_hash: "b".repeat(64) } });
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "human_verdict", unique: "cr-human", at: 3,
    data: { revision_hash: "b".repeat(64), verdict: "changes-requested", reason: HUMAN_CHANGES_REASON, source: "escalated" } });
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "human_path", unique: "cr-human-path", at: 4,
    data: { revision_hash: "b".repeat(64), reason: HUMAN_CHANGES_REASON } });
}

export function expectedChangesRequested(feature: AuditFeature): FeatureAudit {
  return {
    feature_key: feature.ref.key,
    gates: [{
      stage: "plan",
      path: feature.plan,
      rounds: [{
        round_number: 1,
        findings: structuredClone(CORRECTNESS.findings),
        strongest_objection: CORRECTNESS.strongest_objection,
        verdict: "blocked",
        same_runtime: true,
      }],
      escalation: structuredClone(ESCALATION),
      verdict: "changes-requested",
      human_verdict: "changes-requested",
      human_reason: HUMAN_CHANGES_REASON,
      human_path: true,
    }],
  };
}

/** Round number 2 is stored before round number 1. */
export function seedReversedRounds(store: Store, feature: AuditFeature): void {
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "round", unique: "rev-round-2", at: 1,
    data: roundData(2, "blocked", APPROVED, { same_runtime: false }) });
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "author_revision", unique: "rev-revision", at: 2,
    data: { previous_revision_hash: "a".repeat(64), revision_hash: "b".repeat(64), author_revised: true } });
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "round", unique: "rev-round-1", at: 3,
    data: roundData(1, "blocked", NIT, { same_runtime: true }) });
}

export function expectedReversedRounds(feature: AuditFeature): FeatureAudit {
  return {
    feature_key: feature.ref.key,
    gates: [{
      stage: "plan",
      path: feature.plan,
      rounds: [
        {
          round_number: 2,
          findings: [],
          strongest_objection: APPROVED.strongest_objection,
          verdict: "blocked",
          same_runtime: false,
        },
        {
          round_number: 1,
          findings: structuredClone(NIT.findings),
          strongest_objection: NIT.strongest_objection,
          verdict: "blocked",
          same_runtime: true,
        },
      ],
      verdict: "blocked",
    }],
  };
}

/** A reservation and an author revision are not reportable verdict evidence. */
export function seedUnreportable(store: Store, feature: AuditFeature): void {
  gateEvent(store, feature.ref, { stage: "hld", path: feature.hld, type: "attempt_reserved", unique: "only-reserved", at: 1,
    data: { attempt_key: "reserved", round_number: 1, revision_hash: "a".repeat(64) } });
  gateEvent(store, feature.ref, { stage: "plan", path: feature.plan, type: "author_revision", unique: "only-revision", at: 2,
    data: { previous_revision_hash: "a".repeat(64), revision_hash: "b".repeat(64), author_revised: true } });
}

/**
 * A readable hld round plus an unsupported plan event. `appendOnce` reads the
 * row back and rejects version 2, so the version is changed after a valid insert.
 * Callers must not project a partial audit.
 */
export function seedCorrupt(world: Pick<AuditWorld, "store" | "root" | "alpha">): void {
  const feature = world.alpha;
  gateEvent(world.store, feature.ref, { stage: "hld", path: feature.hld, type: "round", unique: "good-round", at: 1,
    data: roundData(1, "approve", APPROVED, { same_runtime: false }) });
  gateEvent(world.store, feature.ref, { stage: "plan", path: feature.plan, type: "round", unique: "bad-round", at: 2,
    data: roundData(1, "approve", NIT, { same_runtime: false }) });
  const db = new DatabaseSync(join(world.root, ".maestro", "maestro.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const changed = Number(db.prepare("UPDATE gate_events SET version = 2 WHERE unique_key = ?").run("bad-round").changes);
    if (changed !== 1) throw new Error("could not store an unsupported gate event version");
  } finally { db.close(); }
}

export function seedRuns(world: AuditWorld): void {
  const rows = [
    [RUNS.alpha1, world.alpha.cwd, 10],
    [RUNS.beta1, world.beta.cwd, 20],
    [RUNS.alpha2, world.alpha.cwd, 30],
    [RUNS.plain, world.plain, 40],
    [RUNS.numbered, world.numbered, 50],
  ] as const;
  for (const [id, cwd, createdAt] of rows) {
    world.store.insertRun({
      id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
      brief_path: "b", checkout: world.root, cwd, timeout_s: 60, deadline_at: createdAt + 60_000,
      created_at: createdAt, status: "running",
    });
    world.store.insertAttempt({
      run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "local/qwen",
      argv: [], env: {}, mux: "none", log_path: "missing",
    });
  }
}

export const RUN_ORDER = [RUNS.alpha1, RUNS.beta1, RUNS.alpha2, RUNS.plain, RUNS.numbered];

export function runMaestro(world: AuditWorld, args: string[], cwd = world.root): Promise<{ code: number | null; stdout: string; stderr: string; json: unknown }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { cwd, env: world.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: unknown;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.end();
  });
}
