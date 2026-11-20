#!/usr/bin/env node
/*
 * Disposable F8 agent-gates sign-off data. Every path this helper writes
 * lives under ROOT, a fixed directory inside the OS temp dir that the
 * companion signoff-seed.sh owns and marks. Pattern copied from
 * ../F6-audit-on-feature-stage-and-status/signoff-seed.ts. F2 event shapes
 * for the verdict-states scenario come from test/helpers/audit-fixture.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { seedBeta, seedComplete, type AuditFeature } from "../../../../../test/helpers/audit-fixture.ts";
import { fakeGh } from "../../../../../test/helpers/fake-gh.ts";
import { initRepo } from "../../../../../test/helpers/git.ts";
import { CONFIG, commitInit, upProbe } from "../../../../../test/helpers/project.ts";
import type { Ctx } from "../../../../../src/dispatch/launch.ts";
import { resolveRef, type FeatureRef } from "../../../../../src/feature/ref.ts";
import { loadConfig } from "../../../../../src/config/load.ts";
import { noneMux } from "../../../../../src/mux/none.ts";
import { prCreate } from "../../../../../src/pr/create.ts";
import { openStore } from "../../../../../src/store/sqlite.ts";
import type { Store } from "../../../../../src/store/store.ts";

const HELPER = fileURLToPath(import.meta.url);
const SOURCE = resolve(dirname(HELPER), "../../../../..");
const TEMP = realpathSync(tmpdir());
const FIXTURE_NAME = "maestro-f8-agent-gates-signoff";
const ROOT = process.env.F8_SIGNOFF_ROOT ?? join(TEMP, FIXTURE_NAME);
const MARKER = join(ROOT, ".f8-agent-gates-signoff-marker");
const MARKER_VALUE = "maestro-f8-agent-gates-signoff-v1\n";

const PRD = "agent-gates-seed";
const PRD_FILE = `2026-11-18-${PRD}.md`;
const PRD_PATH = `.maestro/docs/prd/${PRD_FILE}`;
const ISSUE_NUMBER = 269;
const ISSUE_REF = `#${ISSUE_NUMBER}`;

const GATE_START = "<!-- maestro:agent-approved-gates:start -->";
const GATE_END = "<!-- maestro:agent-approved-gates:end -->";

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function real(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

/** Rejects symlinks and any path outside ROOT. */
function assertSafe(path: string, label: string): void {
  const target = resolve(path);
  if (!within(ROOT, target)) throw new Error(`${label} is outside the sign-off root: ${target}`);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${label} is a symlink: ${path}`);
  const resolved = real(path);
  if (!within(ROOT, resolved)) throw new Error(`${label} resolves outside the sign-off root: ${resolved}`);
}

function safeRoot(): void {
  if (ROOT !== join(TEMP, FIXTURE_NAME) || !within(TEMP, ROOT)) throw new Error(`unsafe fixture root ${ROOT}; expected ${join(TEMP, FIXTURE_NAME)}`);
  if (lstatSync(ROOT, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing symlinked fixture root ${ROOT}`);
  if (existsSync(ROOT)) {
    if (!lstatSync(ROOT).isDirectory()) throw new Error(`fixture root is not a directory: ${ROOT}`);
    if (real(ROOT) !== ROOT || ROOT === sep) throw new Error(`refusing unresolved fixture root ${ROOT}`);
    if (!existsSync(MARKER) || readFileSync(MARKER, "utf8") !== MARKER_VALUE) throw new Error(`unmarked fixture root ${ROOT}`);
  }
  const protectedPaths = [join(SOURCE, ".maestro"), join(SOURCE, ".maestro", "maestro.db"), SOURCE];
  for (const path of protectedPaths) {
    const guarded = resolve(path);
    if (within(guarded, ROOT) || within(ROOT, guarded)) throw new Error(`fixture root overlaps protected path ${guarded}`);
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function write(path: string, text: string): void {
  assertSafe(path, "write target");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function prdText(): string {
  return `# Agent-approved gates seed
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
| F8 | Agent-approved gates | Audit | Users | | #${ISSUE_NUMBER} |

## Out of scope
N

## Risks and open questions
R

### F8. Agent-approved gates
`;
}

type Repo = {
  dir: string;
  root: string;
  env: Record<string, string>;
  store: Store;
  ref: FeatureRef;
  gh: ReturnType<typeof fakeGh>;
  ctx(): Ctx;
};

/** A fresh disposable repo with a pushed main, a feature folder on disk, and a fake GitHub. */
function buildRepo(name: string, opts: { branch?: string; issueBody?: string; noIssue?: boolean } = {}): Repo {
  const dir = join(ROOT, name);
  assertSafe(dir, "scenario dir");
  mkdirSync(dir, { recursive: true });

  const root = join(dir, "repo");
  mkdirSync(root, { recursive: true });
  initRepo(root);
  write(join(root, ".gitignore"), "/.maestro/maestro.db*\n/.maestro/runs/\n/bin/\n");
  mkdirSync(join(root, ".maestro", "runs"), { recursive: true });
  write(join(root, ".maestro", "config.yml"), CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(root);
  git(root, "branch", "-M", "main");

  const originDir = join(dir, "origin.git");
  initRepo(originDir, { bare: true });
  git(root, "remote", "add", "origin", originDir);
  git(root, "push", "-q", "origin", "main");

  const branch = opts.branch ?? "feat/agent-gates-seed-f8-agent-approved-gates";
  git(root, "checkout", "-q", "-b", branch);
  write(join(root, PRD_PATH), prdText());
  const ref = resolveRef(root, `${PRD} F8`);
  const folder = ref.folder!;
  for (const file of ["architecture.md", "qa-plan.md", "plan.md"]) {
    write(join(root, folder, file), `# ${file}\n**Status:** Approved\n`);
  }
  const sha = commitInit(root);

  const ghDir = join(dir, "gh");
  assertSafe(ghDir, "fake gh dir");
  const gh = fakeGh(ghDir, {
    issues: opts.noIssue ? [] : [{
      id: 1_000 + ISSUE_NUMBER, number: ISSUE_NUMBER, title: "Agent-approved gates",
      body: opts.issueBody ?? `PRD: ${PRD_PATH}@${sha} F8`, state: "open", labels: [], type: null,
      html_url: `https://github.com/o/r/issues/${ISSUE_NUMBER}`,
    }],
  });

  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: [dirname(gh.bin), dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: home,
    LANG: process.env.LANG ?? "C.UTF-8",
  };

  const storePath = join(root, ".maestro", "maestro.db");
  assertSafe(storePath, "store path");
  const store = openStore(storePath);
  if (!opts.noIssue) {
    store.muxState.set("worktree", root, JSON.stringify({ mux: "none", ref: null, links: [], issue: ISSUE_REF }));
  }

  return {
    dir, root, env, store, ref, gh,
    ctx: (): Ctx => ({
      cfg: loadConfig(root, env),
      store,
      mux: noneMux({ runsDir: join(root, ".maestro", "runs"), store }),
      probe: upProbe,
      now: () => 1_700_000_000_000,
      env,
      self: [process.execPath, "fake-entry.ts"],
    }),
  };
}

function featureFor(repo: Repo): AuditFeature {
  const folder = repo.ref.folder!;
  return { ref: repo.ref, cwd: repo.root, hld: `${folder}/architecture.md`, qaPlan: `${folder}/qa-plan.md`, plan: `${folder}/plan.md` };
}

let seq = 0;
function seedFinding(repo: Repo, label: string, extra: Record<string, unknown> = {}): void {
  const folder = repo.ref.folder!;
  repo.store.gateEvents.appendOnce({
    key: repo.ref.key, stage: "hld", path: `${folder}/architecture.md`, version: 1, type: "round",
    unique_key: `round-${seq++}`, at: Date.now(),
    data: { round_number: 1, outcome: "approve", findings: [{ text: label, blocking: false }],
      strongest_objection: "Owner unclear", same_runtime: false,
      critic_run_id: "secret-run-id", revision_hash: "a".repeat(64), ...extra },
  });
}

function pullBody(gh: ReturnType<typeof fakeGh>): string {
  return gh.state().pulls?.at(-1)?.body ?? "";
}

function section(label: string, body: string): void {
  console.log(`\n=== ${label} ===`);
  console.log(body);
}

async function scenarioFirstCreateSuppliedCloses(): Promise<void> {
  const repo = buildRepo("first-create-supplied-closes");
  seedFinding(repo, "First finding");
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: `Caller prose\n\nCloses ${ISSUE_REF}` });
  section("S1/S2 first-create (caller supplied Closes)", pullBody(repo.gh));
}

async function scenarioFirstCreateAppendedCloses(): Promise<void> {
  const repo = buildRepo("first-create-appended-closes");
  seedFinding(repo, "First finding");
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: "Caller prose" });
  section("S2 first-create (Closes appended by create.ts)", pullBody(repo.gh));
}

