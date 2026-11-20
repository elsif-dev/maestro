#!/usr/bin/env node
/*
 * Disposable F7 sign-off data. Every path this helper writes lives under ROOT,
 * a fixed directory inside the OS temp dir that signoff-seed.sh owns and marks.
 * The helper seeds F2 events, a session marker, prepared rows and removable
 * worktrees only: finalize must create the capture rows and audit-capture steps.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../../../../src/config/load.ts";
import type { Ctx } from "../../../../../src/dispatch/launch.ts";
import { featureAudit } from "../../../../../src/feature/audit.ts";
import { resolveRef, type FeatureRef } from "../../../../../src/feature/ref.ts";
import { reportThroughput } from "../../../../../src/lease/throughput.ts";
import { noneMux } from "../../../../../src/mux/none.ts";
import { readMounts } from "../../../../../src/runner/procs.ts";
import type { SessionDeps } from "../../../../../src/session/deps.ts";
import { buildSummary } from "../../../../../src/session/summary.ts";
import { wrapupFinalize, wrapupPrepare, wrapupSummary } from "../../../../../src/session/wrapup.ts";
import { openStore } from "../../../../../src/store/sqlite.ts";
import type { Store } from "../../../../../src/store/store.ts";
import { git, namedWorktreePath } from "../../../../../src/worktree/worktree.ts";
import { ESCALATION, gateEvent, HUMAN_APPROVED_REASON } from "../../../../../test/helpers/audit-fixture.ts";
import { fakeGh, type FakeGhIssue } from "../../../../../test/helpers/fake-gh.ts";
import { initRepo } from "../../../../../test/helpers/git.ts";
import { CONFIG, upProbe } from "../../../../../test/helpers/project.ts";

const HELPER = fileURLToPath(import.meta.url);
const SOURCE = resolve(dirname(HELPER), "../../../../..");
const TEMP = realpathSync(tmpdir());
const FIXTURE = "maestro-f7-audit-wrapup-signoff";
const ROOT = process.env.F7_SIGNOFF_ROOT ?? join(TEMP, FIXTURE);
const MARKER = join(ROOT, ".f7-audit-wrapup-signoff-marker");
const MARKER_VALUE = "maestro-f7-audit-wrapup-signoff-v1";
const REAL_HOME = join(ROOT, ".f7-audit-wrapup-real-home");
const HOME_DIR = join(ROOT, "home");
const MAESTRO_HOME = join(ROOT, "maestro-home");
const GH_BIN = join(ROOT, "gh-bin");
const AUDITED = join(ROOT, "audited");
const NO_RECORD = join(ROOT, "no-record");
const BASELINES = join(ROOT, "baselines");
const BASELINE = join(BASELINES, "no-audit-buildSummary.txt");
const MANIFEST = join(ROOT, "manifest.json");
const PRD = "audit-demo";
const PRD_FILE = "2026-11-13-audit-demo.md";
const PRD_MARKER = `PRD: .maestro/docs/prd/${PRD_FILE}@abc1234`;
const FIXED_START = 1_794_470_400_000; // 2026-11-12T08:00:00.000Z
const FIXED_NOW = 1_794_472_200_000; // 2026-11-12T08:30:00.000Z
const HOSTILE = "line1\nline2 # * _ [ ] ( ) ` < > | \\ end";
const NETWORK_FS = new Set(["nfs", "nfs4", "cifs", "smb3", "fuse.sshfs", "fuse.rclone", "smbfs", "afpfs", "webdav", "osxfuse", "macfuse", "fusefs", "ftp"]);

const ENV: Record<string, string> = {
  PATH: `${GH_BIN}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  HOME: HOME_DIR,
  MAESTRO_HOME,
  LANG: process.env.LANG ?? "C.UTF-8",
};

type SessionEntry = { sessionId: number; prepareSeq: number; repo: string; store: string; paths: Record<string, string> };
type Manifest = { audited: SessionEntry; noRecord: SessionEntry; baseline: string; ghBin: string };
type EventData = Record<string, unknown>;

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function real(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

/** Reject symlinks, paths outside ROOT, and any overlap with the user's Maestro state. */
function assertSafe(path: string, label: string): void {
  const target = resolve(path);
  if (!within(ROOT, target)) throw new Error(`${label} is outside the sign-off root: ${target}`);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${label} is a symlink: ${path}`);
  const resolved = real(path);
  if (!within(ROOT, resolved)) throw new Error(`${label} resolves outside the sign-off root: ${resolved}`);
}

/** Same mount classification as assertMount in src/lease/db.ts, applied to a store path. */
function assertLocalMount(path: string, label: string): void {
  const mounts = readMounts();
  if (mounts === null) throw new Error(`${label} has an unverified filesystem (mounts unreadable)`);
  const decoded = (value: string) => value.replace(/\\([0-7]{3})/g, (_match, oct: string) => String.fromCharCode(parseInt(oct, 8)));
  const target = resolve(path);
  let best: { point: string; type: string } | undefined;
  for (const line of mounts.split("\n")) {
    const fields = line.split(" ");
    if (fields.length < 3) continue;
    const point = resolve(decoded(fields[1]!));
    if ((target === point || target.startsWith(point.endsWith("/") ? point : point + "/")) && (!best || point.length > best.point.length)) {
      best = { point, type: fields[2]! };
    }
  }
  const type = best?.type ?? "unknown";
  if (!best || NETWORK_FS.has(type)) throw new Error(`${label} is on a non-local or unverified filesystem (${type})`);
}

function safeRoot(): void {
  if (ROOT !== join(TEMP, FIXTURE) || !within(TEMP, ROOT)) throw new Error(`unsafe fixture root ${ROOT}; expected ${join(TEMP, FIXTURE)}`);
  if (lstatSync(ROOT, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing symlinked fixture root ${ROOT}`);
  if (existsSync(ROOT)) {
    if (!lstatSync(ROOT).isDirectory()) throw new Error(`fixture root is not a directory: ${ROOT}`);
    if (real(ROOT) !== ROOT || ROOT === sep) throw new Error(`refusing unresolved fixture root ${ROOT}`);
    if (!existsSync(MARKER) || readFileSync(MARKER, "utf8") !== MARKER_VALUE) throw new Error(`unmarked fixture root ${ROOT}`);
  }
  // The printed follow-up commands point HOME at the fixture. Remember the real
  // home at setup time so the protected paths stay the operator's, not ours.
  const protectedHome = existsSync(REAL_HOME) ? readFileSync(REAL_HOME, "utf8").trim() : homedir();
  const protectedPaths = [
    join(protectedHome, ".maestro"),
    join(protectedHome, ".maestro", "leases.db"),
    join(SOURCE, ".maestro"),
    join(SOURCE, ".maestro", "maestro.db"),
    SOURCE,
  ];
  for (const path of protectedPaths) {
    const guarded = resolve(path);
    if (within(guarded, ROOT) || within(ROOT, guarded)) throw new Error(`fixture root overlaps protected path ${guarded}`);
  }
  for (const path of [HOME_DIR, MAESTRO_HOME, GH_BIN, AUDITED, NO_RECORD, BASELINES, MARKER, REAL_HOME, MANIFEST]) assertSafe(path, "fixture path");
  assertLocalMount(ROOT, "fixture root");
}

