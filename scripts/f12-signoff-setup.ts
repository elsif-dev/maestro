#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { revisionHash } from "../src/feature/gate-doc.ts";
import { openStore } from "../src/store/sqlite.ts";
import type { Attempt, Run } from "../src/store/store.ts";

const SOURCE = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const TEMP_BASE = realpathSync(tmpdir());
const ROOT = join(TEMP_BASE, "maestro-f12-signoff");
const CHECKOUT = join(ROOT, "checkout");
const HOME = join(ROOT, "home");
const BIN = join(CHECKOUT, "bin");
const DB = join(CHECKOUT, ".maestro", "maestro.db");
const MARKER = join(ROOT, ".maestro-f12-signoff-marker");
const MARKER_TEXT = "maestro-f12-signoff-fixture-v1\n";
const APPROVED_AT = "2026-11-09T10:00:00.000Z";
const APPROVED_COMMIT_AT = "2026-11-09T11:00:00.000Z";
const READY_AT = "2026-11-10T18:42:00.000Z";
const OPT_IN_AT = "2026-11-13T16:10:00.000Z";
const AUTHOR_RUN = "f12-author";
const STUB_LOG = join(ROOT, "reviewer-dispatch.log");
const FRAMES = join(ROOT, "frames");
const FRAME_NAMES = ["pre-opt-in-gate.txt", "pre-opt-in-approval.txt", "request-changes-loop.txt", "already-approved.txt"] as const;
const FRAME_SOURCE = join(SOURCE, ".maestro", "docs", "features", "agent-gates-mockup-ux",
  "F12-in-flight-plan-gates-switch-at-the-next", "mockups");
const MOCKUP_URL = "${MAESTRO_ORIGIN}/mockups/agent-gates-mockup-ux/F12-in-flight-plan-gates-switch-at-the-next/";
const PRD_REL = ".maestro/docs/prd/2026-11-10-fixture.md";
const FOLDER_REL = ".maestro/docs/features/fixture/F12-pre-opt-in";
const PLAN_REL = `${FOLDER_REL}/plan.md`;
const QA_REL = `${FOLDER_REL}/qa-plan.md`;
const HLD_REL = `${FOLDER_REL}/architecture.md`;
const APPROVED_FOLDER_REL = ".maestro/docs/features/fixture/F13-already-approved";
const APPROVED_PLAN_REL = `${APPROVED_FOLDER_REL}/plan.md`;
const APPROVED_QA_REL = `${APPROVED_FOLDER_REL}/qa-plan.md`;
const APPROVED_HLD_REL = `${APPROVED_FOLDER_REL}/architecture.md`;
const APPROVAL_MESSAGE = "plan: approve fixture/F13-already-approved";

const prd = `# Fixture PRD
**Status:** Approved

## Problem
An already-open plan ask must stay with its person.

## Who it serves
A sign-off rehearsal needs deterministic local evidence.

## Outcomes
The plan gate classifies from committed history.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
|---|---|---|---|---|---|
| F12 | Pre opt in | Adoption | maintainers | — | #273 |
| F13 | Already approved | Adoption | maintainers | — | #273 |

### F12. Pre opt in
- Given a ready plan before opt-in, When the gate runs, Then the person decides.

### F13. Already approved
- Given an approved plan, When the opt-in changes, Then its approval commit is retained.

## Out of scope
No account, port, or real model CLI.

## Risks and open questions
None.
`;
const plan = `# F12 Sign-off Fixture Plan
**Status:** Draft
**Feature:** F12 Pre opt in (#273)
**PRD:** ${PRD_REL}@fixture

## Global constraints
No credentials, no real model CLI, and no edits outside this fixture.

## Waves

### Task 1. Decide the existing ask
**Role:** dev
**Tier:** stub
**Wave:** 1
**Depends on:** none
**Files:** src/feature/gate.ts
**Covers:** S1
`;
const qaPlan = `# QA Plan
**Status:** Draft

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|

## Risk areas
None.
`;
const approvedPlan = `# F13 Already Approved Fixture Plan
**Status:** Approved
**Feature:** F13 Already approved (#273)
**PRD:** ${PRD_REL}@fixture

## Global constraints
No credentials, no real model CLI, and no edits outside this fixture.

## Waves

### Task 1. Keep the original approval
**Role:** dev
**Tier:** stub
**Wave:** 1
**Depends on:** none
**Files:** src/feature/approve.ts
**Covers:** S10
`;
const hld = `# Fixture HLD
**Status:** Draft
**User-visible:** no — sign-off fixture

## Decisions
Committed history and an observable local stub define the path.

## Reuse
Uses F2 gate events in an isolated store.

## Interfaces
feature gate and feature gate-verdict.

## Data flow
The ready commit predates the committed opt-in.

## Failure handling
No reviewer is dispatched on the pre-opt-in ask.

## Risks
None.
`;

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

