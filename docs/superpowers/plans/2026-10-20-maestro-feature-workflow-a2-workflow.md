# Feature workflow slice A2: agents, skills, start and finish — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repo, tasks are dispatched through Maestro roles (`dev` writes, `reviewer` reviews) per AGENTS.md; each task names its wave and tier.

**Goal:** Make the workflow usable end to end:
- the `qa` agent and the updated BMad prompts;
- the `/prd` and `/feature-start` skills with their stage files;
- `maestro feature start` and `finish`;
- once issue management lands, issue refs and the tracker mirror.

**Architecture:**
- **Prompts** live in `agents/`.
- **Skills** live in `plugin/skills/{prd,feature-start}/` with one file per stage.
- **`start` and `finish`** go in `src/feature/start.ts` and `src/feature/finish.ts`, on top of `startWork`, `removeNamedWorktree`, `serve` and `stopServe`.
- **Tracker hooks** go in `src/feature/tracker.ts`. It is the only file in `src/feature/` that imports `src/tracker/`.

**Tech Stack:** Node ≥24.16 ESM, erasable TypeScript, `node:test`, git CLI, the fake `gh` from issue management.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-bmad-feature-workflow-design.md` (sections Stage map, Agents, finish, Skills, Issue-management changes, Slices A2).

**Depends on:**
- A1 (all tasks) and B Task 6 (`serve`, `stopServe`) on this branch.
- Task 6 also needs issue management slices 1 and 2 (`feat/issue-management`, `feat/issue-relationships`, which has `comment`, `assignees` and the stage labels) merged into main and then into this branch.

## Global Constraints

- Erasable TypeScript only. Relative imports end in `.ts`. No new dependencies.
- `src/feature/` never reads `process.env`.
- Tests never call a real model CLI, `gh` or browser.
- Branches:
  - features use `feat/<prd>-f<n>-<slug>` and PRDs use `prd/<prd>`;
  - the kickoff prompts are exactly `/feature-start <ref>, continuing a hand-off.` and `/prd <prd>, continuing a hand-off.`
- Merge with `git -C <main> merge --no-ff <branch> -m "Merge <branch>: <title>"`. Never squash or rebase.
- Stage labels come only from `STAGE_LABELS` in `src/feature/stages.ts`.
- Skills:
  - every question to the user goes through AskUserQuestion, one at a time;
  - the controller never writes code or BMad artifacts itself;
  - every dispatch goes through Maestro roles.
- Agent prompts are original adaptations. `agents/NOTICE` keeps the MIT notice. No role is named "BMad".
- Every commit ends with the two trailer lines from AGENTS.md "Commits".

## Review Focus

1. **`finish` run from inside the worktree it removes** (the normal case): the merge must complete before removal, and a removal failure (e.g. stray ignored files) must leave main merged and report what to clean up, never a half state. Test in Task 4.
2. **`finish` when main has moved on** but merges cleanly: merge normally. When it conflicts: abort, main unchanged. Test in Task 4.
3. **`feature start` for a feature whose worktree already exists:** report the existing path and stage instead of failing deep in `git worktree add`. Test in Task 3.
4. **A tracker that is down during approve, start or finish:** the git side completes, and the result says the mirror failed and how to retry (`maestro feature approve` is idempotent and re-mirrors). Test in Task 6.
5. **A skill naming a command or stage file that does not exist** (drift between skills and CLI): caught by the skills lint test. Test in Task 5.

---

### Task 1: `qa` agent

**Wave 1 · Role dev · Tier luna**

**Files:**
- Modify: `agents/agents.yml` (add `qa`; change `po`'s description to "Reviews PRD slicing and proposes supporting tasks.")
- Create: `agents/qa.md`
- Modify: `agents/NOTICE` (one line noting the QA persona's adaptation from BMad's earlier test architect)
- Modify: `.maestro/config.yml` (`roles.qa: {grants: {network: true}}`, with a comment that the tests bind localhost)
- Test: `test/config/builtin.test.ts`

**Interfaces:**
- Produces: built-in `qa` with `access: docs`, `weight: standard`, `worktree: false` and `prompt_file: qa.md`.
- The prompt follows the spec's "New: `qa`" section:
  - **Plan mode** writes `<folder>/qa-plan.md` with the header block and the exact Scenarios columns `Id | Scenario | Source | Mode | User-facing | Test`, plus Risk areas.
  - **Verify mode** runs `workflow.test_command` and records each verdict with `maestro feature signoff --set S<n>=<Pass|Fail|Unverified> --by qa`. It never edits code or tests.
  - It ends with a short report.

- [ ] **Step 1: Write the failing tests:**
  - the built-ins include `qa` with those fields;
  - the prompt mentions `qa-plan.md`, `maestro feature signoff` and `--by qa`;
  - the `po` description is updated;
  - the count of built-ins is 10.
- [ ] **Step 2: Run** `node --test test/config/builtin.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write** the definition, the prompt, NOTICE and the config patch.
- [ ] **Step 4: Run** `npm test`. Expected: PASS. `maestro config check` prints no errors.
- [ ] **Step 5: Commit** `agents: qa test architect`.