async function scenarioRerunChangedAudit(): Promise<void> {
  const repo = buildRepo("rerun-changed-audit");
  seedFinding(repo, "First finding");
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: `Caller prose\n\nCloses ${ISSUE_REF}` });
  const first = pullBody(repo.gh);
  seedFinding(repo, "Second finding", { round_number: 2 });
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: first });
  const second = pullBody(repo.gh);
  section("S3 rerun after changed audit (PATCH refreshes section only)", second);
  console.log(`  caller prose and Closes preserved: ${second.startsWith("Caller prose\n\n") && second.endsWith(`Closes ${ISSUE_REF}`)}`);
}

async function scenarioRerunUnchanged(): Promise<void> {
  const repo = buildRepo("rerun-unchanged");
  seedFinding(repo, "Stable finding");
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: `Caller prose\n\nCloses ${ISSUE_REF}` });
  const first = pullBody(repo.gh);
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: first });
  const second = pullBody(repo.gh);
  section("S3 rerun with unchanged audit", second);
  console.log(`  byte-identical rerun: ${first === second}`);
}

async function scenarioNoRecordRemoval(): Promise<void> {
  const repo = buildRepo("no-record-removal");
  const stale = `Caller prose\n\n${GATE_START}\nOld audit\n${GATE_END}\n\nCloses ${ISSUE_REF}`;
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: stale });
  section("S4 no-record removal (feature exists, no F2 events)", pullBody(repo.gh));
}