function write(root: string, relativePath: string, text: string): void {
  const target = join(root, relativePath);
  assertSafe(target, "write target");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

function gitRaw(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: ENV }).trim();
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
| F3 | Quiet Gate | E1 | U | | |

## Out of scope
N

## Risks and open questions
R

### F1. Alpha Gate
- Given x When y Then z
### F2. Beta Gate
- Given x When y Then z
### F3. Quiet Gate
- Given x When y Then z
`;
}

function docText(title: string, id: string): string {
  return `# ${title}
**Status:** Draft
**Feature:** ${id} ${title} (#${id.slice(1)})
**PRD:** .maestro/docs/prd/${PRD_FILE}@abc1234

## Global constraints

Fixture only.

## Waves

### Task 1. Fixture
`;
}

function storePath(repo: string): string {
  const path = join(repo, ".maestro", "maestro.db");
  assertSafe(path, "SQLite store");
  assertLocalMount(path, "SQLite store");
  return path;
}

function buildCheckout(container: string): string {
  const repo = join(container, "repo");
  assertSafe(repo, "checkout root");
  mkdirSync(repo, { recursive: true });
  initRepo(repo);
  gitRaw(repo, "config", "user.name", "F7 signoff");
  gitRaw(repo, "config", "user.email", "f7-signoff@example.invalid");
  write(repo, ".maestro/config.yml", `${CONFIG}\nissue_tracker: {kind: github, repo: o/r}\n`);
  write(repo, `.maestro/docs/prd/${PRD_FILE}`, prdText());
  for (const [id, title] of [["F1", "Alpha Gate"], ["F2", "Beta Gate"], ["F3", "Quiet Gate"]] as const) {
    const folder = resolveRef(repo, `${PRD} ${id}`).folder!;
    for (const [file, heading] of [["architecture.md", "Architecture"], ["qa-plan.md", "QA Plan"], ["plan.md", "Plan"]] as const) {
      write(repo, `${folder}/${file}`, docText(heading, id));
    }
  }
  gitRaw(repo, "add", "-A");
  gitRaw(repo, "commit", "-qm", "f7 signoff init");
  return repo;
}

function stagePath(ref: FeatureRef, file: string): string {
  return `${ref.folder}/${file}`;
}

function roundData(round: number, outcome: string, findings: EventData[], strongest: string, extra: EventData = {}): EventData {
  return {
    round_number: round,
    revision_hash: "f7".repeat(32),
    critic_run_id: "f7-critic",
    author_run_id: "f7-author",
    findings,
    ...(outcome === "failed" ? {} : { strongest_objection: strongest }),
    outcome,
    attempts: [{ run_id: "f7-critic", outcome: outcome === "failed" ? "failed" : "complete" }],
    ...extra,
  };
}

function seedEvents(store: Store, repo: string): { alpha: FeatureRef; beta: FeatureRef; quiet: FeatureRef } {
  const alpha = resolveRef(repo, `${PRD} F1`);
  const beta = resolveRef(repo, `${PRD} F2`);
  const quiet = resolveRef(repo, `${PRD} F3`);
  gateEvent(store, alpha, { stage: "plan", path: stagePath(alpha, "plan.md"), type: "round", unique: "f7-plan-round-1", at: 1,
    data: roundData(1, "blocked", [{ text: "The result is incorrect.", blocking: true, reason: "correctness" }], "Rollback completion has no observable check.", { same_runtime: true }) });
  gateEvent(store, alpha, { stage: "plan", path: stagePath(alpha, "plan.md"), type: "author_revision", unique: "f7-plan-revision", at: 2,
    data: { previous_revision_hash: "a".repeat(64), revision_hash: "b".repeat(64), author_revised: true } });
  gateEvent(store, alpha, { stage: "plan", path: stagePath(alpha, "plan.md"), type: "round", unique: "f7-plan-round-2", at: 3,
    data: roundData(2, "blocked", [{ text: "The plan cannot be tested.", blocking: true, reason: "untestable_plan" }], "The checklist may not be followed.", { revision_hash: "b".repeat(64), same_runtime: false }) });
  gateEvent(store, alpha, { stage: "plan", path: stagePath(alpha, "plan.md"), type: "escalation", unique: "f7-plan-escalation", at: 4,
    data: { ...ESCALATION, revision_hash: "b".repeat(64) } });
  gateEvent(store, alpha, { stage: "plan", path: stagePath(alpha, "plan.md"), type: "human_verdict", unique: "f7-plan-human", at: 5,
    data: { revision_hash: "b".repeat(64), verdict: "approve", reason: HUMAN_APPROVED_REASON, source: "escalated" } });
  gateEvent(store, alpha, { stage: "plan", path: stagePath(alpha, "plan.md"), type: "human_path", unique: "f7-plan-human-path", at: 6,
    data: { revision_hash: "b".repeat(64), reason: HUMAN_APPROVED_REASON } });
  gateEvent(store, alpha, { stage: "qa-plan", path: stagePath(alpha, "qa-plan.md"), type: "round", unique: "f7-qa-round-1", at: 7,
    data: roundData(1, "failed", [], "", { failure_reason: "Both critic launches failed." }) });
  // Approved hld with a non-blocking finding and same-runtime evidence.
  gateEvent(store, alpha, { stage: "hld", path: stagePath(alpha, "architecture.md"), type: "round", unique: "f7-hld-round-1", at: 8,
    data: roundData(1, "approve", [{ text: "Polish wording.", blocking: false }], "Wording is imprecise.", { same_runtime: true }) });
  // Second feature: untrusted Markdown/newlines in finding, objection, positions and reason.
  gateEvent(store, beta, { stage: "plan", path: stagePath(beta, "plan.md"), type: "round", unique: "f7-beta-plan-round", at: 1,
    data: roundData(1, "blocked", [{ text: HOSTILE, blocking: true, reason: "correctness" }], HOSTILE, { same_runtime: false }) });
  gateEvent(store, beta, { stage: "plan", path: stagePath(beta, "plan.md"), type: "escalation", unique: "f7-beta-escalation", at: 2,
    data: { author_position: HOSTILE, critic_position: HOSTILE, open_blocking_findings: [HOSTILE], strongest_objection: HOSTILE, revision_hash: "f7".repeat(32) } });
  gateEvent(store, beta, { stage: "plan", path: stagePath(beta, "plan.md"), type: "human_verdict", unique: "f7-beta-human", at: 3,
    data: { revision_hash: "f7".repeat(32), verdict: "approve", reason: HOSTILE, source: "escalated" } });
  // Quiet has no reportable F2 record.
  if (featureAudit(store, quiet)) throw new Error("fixture: quiet feature unexpectedly has an audit");
  return { alpha, beta, quiet };
}

function addWorktree(store: Store, repo: string, branch: string, issue?: string): string {
  const path = namedWorktreePath(repo, branch);
  assertSafe(path, "worktree path");
  mkdirSync(dirname(path), { recursive: true });
  gitRaw(repo, "worktree", "add", "-q", "-b", branch, path, "HEAD");
  store.muxState.set("worktree", path, JSON.stringify({ mux: "none", ref: null, links: [], ...(issue ? { issue } : {}) }));
  return path;
}

function issue(number: number, body: string): FakeGhIssue {
  return {
    id: 1000 + number, number, title: `Issue ${number}`, body, state: "open", labels: ["feature"], type: null,
    html_url: `https://github.com/o/r/issues/${number}`,
  };
}