/** Only a real directory under the OS temp dir with this fixture's marker may be removed. */
function assertOwnedRoot(): void {
  if (!within(ROOT, TEMP_BASE) || ROOT === TEMP_BASE || resolve(ROOT) !== ROOT)
    throw new Error(`Refusing fixture root outside the OS temp dir: ${ROOT}`);
  let cursor = ROOT;
  for (;;) {
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink())
      throw new Error(`Refusing symlinked fixture path: ${cursor}`);
    if (cursor === TEMP_BASE) break;
    cursor = dirname(cursor);
  }
  if (!existsSync(ROOT)) return;
  const stat = lstatSync(ROOT);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(ROOT) !== ROOT)
    throw new Error(`Refusing unmarked or symlinked fixture root: ${ROOT}`);
  if (!existsSync(MARKER)) throw new Error(`Refusing to delete unmarked fixture path: ${ROOT}`);
  const markerStat = lstatSync(MARKER);
  if (!markerStat.isFile() || markerStat.isSymbolicLink() || realpathSync(MARKER) !== MARKER ||
      readFileSync(MARKER, "utf8") !== MARKER_TEXT)
    throw new Error(`Refusing to delete invalid fixture marker: ${MARKER}`);
}

function configText(listed: boolean): string {
  return `version: 1
multiplexer: none
default_timeout_min: 5
agents: [dev, reviewer]
tiers:
  - name: stub
    runtime: opencode
    models: [fixture/reviewer]
    context: 32768
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
workflow:
  test_command: npm run test:quiet
  auto_approve: ${listed ? "[plan]" : "[]"}
roles:
  dev:
    description: Fixture author
    access: write
    default_tier: stub
    prompt: Author the fixture plan.
  reviewer:
    description: Observable local reviewer stub
    access: read
    default_tier: stub
    prompt: Never call a real model CLI.
`;
}

