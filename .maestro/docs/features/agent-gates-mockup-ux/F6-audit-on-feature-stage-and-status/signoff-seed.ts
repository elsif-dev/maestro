#!/usr/bin/env node
/*
 * Disposable F6 sign-off data. Every path this helper writes lives under ROOT,
 * a fixed directory inside the OS temp dir that the companion signoff-seed.sh
 * owns and marks. F2 event shapes come from test/helpers/gate.ts via
 * audit-fixture.ts.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { seedBeta, seedComplete, expectedBeta, expectedComplete, type AuditFeature } from "../../../../../test/helpers/audit-fixture.ts";
import { initRepo } from "../../../../../test/helpers/git.ts";
import { CONFIG } from "../../../../../test/helpers/project.ts";
import { resolveRef } from "../../../../../src/feature/ref.ts";
import { openStore } from "../../../../../src/store/sqlite.ts";
import type { Store } from "../../../../../src/store/store.ts";

const HELPER = fileURLToPath(import.meta.url);
const SOURCE = resolve(dirname(HELPER), "../../../../..");
const BIN = join(SOURCE, "src", "cli", "bin.ts");
const TEMP = realpathSync(tmpdir());
const ROOT = process.env.F6_SIGNOFF_ROOT ?? join(TEMP, "maestro-f6-audit-signoff");
const MARKER = join(ROOT, ".f6-audit-signoff-marker");
const MARKER_VALUE = "maestro-f6-audit-signoff-v1\n";
const HOME_DIR = join(ROOT, "home");
const MAESTRO_HOME = join(ROOT, "maestro-home");
const AUDITED = join(ROOT, "audited");
const NO_RECORD = join(ROOT, "no-record");
const BASELINES = join(ROOT, "baselines");
const PRD_FILE = "2026-11-13-audit-demo.md";
const PRD = "audit-demo";

const CLI_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: HOME_DIR,
  MAESTRO_HOME,
  LANG: process.env.LANG ?? "C.UTF-8",
};

type Scenario = {
  cwd: string;
  args: string[];
};

const SCENARIOS: Record<string, Scenario> = {
  "stage-no-record": { cwd: join(NO_RECORD, "gamma"), args: ["feature", "stage"] },
  "status-unfiltered-no-record": { cwd: join(NO_RECORD, "repo"), args: ["status"] },
  "status-ids-no-record": { cwd: join(NO_RECORD, "repo"), args: ["status", "gamma-1", "plain-nr-1"] },
  "status-active-no-record": { cwd: join(NO_RECORD, "repo"), args: ["status", "--active"] },
};

type Built = {
  root: string;
  worktree: string;
  feature: AuditFeature;
};

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function real(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

/** Rejects symlinks, paths outside ROOT, and any overlap with the user's Maestro state. */
function assertSafe(path: string, label: string): void {
  const target = resolve(path);
  if (!within(ROOT, target)) throw new Error(`${label} is outside the sign-off root: ${target}`);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${label} is a symlink: ${path}`);
  const resolved = real(path);
  if (!within(ROOT, resolved)) throw new Error(`${label} resolves outside the sign-off root: ${resolved}`);
}

function safeRoot(): void {
  if (ROOT !== join(TEMP, "maestro-f6-audit-signoff") || !within(TEMP, ROOT)) throw new Error(`unsafe fixture root ${ROOT}; expected ${join(TEMP, "maestro-f6-audit-signoff")}`);
  if (lstatSync(ROOT, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing symlinked fixture root ${ROOT}`);
  if (existsSync(ROOT)) {
    if (!lstatSync(ROOT).isDirectory()) throw new Error(`fixture root is not a directory: ${ROOT}`);
    if (real(ROOT) !== ROOT || ROOT === sep) throw new Error(`refusing unresolved fixture root ${ROOT}`);
    if (!existsSync(MARKER) || readFileSync(MARKER, "utf8") !== MARKER_VALUE) throw new Error(`unmarked fixture root ${ROOT}`);
  }
  const protectedPaths = [
    join(homedir(), ".maestro"),
    join(homedir(), ".maestro", "leases.db"),
    join(SOURCE, ".maestro"),
    join(SOURCE, ".maestro", "maestro.db"),
    SOURCE,
  ];
  for (const path of protectedPaths) {
    const guarded = resolve(path);
    if (within(guarded, ROOT) || within(ROOT, guarded)) throw new Error(`fixture root overlaps protected path ${guarded}`);
  }
  for (const path of [HOME_DIR, MAESTRO_HOME, AUDITED, NO_RECORD, BASELINES, MARKER]) assertSafe(path, "fixture path");
  if (!existsSync(BIN)) throw new Error(`missing CLI entry point ${BIN}`);
}