function installGh(): void {
  fakeGh(GH_BIN, {
    labels: [{ name: "feature", color: "ededed", description: "feature" }],
    issues: [
      issue(42, `${PRD_MARKER} F1`),
      issue(43, `${PRD_MARKER} F2`),
    ],
    nextNumber: 1000,
  });
}

function startSession(store: Store, repo: string): number {
  return store.session.start({ mainSha: gitRaw(repo, "rev-parse", "HEAD"), startedAt: FIXED_START });
}

/** WrapupPrepare writes the numbered prepared snapshot; no captures or capture steps exist yet. */
async function prepare(store: Store, ctx: Ctx, deps: SessionDeps): Promise<{ sessionId: number; prepareSeq: number }> {
  const result = await wrapupPrepare(deps, ctx);
  if ("busy" in result) throw new Error("fixture: wrapupPrepare returned busy");
  const captures = store.session.captures(result.sessionId, result.prepareSeq);
  if (captures.length) throw new Error("fixture: setup must not seed capture rows");
  for (const path of result.worktrees.map((row) => row.path)) {
    if (store.session.stepState(result.sessionId, `audit-capture:${result.prepareSeq}`, path)) throw new Error("fixture: setup must not seed audit-capture steps");
  }
  return { sessionId: result.sessionId, prepareSeq: result.prepareSeq };
}