### Task 2: BMad prompt updates

**Wave 1 · Role dev · Tier sol** (prompt writing judgment)

**Files:**
- Modify: `agents/pm.md`, `agents/architect.md`, `agents/ux-designer.md`, `agents/po.md`, `agents/dev.md`, `agents/reviewer.md`
- Test: `test/config/builtin-prompts.test.ts` (new)

**Interfaces:** each prompt keeps its persona and gains what the spec's "Prompt changes" section lists. Each prompt states the header block, and the brief names the folder.
- `pm`:
  - the PRD path `.maestro/docs/prd/<yyyy>-<mm>-<dd>-<prd>.md`;
  - the required sections;
  - the exact Sub-features columns `Id | Sub-feature | Epic | Serves | Depends on | Issue`;
  - one `### F<n>. <name>` per row, each a wholly deliverable user story with Given/When/Then;
  - amendments written inline as `**Amended (<date>):**`.
- `architect`:
  - **PRD review mode** reports `**Status:** Approved | Issues Found`, issues, recommendations and sequencing notes;
  - **HLD mode** writes `<folder>/architecture.md` with the required sections, a `Rejected:` line per decision, and `**User-visible:** yes | no — <reason>`.
- `ux-designer`:
  - writes `<folder>/ux.md` (Flows, Screens and states naming `` `mockups/<file>` ``, Accessibility);
  - writes one self-contained HTML file per screen or state, with no external URLs;
  - on resume, reads `feedback.jsonl` entries newer than its previous report.
- `po`:
  - PRD slicing review: each F-section is wholly deliverable, the order is right, dependencies are explicit;
  - proposes supporting tasks as a list;
  - no longer writes epic or story docs.
- `dev` and `reviewer`: read the plan task named in the brief and the scenario ids it covers.

- [ ] **Step 1: Write the failing tests:** one test per prompt asserting its key strings (the exact column header, `User-visible`, `Rejected:`, `feedback.jsonl`, `mockups/`, the absence of `.maestro/docs/story/` in `po.md`, and `Covers` in `dev.md`).
- [ ] **Step 2: Run** `node --test test/config/builtin-prompts.test.ts`. Expected: FAIL.
- [ ] **Step 3: Rewrite** the six prompts. Keep each under 40 lines, in the existing one-sentence-per-line style.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `agents: prompts for the feature workflow`.

### Task 3: `maestro feature start`

**Wave 2 · Role dev · Tier luna**

**Files:**
- Create: `src/feature/start.ts`
- Modify: `src/cli/args.ts`, `src/cli/main.ts`, `src/mcp/tools.ts` (`feature start REF`, `feature_start {ref}`)
- Test: `test/feature/start.test.ts`

**Interfaces:**
- Consumes:
  - `resolveRef` (A1 Task 5);
  - `startWork`, `namedWorktreePath` (`src/worktree/manage.ts`);
  - `serve` (B Task 6);
  - `deriveStage` (A1 Task 7).
- Produces:
  ```ts
  export type StartHooks = { onStarted?: (ref: FeatureRef) => Promise<string | null> }; // Task 6 sets it: assign + label; returns a warning or null
  export async function startFeature(ctx: Ctx, o: { cwd: string; ref: string; hooks?: StartHooks }):
    Promise<{ ref: FeatureRef; path: string; controller: "started" | { command: string }; url: string | null; existing: boolean; stage?: string; warning?: string }>;
  ```
- Behaviour:
  - It must run in the main checkout. In a worktree it throws `UsageError("run feature start from the main checkout")`.
  - It resolves the ref against the main checkout.
  - When `namedWorktreePath(main, branch)` already exists, it returns `existing: true` with that path and `deriveStage(...).stage`, and starts nothing.
  - Otherwise it calls `startWork(ctx, {branch, prompt: kickoff})`, then `serve(ctx, {cwd: path})`. A serve failure becomes a `warning` and `url: null`, not a throw. Then it calls `hooks.onStarted`.

- [ ] **Step 1: Write the failing tests** (`makeProject` with the `none` mux and a committed PRD fixture):
  - the branch and kickoff prompt are exact (read from the returned command);
  - an existing worktree gives `existing: true` and the stage (Review Focus 3);
  - running in a worktree throws;
  - a serve failure (a fake `serve` that throws, injected via a module-level seam `startDeps`) gives a warning;
  - the CLI and MCP round-trip.
- [ ] **Step 2: Run** `node --test test/feature/start.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `startFeature`** and the surfaces.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feature: start`.