function write(root: string, relativePath: string, text: string): void {
  const target = join(root, relativePath);
  assertSafe(target, "write target");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: CLI_ENV });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function prdText(): string {
  return `# Audit demo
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
| F3 | Gamma Gate | E1 | U | | |

## Out of scope
N

## Risks and open questions
R

### F1. Alpha Gate
### F2. Beta Gate
### F3. Gamma Gate
`;
}

function docText(title: string, id: string): string {
  return `# ${title}
**Status:** Draft
**Feature:** ${id} ${title} (#401)
**PRD:** .maestro/docs/prd/${PRD_FILE}@abc1234

## Global constraints

Fixture only.

## Waves

### Task 1. Fixture
`;
}

/** A main checkout plus one canonical feature worktree, both inside ROOT. */
function buildRepo(container: string, id: string, title: string, slug: string): Built {
  const root = join(container, "repo");
  const worktree = join(container, slug);
  assertSafe(root, "repository root");
  assertSafe(worktree, "worktree path");
  mkdirSync(root, { recursive: true });
  initRepo(root);
  git(root, "config", "user.name", "F6 signoff");
  git(root, "config", "user.email", "f6-signoff@example.invalid");
  write(root, ".maestro/config.yml", CONFIG);
  write(root, `.maestro/docs/prd/${PRD_FILE}`, prdText());
  const ref = resolveRef(root, `${PRD} ${id}`);
  const folder = ref.folder!;
  write(root, `${folder}/architecture.md`, docText("Architecture", id));
  write(root, `${folder}/qa-plan.md`, docText("QA Plan", id));
  write(root, `${folder}/plan.md`, docText("Plan", id));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  git(root, "worktree", "add", "-q", "-b", ref.branch, worktree, "HEAD");
  const feature: AuditFeature = {
    ref, cwd: worktree,
    hld: `${folder}/architecture.md`,
    qaPlan: `${folder}/qa-plan.md`,
    plan: `${folder}/plan.md`,
  };
  return { root, worktree, feature };
}

/** Fake runs with one attempt each; ids and cwds are the sign-off run IDs. */
function seedRuns(store: Store, checkout: string, rows: ReadonlyArray<readonly [string, string, number]>): void {
  for (const [id, cwd, createdAt] of rows) {
    if (store.getRun(id)) continue;
    store.insertRun({
      id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b",
      checkout, cwd, timeout_s: 60, deadline_at: createdAt + 60_000, created_at: createdAt, status: "running",
    });
    if (!store.getAttempt(id, 1)) store.insertAttempt({
      run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "local/qwen",
      argv: [], env: {}, mux: "none", log_path: "missing",
    });
  }
}

function runCli(cwd: string, args: string[]): string {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, env: CLI_ENV, encoding: "utf8" });
  if (result.status !== 0 || result.error) throw new Error(`node ${BIN} ${args.join(" ")} failed (${result.status}): ${result.error?.message ?? ""} ${result.stderr ?? ""} ${result.stdout ?? ""}`);
  return result.stdout;
}

/** Live clock/load readings are the only volatile part of a status response. */
function normalized(kind: string, raw: string): string {
  const value = JSON.parse(raw) as Record<string, any>;
  if (kind.startsWith("status-")) {
    const rows = (Array.isArray(value) ? value : value.runs) as Record<string, any>[] | undefined;
    for (const row of rows ?? []) delete row.duration_s;
    if (!Array.isArray(value)) {
      if (value.machine && typeof value.machine === "object" && value.machine.load && typeof value.machine.load === "object") {
        delete value.machine.load.load1;
        delete value.machine.load.freeMemBytes;
      }
      if (value.throughput && typeof value.throughput === "object") {
        delete value.throughput.asOf;
        delete value.throughput.windowStart;
      }
    }
  }
  return JSON.stringify(value);
}