function sessionContext(repo: string, store: Store): { ctx: Ctx; deps: SessionDeps } {
  const cfg = loadConfig(repo, ENV);
  const mux = {
    ...noneMux({ runsDir: join(repo, ".maestro", "runs"), store }),
    findController: async () => ({ state: "absent" as const }),
  };
  const ctx: Ctx = { cfg, store, mux, probe: upProbe, now: () => FIXED_NOW, env: ENV, self: [process.execPath, join(SOURCE, "src", "cli", "bin.ts")] };
  const deps: SessionDeps = {
    mux,
    queueDriver: { status: async () => ({ entries: [], queue: [], lock: null, driver: { state: "idle" as const } }), resume: async () => { throw new Error("queue resume must not run in sign-off"); }, stop: async () => ({ outcome: "stopped" }) },
    git,
    clock: { now: () => FIXED_NOW, sleep: async () => {} },
    startWork: async () => { throw new Error("startWork must not run in sign-off"); },
  };
  return { ctx, deps };
}

/** buildSummary with no audit input on the fixed no-record fixture; the S2 byte oracle. */
function noRecordBody(ctx: Ctx, store: Store, sessionId: number, withCaptures: boolean): string {
  const marker = store.session.get(sessionId)!;
  const prepared = store.session.getPrepare(sessionId, marker.prepareSeq);
  const worktrees = prepared.map((row) => ({ path: row.path, branch: row.branch, status: row.status }));
  const activity = { done: true, note: "tracker not configured; PR client not configured", touchedIssues: [] };
  const throughput = reportThroughput({ store, now: ctx.now }, marker);
  return buildSummary(ctx, {
    marker, worktrees, outcomes: store.session.outcomes(sessionId), activity, throughput,
    ...(withCaptures ? { capturedAudits: store.session.captures(sessionId, marker.prepareSeq).map((row) => ({ path: row.path, audit: row.audit })) } : {}),
  }).body;
}