### Task 4: `maestro feature finish`

**Wave 3 · Role dev · Tier sol** (git merge and teardown ordering)

**Files:**
- Create: `src/feature/finish.ts`
- Modify: `src/cli/args.ts`, `src/cli/main.ts`, `src/mcp/tools.ts` (`feature finish [REF]`, `feature_finish {ref?}`)
- Test: `test/feature/finish.test.ts`

**Interfaces:**
- Consumes:
  - `refFor`, `featureRoot` (A1 Task 9);
  - `deriveStage` (A1 Task 7);
  - `readSignoff`, `signoffGate` (A1 Task 2);
  - `stopServe` (B Task 6);
  - `removeNamedWorktree`;
  - `isDirty`, `git` (`src/worktree/worktree.ts`).
- Produces:
  ```ts
  export type FinishHooks = { onMerged?: (ref: FeatureRef, mergeCommit: string) => Promise<string | null> }; // Task 6: close issue, stage:done, comment
  export async function finishFeature(ctx: Ctx, o: { cwd: string; ref?: string; hooks?: FinishHooks }):
    Promise<{ ref: FeatureRef; into: string; merge: string; removed: boolean; cleanup?: string; warning?: string }>;
  ```
- Order:
  1. **Gates.**
     - A feature must be at stage `finish`, or the error is `FeatureError("gate", "stage is <s>: <reason>")`.
     - A PRD must be Approved with every Issue cell set, or the error is `FeatureError("gate", ...)`.
  2. The worktree is clean, or `FeatureError("gate", "commit or discard changes first: <files>")`.
  3. The main checkout is clean and has a branch checked out (not a detached HEAD). The merge goes into that branch, which the result reports. Otherwise `FeatureError("gate", "main checkout must be clean and on a branch")`.
  4. **Merge.** On a conflict, `git merge --abort` and throw `FeatureError("gate", "merge conflicts with main; merge main into <branch>, resolve, and run finish again")`.
  5. `stopServe`.
  6. `removeNamedWorktree`. On a failure, keep the merge and return `removed: false` with `cleanup` set to the error message (Review Focus 1).
  7. `hooks.onMerged`.

- [ ] **Step 1: Write the failing tests** (temp main repo plus a linked worktree; fixture docs at stage `finish`):
  - the merge commit has two parents and the subject `Merge <branch>: <title>`;
  - main moved on with no conflict still merges (Review Focus 2);
  - a conflict aborts the merge and leaves main's HEAD and tree unchanged (Review Focus 2);
  - each gate refuses:
    - the stage is not finish;
    - the worktree is dirty;
    - main is dirty;
  - a stray ignored file in the worktree gives `removed: false`, with main merged and `cleanup` naming the file (Review Focus 1);
  - the PRD branch gate;
  - the CLI and MCP round-trip.
- [ ] **Step 2: Run** `node --test test/feature/finish.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `finishFeature`** and the surfaces.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feature: finish`.

### Task 5: Skills

**Wave 2 · Role dev · Tier sol** (prose that drives the whole workflow)

**Files:**
- Create:
  - `plugin/skills/prd/SKILL.md` and `plugin/skills/prd/stages/{p1-discover,p2-draft,p3-review,p4-approve,p5-backlog,p6-merge}.md`;
  - `plugin/skills/feature-start/SKILL.md` and `plugin/skills/feature-start/stages/{f1-design,f2-ux,f3-hld,f4-qa-plan,f5-plan,f6-build,f7-verify,f8-finish,task-path}.md`;
  - `test/skills.test.ts`.
- Modify: `plugin/skills/start/SKILL.md`, `plugin/skills/maestro-dispatch/SKILL.md`, `plugin/skills/configure/SKILL.md`.

**Interfaces:**
- Each `SKILL.md` has frontmatter `name` and a `description` that starts with "Use when". Its body covers:
  1. the main checkout versus worktree check;
  2. in the main checkout, the hand-off and stop:
     - `/prd`: pick a slug, `start_work` on `prd/<slug>` with the exact kickoff plus the idea text, then `maestro serve` in the new path;
     - `/feature-start`: `maestro feature start <ref>`;
  3. in a worktree, run `maestro feature stage` and open the stage file it names;
  4. the shared rules from Global Constraints;
  5. after any interruption, re-run `maestro feature stage`.