async function scenarioNonFeatureRemoval(): Promise<void> {
  const repo = buildRepo("non-feature-removal", { branch: `prd/${PRD}` });
  seedFinding(repo, "Unreachable finding");
  const stale = `Caller prose\n\n${GATE_START}\nOld audit\n${GATE_END}\n\nCloses ${ISSUE_REF}`;
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: stale });
  section("S4 non-feature branch removal", pullBody(repo.gh));
}

async function scenarioNoFeatureRemoval(): Promise<void> {
  const repo = buildRepo("no-feature-removal", { branch: "feat/no-feature", noIssue: true });
  const stale = `Caller prose\n\n${GATE_START}\nOld audit\n${GATE_END}\n\nCloses ${ISSUE_REF}`;
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: stale });
  section("S4 no-feature removal", pullBody(repo.gh));
}

async function scenarioLinkedIssueFallback(): Promise<void> {
  const repo = buildRepo("linked-issue-fallback", { branch: "feat/269-agent-gates-fallback" });
  seedFinding(repo, "Fallback finding");
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: `Prose\n\nCloses ${ISSUE_REF}` });
  section("S5 linked-issue fallback (non-canonical branch, PRD marker on the issue)", pullBody(repo.gh));
}

async function scenarioCanonicalNoTrackerQuery(): Promise<void> {
  // Leave the issue unlinked so prCreate has no follow-up issue comment that
  // would query the tracker after the feature branch has resolved directly.
  const repo = buildRepo("canonical-no-tracker-query", { noIssue: true });
  seedFinding(repo, "Canonical finding");
  repo.gh.set({ failOnce: { path: `repos/o/r/issues/${ISSUE_NUMBER}`, stderr: "tracker unavailable", exit: 1 } });
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: `Prose\n\nCloses ${ISSUE_REF}` });
  const trackerGets = repo.gh.calls().filter((call) => call.argv.includes(`repos/o/r/issues/${ISSUE_NUMBER}`) && !call.argv.includes("POST"));
  section("S5 canonical branch resolves directly (tracker left unreachable)", pullBody(repo.gh));
  console.log(`  tracker GET calls: ${trackerGets.length} (expect 0 on the canonical branch)`);
}