function readManifest(): Manifest {
  safeRoot();
  if (!existsSync(MANIFEST)) throw new Error(`missing manifest ${MANIFEST}; run setup first`);
  return JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest;
}

function entryFor(manifest: Manifest, sessionId: number): SessionEntry {
  const entry = [manifest.audited, manifest.noRecord].find((item) => item.sessionId === sessionId);
  if (!entry) throw new Error(`unknown sign-off session ${sessionId}`);
  return entry;
}

function openSession(entry: SessionEntry): { store: Store; ctx: Ctx; deps: SessionDeps } {
  assertSafe(entry.store, "SQLite store");
  assertLocalMount(entry.store, "SQLite store");
  const store = openStore(entry.store);
  const { ctx, deps } = sessionContext(entry.repo, store);
  return { store, ctx, deps };
}

async function finalize(sessionId: number, cursor?: string): Promise<void> {
  const manifest = readManifest();
  const entry = entryFor(manifest, sessionId);
  const { store, ctx, deps } = openSession(entry);
  const log: string[] = [];
  const started = store.session.stepStarted.bind(store.session);
  store.session.stepStarted = (id: number, step: string, key: string, at: number) => {
    if (step.startsWith("audit-capture:")) log.push(`capture:${key}`);
    else if (step === "remove") log.push(`remove:${key}`);
    else if (step === "runs") log.push(`stop:${key}`);
    else if (step === "commit") log.push(`commit:${key}`);
    started(id, step, key, at);
  };
  try {
    const prepared = store.session.getPrepare(sessionId, entry.prepareSeq);
    const livePaths = prepared.filter((row) => row.status === "live").map((row) => row.path);
    const outcomes = Object.fromEntries(livePaths.map((path) => [path, "safe"])) as Record<string, "safe">;
    const result = await wrapupFinalize(deps, ctx, { sessionId, prepareSeq: entry.prepareSeq, outcomes, ...(cursor ? { cursor } : {}) });
    const logPath = join(ROOT, `finalize-${sessionId}.log`);
    assertSafe(logPath, "finalize log");
    writeFileSync(logPath, `${log.join("\n")}\n`);
    const firstRemove = log.findIndex((line) => line.startsWith("remove:"));
    const lateCaptures = firstRemove < 0 ? [] : log.filter((line, index) => line.startsWith("capture:") && index > firstRemove);
    console.log(`finalize ${sessionId}: ${JSON.stringify(result)}`);
    console.log(`step log: ${logPath}`);
    console.log(`capture-before-remove: ${lateCaptures.length === 0 ? "ok" : `FAILED ${lateCaptures.join(", ")}`}`);
    if (lateCaptures.length) process.exitCode = 1;
    for (const path of prepared.map((row) => row.path)) {
      const state = store.session.captures(sessionId, entry.prepareSeq).find((row) => row.path === path);
      console.log(`  capture ${path}: ${state?.state ?? "missing"}`);
    }
  } finally { store.close(); }
}

async function summary(sessionId: number): Promise<void> {
  const manifest = readManifest();
  const entry = entryFor(manifest, sessionId);
  const { store, ctx, deps } = openSession(entry);
  try {
    const result = await wrapupSummary(deps, ctx, { sessionId });
    if (!("docPath" in result) || !result.docPath || !existsSync(result.docPath)) throw new Error(`summary did not write a doc: ${JSON.stringify(result)}`);
    console.log(`summary ${sessionId}: ${result.docPath}`);
    console.log(readFileSync(result.docPath, "utf8"));
  } finally { store.close(); }
}