- Each stage file has exactly these headings:
  - `## Enter when`
  - `## Dispatch` (role, tier guidance, and the brief's required contents: folder path, upstream docs, mode)
  - `## Check` (the `maestro feature check` command)
  - `## Gate` (the AskUserQuestion question and options, recommended first)
  - `## On changes`
  - `## Exit` (the `maestro feature approve` command and the next stage)
- Stage-specific content:
  - `p5-backlog.md` covers the triager decompose proposal, the batch approval with the sha256 record, and resume. It says this stage needs issue management and what to do when the tracker is `none` (stop and tell the user).
  - `f5-plan.md` carries the wave rules from the spec's Skills section and the plan format (`### Task N. <name>`, Role, Tier, Wave, Depends on, Files, Covers).
  - `f6-build.md`:
    - commit subjects include `plan task N`;
    - one `reviewer` per task;
    - fix rounds by `resume`.
  - `f7-verify.md`:
    - qa runs in verify mode;
    - the user gets the `/signoff/<feature>` link;
    - a Broken or Fail result adds fix tasks to `plan.md` and returns to f6.
- Skill updates:
  - `start`: features go to `/feature-start` and new ideas to `/prd`.
  - `maestro-dispatch`: lists `qa` and `triager`.
  - `configure`: covers `workflow:` (`test_command`, `signoff_url`), and patching `qa` with `access: write` when the tests write outside the doc paths.
- `test/skills.test.ts` checks:
  - every `maestro <cmd> <sub>` in `plugin/skills/**/*.md` exists in `USAGE`, and every `feature_*`/`issue_*` tool named exists in `createServer`'s tools (Review Focus 5);
  - every `stages/*.md` named in a SKILL.md exists, and every stage file is named;
  - each stage file has the six headings.

- [ ] **Step 1: Write `test/skills.test.ts`** with the checks above.
- [ ] **Step 2: Run** `node --test test/skills.test.ts`. Expected: FAIL (the files are missing).
- [ ] **Step 3: Write the skills and stage files.** Keep each stage file under 60 lines.
- [ ] **Step 4: Run** `node --test test/skills.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `skills: prd and feature-start workflow`.

### Task 6: Tracker integration

**Wave 4 · Role dev · Tier sol**. Run this only after issue management slices 1 and 2 are on this branch.

**Files:**
- Create: `src/feature/tracker.ts`
- Modify:
  - `src/feature/ref.ts` (`#<n>` and `T<n>` refs);
  - `src/feature/surface.ts` (wire the hooks and the mirror);
  - `src/feature/stages.ts` (if `src/tracker/stages.ts` exists, make it re-export `STAGE_LABELS` from here and resolve its TODO).
- Test: `test/feature/tracker.test.ts`

**Interfaces:**
- Consumes:
  - `IssueTracker` (`get`, `update` with `addLabels`/`removeLabels`/`assignees`/`state`, `comment`);
  - `trackerFor` (`src/tracker/select.ts`);
  - `Mirror` (A1 Task 8), `StartHooks` (Task 3), `FinishHooks` (Task 4).
- Produces:
  ```ts
  export function mirrorFor(t: IssueTracker | null): Mirror | undefined;     // label swap to the next stage + comment "<type> approved: <path>@<commit>"
  export function startHooksFor(t: IssueTracker | null): StartHooks;         // assignees [...current, "@me"], label stage:design
  export function finishHooksFor(t: IssueTracker | null): FinishHooks;       // state closed, label stage:done, comment "Merged in <sha>"
  export async function resolveIssueRef(t: IssueTracker, root: string, ref: string): Promise<FeatureRef>; // reads the "PRD: <path>@<sha> F<n>" marker; T<n> → task folder .maestro/docs/features/<prd|tasks>/T<n>-<slug>
  ```
- The next stage after approving a doc is the derived stage after the commit.
- Every tracker failure becomes a `warning` string on the result, and the git side is never undone.
- `approve` re-run on an already-approved, unchanged doc re-mirrors.

- [ ] **Step 1: Write the failing tests** (fake `gh` on `PATH`):
  - approve swaps `stage:hld` for `stage:qa-plan` and comments;
  - start assigns and labels;
  - finish closes, labels and comments;
  - `#42` with a marker resolves to its feature;
  - `T57` gives the task folder;
  - tracker `none` skips everything;
  - with the tracker unavailable, the git results stand and a warning is given (Review Focus 4).
- [ ] **Step 2: Run** `node --test test/feature/tracker.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `tracker.ts`, the ref forms and the wiring.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feature: tracker mirror and issue refs`.

### Task 7: Setup docs

**Wave 4 · Role tech-writer · Tier free-cloud**

**Files:**
- Modify: `docs/setup.md`

**Interfaces:** a "Feature workflow" section that covers:
- the two tracks;
- `/prd` and `/feature-start`;
- the doc layout;
- the `maestro feature` and `maestro serve` commands;
- the `workflow:` config;
- the `qa` agent and its access note;
- the dependency on issue tracking for the backlog stage.

It is grounded in the merged code and the skills.

- [ ] **Step 1: Write the section.**
- [ ] **Step 2: Verify** that every command it shows appears in `maestro --help` output (`USAGE`).
- [ ] **Step 3: Commit** `docs: feature workflow setup`.