async function scenarioFallbackNoMarker(): Promise<void> {
  const repo = buildRepo("fallback-no-marker", { branch: "feat/269-agent-gates-fallback", issueBody: "An issue number alone" });
  seedFinding(repo, "Unreachable finding");
  const stale = `Caller prose\n\n${GATE_START}\nOld audit\n${GATE_END}\n\nCloses ${ISSUE_REF}`;
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: stale });
  section("S6 linked issue has no PRD marker (absence removes stale section)", pullBody(repo.gh));
}

async function scenarioFallbackMissingPrd(): Promise<void> {
  const repo = buildRepo("fallback-missing-prd", {
    branch: "feat/269-agent-gates-fallback",
    issueBody: "PRD: .maestro/docs/prd/2099-01-01-absent.md@abc123 F8",
  });
  seedFinding(repo, "Unreachable finding");
  const stale = `Caller prose\n\n${GATE_START}\nOld audit\n${GATE_END}\n\nCloses ${ISSUE_REF}`;
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: stale });
  section("S6 linked issue PRD marker points at a missing PRD (absence removes stale section)", pullBody(repo.gh));
}

async function scenarioEscapedStoredText(): Promise<void> {
  const repo = buildRepo("escaped-stored-text");
  seedFinding(repo, `Multi-line finding\n${GATE_START}\npretends to be a marker\n${GATE_END}`, {
    strongest_objection: `Objection with\n${GATE_START} inside it`,
  });
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: `Prose\n\nCloses ${ISSUE_REF}` });
  const body = pullBody(repo.gh);
  section("S9 stored newlines and marker-looking text stay escaped inside the finding", body);
  console.log(`  marker pairs: start=${body.split(GATE_START).length - 1} end=${body.split(GATE_END).length - 1} (expect 1 each)`);
}

async function scenarioVerdictStates(): Promise<void> {
  const repo = buildRepo("verdict-states");
  seedComplete(repo.store, featureFor(repo));
  seedBeta(repo.store, featureFor(repo));
  await prCreate(repo.ctx(), { cwd: repo.root, title: "t", body: `Prose\n\nCloses ${ISSUE_REF}` });
  section("S10 every FeatureAudit state (approved/blocked/failed rounds, escalation, human verdict)", pullBody(repo.gh));
}

const SCENARIOS: ReadonlyArray<[string, () => Promise<void>]> = [
  ["first-create-supplied-closes", scenarioFirstCreateSuppliedCloses],
  ["first-create-appended-closes", scenarioFirstCreateAppendedCloses],
  ["rerun-changed-audit", scenarioRerunChangedAudit],
  ["rerun-unchanged", scenarioRerunUnchanged],
  ["no-record-removal", scenarioNoRecordRemoval],
  ["non-feature-removal", scenarioNonFeatureRemoval],
  ["no-feature-removal", scenarioNoFeatureRemoval],
  ["linked-issue-fallback", scenarioLinkedIssueFallback],
  ["canonical-no-tracker-query", scenarioCanonicalNoTrackerQuery],
  ["fallback-no-marker", scenarioFallbackNoMarker],
  ["fallback-missing-prd", scenarioFallbackMissingPrd],
  ["escaped-stored-text", scenarioEscapedStoredText],
  ["verdict-states", scenarioVerdictStates],
];

async function setup(): Promise<void> {
  safeRoot();
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  assertSafe(MARKER, "marker path");
  writeFileSync(MARKER, MARKER_VALUE);

  console.log(`# F8 agent-gates sign-off; every path below belongs to ${ROOT}`);
  console.log(`# reset: bash ${join(SOURCE, ".maestro/docs/features/agent-gates-mockup-ux/F8-agent-approved-gates-section-on-the-pr/signoff-seed.sh")} --reset`);

  for (const [name, run] of SCENARIOS) {
    try {
      await run();
    } catch (error) {
      console.error(`\n=== ${name} FAILED ===`);
      console.error(error instanceof Error ? error.stack ?? error.message : String(error));
      process.exitCode = 1;
    }
  }
}

function main(): void {
  if (process.argv[2] === "setup" && process.argv.length === 3) {
    setup().catch((error) => {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error));
      process.exitCode = 1;
    });
    return;
  }
  throw new Error(`Usage: node ${HELPER} setup`);
}

main();