function compareNoAudit(): void {
  const manifest = readManifest();
  const entry = manifest.noRecord;
  const { store, ctx } = openSession(entry);
  try {
    const expected = readFileSync(BASELINE, "utf8");
    const fresh = noRecordBody(ctx, store, entry.sessionId, false);
    const withCaptures = noRecordBody(ctx, store, entry.sessionId, true);
    const doc = join(entry.repo, ".maestro", "docs", "sessions", "2026-11-12-0830.md");
    const generated = existsSync(doc) ? readFileSync(doc, "utf8") : undefined;
    const checks = [
      ["buildSummary no-audit fixture", expected === fresh],
      ["captured no-audit rows add no bytes", expected === withCaptures],
      ["wrapup summary doc", generated === expected],
    ] as const;
    for (const [label, ok] of checks) console.log(`${label}: ${ok ? "byte-identical" : "DIFFERS"} (${BASELINE})`);
    if (generated !== undefined && generated !== expected) console.error(`generated ${doc} differs from baseline`);
    if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
  } finally { store.close(); }
}

function instructions(manifest: Manifest): void {
  const env = `HOME='${HOME_DIR}' MAESTRO_HOME='${MAESTRO_HOME}'`;
  const node = (args: string) => `${env} node '${HELPER}' ${args}`;
  console.log(`# F7 audit-in-wrapup sign-off; every path below belongs to ${ROOT}`);
  console.log(`# setup: bash '${join(SOURCE, ".maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/signoff-seed.sh")}'`);
  console.log(`# reset: bash '${join(SOURCE, ".maestro/docs/features/agent-gates-mockup-ux/F7-audit-in-session-wrapup/signoff-seed.sh")}' --reset`);
  console.log(`# fake gh: ${GH_BIN} (no account, network, model CLI or live mux)`);
  console.log("");
  console.log(`# S1/S3/S6 audited session ${manifest.audited.sessionId}, prepareSeq ${manifest.audited.prepareSeq}, store ${manifest.audited.store}`);
  for (const [label, path] of Object.entries(manifest.audited.paths)) console.log(`#   ${label}: ${path}`);
  console.log(`# ${node(`finalize ${manifest.audited.sessionId}`)}`);
  console.log(`# expect capture:<path> for every prepared path before any remove:<path>; see ${join(ROOT, `finalize-${manifest.audited.sessionId}.log`)}`);
  console.log(`# ${node(`summary ${manifest.audited.sessionId}`)}`);
  console.log(`# expected summary: ${join(manifest.audited.repo, ".maestro", "docs", "sessions", "2026-11-12-0830.md")}`);
  console.log("# expect ## Plan-gate audits immediately after ## Worktrees, one ### heading per exact feature key, two keys, one heading for the duplicate F1 worktree");
  console.log("# expect the escalated plan to show author/critic positions, open blocking findings and strongest objection after the rounds");
  console.log("# expect untrusted finding/objection/position/reason text flattened and escaped (no raw newlines, no injected headings)");
  console.log("# expect the F3 worktree and the unresolved #404 path to add no audit prose");
  console.log("");
  console.log(`# S2 no-record session ${manifest.noRecord.sessionId}, prepareSeq ${manifest.noRecord.prepareSeq}, store ${manifest.noRecord.store}`);
  for (const [label, path] of Object.entries(manifest.noRecord.paths)) console.log(`#   ${label}: ${path}`);
  console.log(`# ${node(`finalize ${manifest.noRecord.sessionId}`)}`);
  console.log(`# ${node(`summary ${manifest.noRecord.sessionId}`)}`);
  console.log(`# expected summary: ${join(manifest.noRecord.repo, ".maestro", "docs", "sessions", "2026-11-12-0830.md")}`);
  console.log(`# ${node("compare-no-audit")}`);
  console.log(`# baseline bytes: ${BASELINE} (buildSummary with no audit input on the fixed no-record fixture)`);
  console.log("# expect byte-identical for the fixture, for captured no-audit rows, and for the written summary; no heading or blank-line change");
  console.log("");
  console.log(`# refs: ${manifest.audited.paths["F1 alpha"] ?? ""} -> F1, F2 -> Beta Gate, F3 -> Quiet Gate; issue #42 -> F1, #43 -> F2, #404 -> unresolved`);
  console.log(`# sessions: audited=${manifest.audited.sessionId} no-record=${manifest.noRecord.sessionId}`);
}