function capture(name: string): void {
  const scenario = SCENARIOS[name]!;
  const target = join(BASELINES, `${name}.json`);
  assertSafe(target, "baseline path");
  writeFileSync(target, runCli(scenario.cwd, scenario.args));
}

function compare(name: string): void {
  const scenario = SCENARIOS[name]!;
  const baseline = join(BASELINES, `${name}.json`);
  if (!existsSync(baseline)) throw new Error(`missing baseline ${baseline}; run setup first`);
  const expected = normalized(name, readFileSync(baseline, "utf8"));
  const actual = normalized(name, runCli(scenario.cwd, scenario.args));
  if (actual === expected) {
    console.log(`${name}: byte-identical to ${baseline}`);
    return;
  }
  console.error(`${name}: differs from ${baseline}`);
  console.error(`expected ${expected}`);
  console.error(`actual   ${actual}`);
  process.exitCode = 1;
}

function printExpectation(name: string, path: string, value: unknown): void {
  assertSafe(path, "expectation path");
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
  console.log(`  expected ${name}: ${path}`);
}

function instructions(alpha: Built, beta: Built, gamma: Built): void {
  const env = `HOME='${HOME_DIR}' MAESTRO_HOME='${MAESTRO_HOME}'`;
  const run = (cwd: string, args: string[]) => `${env} node '${BIN}' ${args.join(" ")}    # cwd: ${cwd}`;
  console.log(`# F6 audit sign-off; every path below belongs to ${ROOT}`);
  console.log(`# helper: ${HELPER}    reset: bash ${join(SOURCE, ".maestro/docs/features/agent-gates-mockup-ux/F6-audit-on-feature-stage-and-status/signoff-seed.sh")} --reset`);
  console.log(`# audited store: ${join(AUDITED, "repo", ".maestro", "maestro.db")}`);
  console.log(`# no-record store: ${join(NO_RECORD, "repo", ".maestro", "maestro.db")}`);
  console.log(`# run IDs: audited = alpha-1, beta-1, alpha-2, beta-2, plain-1; no-record = gamma-1, gamma-2, plain-nr-1`);
  console.log("");
  console.log(`# S2 feature stage: approved + findings, failed round, blocked escalation, human verdict, same-runtime`);
  console.log(`# ${alpha.feature.ref.key} / ${alpha.feature.ref.branch}`);
  console.log(run(alpha.worktree, ["feature", "stage"]));
  console.log(`# ${beta.feature.ref.key} / ${beta.feature.ref.branch}`);
  console.log(run(beta.worktree, ["feature", "stage"]));
  printExpectation("alpha audit", join(BASELINES, "expected-alpha-audit.json"), expectedComplete(alpha.feature));
  printExpectation("beta audit", join(BASELINES, "expected-beta-audit.json"), expectedBeta(beta.feature));
  console.log("# expect audit last, hld/qa-plan/plan order, failed stays failed, human verdict current");
  console.log("");
  console.log(`# S3 no-record feature stage (audit key absent)`);
  console.log(`# ${gamma.feature.ref.key} / ${gamma.feature.ref.branch}`);
  console.log(run(gamma.worktree, ["feature", "stage"]));
  console.log(`node '${HELPER}' compare stage-no-record    # byte comparison against ${join(BASELINES, "stage-no-record.json")}`);
  console.log("");
  console.log("# S4 unfiltered status: one audit per feature in first-seen run order; plain-1 contributes none");
  console.log(run(join(AUDITED, "repo"), ["status"]));
  console.log("# expect audits[0].feature_key = audit-demo/F1-alpha-gate, audits[1].feature_key = audit-demo/F2-beta-gate");
  console.log("");
  console.log("# S5 filtered status: array response; audit only on the first returned row per feature");
  console.log(run(join(AUDITED, "repo"), ["status", "alpha-2", "plain-1", "beta-1", "alpha-1", "beta-2"]));
  console.log("# expect row 1 (alpha-2) and row 3 (beta-1) to carry audit; alpha-1/beta-2/plain-1 do not");
  console.log(run(join(AUDITED, "repo"), ["status", "--active"]));
  console.log("# --active orders by created_at: expect row 1 (alpha-1) and row 2 (beta-1) to carry audit; alpha-2/beta-2/plain-1 do not");
  console.log("");
  console.log("# S6 no-record status: no audits/audit keys; byte comparison against captured baselines");
  console.log(run(join(NO_RECORD, "repo"), ["status"]));
  console.log(run(join(NO_RECORD, "repo"), ["status", "gamma-1", "plain-nr-1"]));
  console.log(run(join(NO_RECORD, "repo"), ["status", "--active"]));
  for (const name of ["status-unfiltered-no-record", "status-ids-no-record", "status-active-no-record"]) {
    console.log(`node '${HELPER}' compare ${name}    # byte comparison against ${join(BASELINES, `${name}.json`)}`);
  }
  console.log("# comparison normalizes only run duration_s, machine.load.load1, machine.load.freeMemBytes, throughput.asOf and throughput.windowStart");
  console.log("");
  console.log("# S8 CLI/MCP parity and unknown-run rejection (no live service needed)");
  console.log(`cd '${SOURCE}' && npm run test:file -- test/cli/mcp.test.ts test/feature/surface.test.ts test/cli/feature.test.ts test/cli/cli.test.ts`);
  console.log("# MCP parity tests: F6 audit S2 S8 MCP feature_stage...; S4 S8 MCP status...; S5 S8 MCP status...; S6 MCP no-record status...");
  console.log(`# CLI unknown run: ${env} node '${BIN}' status missing-audit-run    # expect: unknown run missing-audit-run`);
  console.log("");
  console.log(`# Refs: ${alpha.feature.ref.key}, ${beta.feature.ref.key}, ${gamma.feature.ref.key}`);
}