function git(...args: string[]): string {
  return execFileSync("git", ["-C", CHECKOUT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(message: string, at: string, allowEmpty = false): void {
  const env = {
    ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at,
    GIT_AUTHOR_NAME: "F12 Fixture", GIT_AUTHOR_EMAIL: "f12-fixture@example.invalid",
    GIT_COMMITTER_NAME: "F12 Fixture", GIT_COMMITTER_EMAIL: "f12-fixture@example.invalid",
  };
  execFileSync("git", ["-C", CHECKOUT, "commit", "-qm", message, ...(allowEmpty ? ["--allow-empty"] : [])], { env, stdio: "pipe" });
}

/** Any accidental reviewer dispatch writes here and exits before a real model CLI could run. */
function writeReviewerStub(): void {
  mkdirSync(BIN, { recursive: true });
  for (const runtime of ["claude", "codex", "opencode", "grok"]) {
    const script = `#!/bin/sh
printf '%s\\t%s\\t%s\\n' '${runtime}' 'reviewer stub dispatch' "$*" >> '${STUB_LOG}'
printf 'reviewer stub dispatch blocked: no model CLI was called\\n' >&2
exit 1
`;
    const target = join(BIN, runtime);
    writeFileSync(target, script, { mode: 0o755 });
  }
}

function seedStore(): void {
  mkdirSync(HOME, { recursive: true });
  const store = openStore(DB);
  try {
    const at = Date.parse(READY_AT);
    const run: Run = {
      id: AUTHOR_RUN, role: "dev", requested_tier: "stub", label: "fixture author", tags: {},
      brief_path: join(HOME, `${AUTHOR_RUN}.brief.md`), checkout: CHECKOUT, cwd: CHECKOUT, timeout_s: 60,
      created_at: at, status: "done", concluded_at: at + 60_000,
      report: { run_id: AUTHOR_RUN, status: "done", role: "dev", label: "fixture author", checkout: CHECKOUT, cwd: CHECKOUT },
    };
    const attempt: Attempt = {
      run_id: AUTHOR_RUN, n: 1, tier: "stub", runtime: "opencode", model: "fixture/reviewer",
      argv: [], env: {}, mux: "none", launched_at: at, started_at: at + 1000, ended_at: at + 60_000,
      exit_code: 0, log_path: join(HOME, `${AUTHOR_RUN}.jsonl`),
    };
    store.insertRun(run);
    store.insertAttempt(attempt);
  } finally {
    store.close();
  }
}

function setup(): void {
  assertOwnedRoot();
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true, maxRetries: 10 });
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(MARKER, MARKER_TEXT);
  mkdirSync(HOME, { recursive: true });
  mkdirSync(join(CHECKOUT, ".maestro"), { recursive: true });
  git("init", "-q");
  git("config", "maintenance.auto", "false");
  git("config", "user.name", "F12 Fixture");
  git("config", "user.email", "f12-fixture@example.invalid");
  mkdirSync(join(CHECKOUT, dirname(PRD_REL)), { recursive: true });
  mkdirSync(join(CHECKOUT, FOLDER_REL), { recursive: true });
  mkdirSync(join(CHECKOUT, APPROVED_FOLDER_REL), { recursive: true });
  writeFileSync(join(CHECKOUT, ".gitignore"), "/.maestro/maestro.db*\n/bin/\n/home/\n/reviewer-dispatch.log\n/frames/\n");
  writeFileSync(join(CHECKOUT, PRD_REL), prd);
  writeFileSync(join(CHECKOUT, APPROVED_PLAN_REL), approvedPlan);
  writeFileSync(join(CHECKOUT, APPROVED_QA_REL), qaPlan);
  writeFileSync(join(CHECKOUT, APPROVED_HLD_REL), hld);
  writeFileSync(join(CHECKOUT, ".maestro", "config.yml"), configText(false));
  git("add", ".gitignore", PRD_REL, APPROVED_PLAN_REL, APPROVED_QA_REL, APPROVED_HLD_REL, ".maestro/config.yml");
  commit("seed already Approved plan and fixture config", APPROVED_AT);
  commit(APPROVAL_MESSAGE, APPROVED_COMMIT_AT, true);
  const approvalCommit = git("rev-parse", "HEAD");

  writeFileSync(join(CHECKOUT, PLAN_REL), plan);
  writeFileSync(join(CHECKOUT, QA_REL), qaPlan);
  writeFileSync(join(CHECKOUT, HLD_REL), hld);
  git("add", PLAN_REL, QA_REL, HLD_REL);
  commit("ready Draft plan with same-commit QA plan", READY_AT);
  const readyCommit = git("rev-parse", "HEAD");

  writeFileSync(join(CHECKOUT, ".maestro", "config.yml"), configText(true));
  git("add", ".maestro/config.yml");
  commit("opt plan into critic review", OPT_IN_AT);
  const optInCommit = git("rev-parse", "HEAD");

  const committedPlan = execFileSync("git", ["-C", CHECKOUT, "show", `HEAD:${PLAN_REL}`], { encoding: "utf8" });
  const committedQa = execFileSync("git", ["-C", CHECKOUT, "show", `HEAD:${QA_REL}`], { encoding: "utf8" });
  if (committedPlan !== plan || committedQa !== qaPlan)
    throw new Error("fixture plan and QA plan are not the same ready snapshot");
  if (Number(git("log", "-1", "--format=%ct", readyCommit)) !== Date.parse(READY_AT) / 1000 ||
      Number(git("log", "-1", "--format=%ct", optInCommit)) !== Date.parse(OPT_IN_AT) / 1000)
    throw new Error("fixture commit dates are not the expected ready/opt-in times");
  if (git("log", "-1", "--format=%s", approvalCommit) !== APPROVAL_MESSAGE ||
      git("diff", "--stat", approvalCommit, "--", APPROVED_PLAN_REL) !== "" ||
      Number(git("log", "-1", "--format=%ct", approvalCommit)) >= Date.parse(READY_AT) / 1000)
    throw new Error("fixture approval commit is missing or no longer the retained approval");

  writeReviewerStub();
  mkdirSync(FRAMES, { recursive: true });
  for (const name of FRAME_NAMES) copyFileSync(join(FRAME_SOURCE, name), join(FRAMES, name));
  seedStore();

  const resetCommand = `node ${join(SOURCE, "scripts", "f12-signoff-setup.ts")} --reset`;
  const cleanEnv = `env -i HOME=${HOME} MAESTRO_HOME=${HOME} PATH=${BIN}:/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8`;
  console.log(`fixture.reset_command: ${resetCommand}`);
  console.log(`fixture.checkout: ${CHECKOUT}`);
  console.log(`fixture.document: ${PLAN_REL}`);
  console.log(`fixture.document.absolute: ${join(CHECKOUT, PLAN_REL)}`);
  console.log(`fixture.store: ${DB}`);
  console.log(`fixture.ready_at: ${READY_AT} (commit ${readyCommit})`);
  console.log(`fixture.opted_in_at: ${OPT_IN_AT} (commit ${optInCommit})`);
  console.log(`fixture.revision_hash: ${revisionHash(plan, PLAN_REL)}`);
  console.log(`fixture.approved_document: ${APPROVED_PLAN_REL}`);
  console.log(`fixture.approval_commit: ${approvalCommit} (${APPROVED_COMMIT_AT}; retained after the opt-in change)`);
  console.log(`fixture.author_run: ${AUTHOR_RUN}`);
  console.log(`fixture.reviewer_stub: ${STUB_LOG} (silent; any dispatch appends a line and exits 1)`);
  console.log(`fixture.frames: ${FRAMES} (copied from ${FRAME_SOURCE})`);
  console.log(`fixture.mockup_url: ${MOCKUP_URL}`);
  console.log(`fixture.command: cd ${CHECKOUT} && ${cleanEnv} ${process.execPath} ${join(SOURCE, "src", "cli", "bin.ts")} feature gate ${PLAN_REL}`);
  console.log("fixture.credentials: none; configure no account and call no model CLI");
  console.log("fixture.reset: re-run the reset command to discard verdict, audit, and store edits");
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--reset"))
    throw new Error("Usage: node scripts/f12-signoff-setup.ts --reset");
  setup();
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