async function setup(): Promise<void> {
  safeRoot();
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  assertSafe(MARKER, "marker path");
  writeFileSync(MARKER, MARKER_VALUE);
  assertSafe(REAL_HOME, "real-home record");
  writeFileSync(REAL_HOME, `${process.env.HOME ?? homedir()}\n`);
  for (const dir of [HOME_DIR, MAESTRO_HOME, GH_BIN, AUDITED, NO_RECORD, BASELINES]) {
    assertSafe(dir, "fixture directory");
    mkdirSync(dir, { recursive: true });
  }
  installGh();

  const auditedRepo = buildCheckout(AUDITED);
  const auditedStore = openStore(storePath(auditedRepo));
  let manifest: Manifest;
  try {
    const refs = seedEvents(auditedStore, auditedRepo);
    const paths: Record<string, string> = {};
    paths["F1 alpha"] = addWorktree(auditedStore, auditedRepo, refs.alpha.branch);
    paths["F1 duplicate (issue #42)"] = addWorktree(auditedStore, auditedRepo, "feat/audit-demo-f1-linked", "#42");
    paths["F2 beta"] = addWorktree(auditedStore, auditedRepo, refs.beta.branch);
    paths["F2 issue fallback (#43)"] = addWorktree(auditedStore, auditedRepo, "feat/audit-demo-from-issue", "#43");
    paths["F3 no record"] = addWorktree(auditedStore, auditedRepo, refs.quiet.branch);
    paths["unresolved (#404)"] = addWorktree(auditedStore, auditedRepo, "feat/audit-demo-unresolved", "#404");
    const start = startSession(auditedStore, auditedRepo);
    const { ctx, deps } = sessionContext(auditedRepo, auditedStore);
    const audited = await prepare(auditedStore, ctx, deps);
    if (audited.sessionId !== start) throw new Error("fixture: audited session id mismatch");
    const auditedEntry: SessionEntry = { ...audited, repo: auditedRepo, store: storePath(auditedRepo), paths };

    const noRecordRepo = buildCheckout(NO_RECORD);
    const noRecordStore = openStore(storePath(noRecordRepo));
    let noRecordEntry: SessionEntry;
    try {
      const quietRef = resolveRef(noRecordRepo, `${PRD} F3`);
      const quietPaths = { "F3 no record": addWorktree(noRecordStore, noRecordRepo, quietRef.branch) };
      // Keep session ids distinct across the two disposable stores so the printed
      // finalize/summary commands need no extra selector.
      startSession(noRecordStore, noRecordRepo);
      const start = startSession(noRecordStore, noRecordRepo);
      const noRecordCtx = sessionContext(noRecordRepo, noRecordStore);
      const noRecord = await prepare(noRecordStore, noRecordCtx.ctx, noRecordCtx.deps);
      if (noRecord.sessionId !== start) throw new Error("fixture: no-record session id mismatch");
      noRecordEntry = { ...noRecord, repo: noRecordRepo, store: storePath(noRecordRepo), paths: quietPaths };
      assertSafe(BASELINE, "baseline path");
      writeFileSync(BASELINE, noRecordBody(noRecordCtx.ctx, noRecordStore, noRecord.sessionId, false));
    } finally { noRecordStore.close(); }

    manifest = { audited: auditedEntry, noRecord: noRecordEntry, baseline: BASELINE, ghBin: GH_BIN };
    assertSafe(MANIFEST, "manifest path");
    writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
  } finally { auditedStore.close(); }

  console.log(`setup ${ROOT}`);
  instructions(manifest);
}

async function main(): Promise<void> {
  const [command, arg, cursor] = process.argv.slice(2);
  if (command === "setup" && arg === undefined) { await setup(); return; }
  if (command === "finalize" && arg !== undefined && (cursor === undefined || /^\d+$/.test(cursor))) {
    await finalize(Number(arg), cursor); return;
  }
  if (command === "summary" && arg !== undefined && cursor === undefined) { await summary(Number(arg)); return; }
  if (command === "compare-no-audit" && arg === undefined) { compareNoAudit(); return; }
  if (command === "instructions" && arg === undefined) { instructions(readManifest()); return; }
  throw new Error(`Usage: node ${HELPER} setup | finalize <sessionId> [cursor] | summary <sessionId> | compare-no-audit | instructions`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