function setup(): void {
  safeRoot();
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME_DIR, { recursive: true });
  mkdirSync(MAESTRO_HOME, { recursive: true });
  mkdirSync(BASELINES, { recursive: true });
  assertSafe(MARKER, "marker path");
  writeFileSync(MARKER, MARKER_VALUE);

  const alpha = buildRepo(AUDITED, "F1", "Alpha Gate", "alpha");
  const beta = buildRepo(AUDITED, "F2", "Beta Gate", "beta");
  const gamma = buildRepo(NO_RECORD, "F3", "Gamma Gate", "gamma");

  const auditedStorePath = join(AUDITED, "repo", ".maestro", "maestro.db");
  assertSafe(auditedStorePath, "audited store");
  const auditedStore = openStore(auditedStorePath);
  try {
    seedComplete(auditedStore, alpha.feature);
    seedBeta(auditedStore, beta.feature);
    seedRuns(auditedStore, alpha.root, [
      ["alpha-1", alpha.worktree, 10],
      ["beta-1", beta.worktree, 20],
      ["alpha-2", alpha.worktree, 30],
      ["beta-2", beta.worktree, 40],
      ["plain-1", alpha.root, 50],
    ]);
  } finally { auditedStore.close(); }

  const noRecordStorePath = join(NO_RECORD, "repo", ".maestro", "maestro.db");
  assertSafe(noRecordStorePath, "no-record store");
  const noRecordStore = openStore(noRecordStorePath);
  try {
    seedRuns(noRecordStore, gamma.root, [
      ["gamma-1", gamma.worktree, 10],
      ["gamma-2", gamma.worktree, 20],
      ["plain-nr-1", gamma.root, 30],
    ]);
  } finally { noRecordStore.close(); }

  for (const name of Object.keys(SCENARIOS)) capture(name);
  instructions(alpha, beta, gamma);
}

function main(): void {
  const command = process.argv[2];
  if (command === "setup" && process.argv.length === 3) { setup(); return; }
  if (command === "compare" && process.argv.length === 4 && Object.hasOwn(SCENARIOS, process.argv[3]!)) {
    safeRoot();
    compare(process.argv[3]!);
    return;
  }
  throw new Error(`Usage: node ${HELPER} setup | compare <${Object.keys(SCENARIOS).join("|")}>`);
}

main();
