# Feature workflow slice A1: helper core — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repo, tasks are dispatched through Maestro roles (`dev` writes, `reviewer` reviews) per AGENTS.md; each task names its wave and tier.

**Goal:** `src/feature/`: parse, check, scaffold, stage and approve the workflow's docs, plus the sign-off table and PRD-side ref resolution, exposed as `maestro feature resolve|stage|check|new|approve|signoff` and the matching `feature_*` MCP tools.

**Architecture:** Pure parsers and rules (`doc.ts`, `check.ts`, `signoff.ts`, `stages.ts`) under thin git-touching modules (`history.ts`, `stage.ts`, `approve.ts`, `ref.ts`, `scaffold.ts`). The surfaces call these. The tracker mirror is an injected callback that A2 wires up; A1 passes none.

**Tech Stack:** Node ≥24.16 ESM, erasable TypeScript, `node:test`, git CLI via `execFileSync`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-bmad-feature-workflow-design.md` (sections Artifacts, The `maestro feature` helper, Testing, Slices A1).

## Global Constraints

- Erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies. Runtime deps are only `yaml`, `zod` and `@modelcontextprotocol/server`.
- `src/feature/` never reads `process.env`. It takes `env` (for git), a `Clock`/`now`, and roots as arguments.
- Tests never call a real model CLI or `gh`. Git runs in temp repos (`mkdtempSync` plus `commitInit` from `test/helpers/project.ts`).
- Work test first. Run with `npm test`; `npm run typecheck` must be green.
- Doc root: `.maestro/docs/`. PRDs: `.maestro/docs/prd/<yyyy>-<mm>-<dd>-<prd>.md`, notes `….notes.md`. Features: `.maestro/docs/features/<prd>/F<n>-<slug>/`. Tasks: `.maestro/docs/features/<prd>/T<issue>-<slug>/`.
- Status values are exactly `Draft` and `Approved`. QA verdicts are `Pass`, `Fail` and `Unverified`. User verdicts are `Works`, `Broken` and empty.
- The approval commit message is exactly `<type>: approve <key>`. `<key>` is `<prd>` for a PRD and notes, and `<prd>/<folder-name>` otherwise.
- Every commit ends with the two trailer lines from AGENTS.md "Commits".

## Review Focus

1. **CRLF files and trailing spaces** (written by editors on other systems): headers, headings and tables must still parse. Test in Task 1.
2. **`#` lines inside fenced code blocks** (PRD and plan examples): they must not count as headings. Test in Task 1.
3. **Table cells containing `\|` or backticked pipes** (e.g. shell commands in a Test column): they must not split cells. Test in Task 1.
4. **Sub-feature names with punctuation or non-ASCII** (`Export → CSV (beta)`): they must give a stable ASCII kebab slug, never an empty one. Test in Task 5.
5. **Approving while other files are staged or modified:** only the doc is committed, and the other changes stay exactly as they were. Test in Task 8.

---

### Task 1: Doc parser

**Wave 1 · Role dev · Tier luna**

**Files:**
- Create: `src/feature/doc.ts`
- Test: `test/feature/doc.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type DocType = "prd" | "notes" | "architecture" | "ux" | "qa-plan" | "plan" | "signoff";
  export type Status = "Draft" | "Approved";
  export type Section = { level: number; title: string; line: number; end: number }; // 1-based; end = last line before the next heading of same/higher level
  export type Table = { header: string[]; rows: { cells: string[]; line: number }[]; line: number };
  export type Doc = { path: string; type: DocType; lines: string[]; title: string | null;
    status: Status | null; fields: Record<string, { value: string; line: number }>; sections: Section[] };
  export function docType(path: string): DocType | null;
  export function parseDoc(path: string, text: string): Doc;
  export function section(d: Doc, title: string, level?: number): Section | undefined; // case-insensitive title match
  export function tableIn(d: Doc, s: Section): Table | null;  // first pipe table in the section
  export function setStatus(text: string, s: Status): string;
  ```
- `fields` are the bold header lines `**Label:** value` before the first `##`, keyed by the lowercased label (`status`, `feature`, `task`, `prd`, `user-visible`).
- `docType` decides by file name: `architecture.md`, `ux.md`, `qa-plan.md`, `plan.md`, `signoff.md`. Under `prd/`, `*.notes.md` is `notes` and other `*.md` files are `prd`. Anything else is `null`.

- [ ] **Step 1: Write the failing tests** in `test/feature/doc.test.ts`:
  - `parseDoc reads title, status, fields and sections`: a doc with `# T`, `**Status:** Draft`, `**Feature:** F3 Export (#42)` and `## A` / `### F1. X` / `## B`. Assert `title === "T"`, `status === "Draft"`, `fields.feature.value === "F3 Export (#42)"`, the section titles and levels in order, and `section(d,"a").end` is the line before `## B`.
  - `CRLF and trailing spaces parse the same`: the same doc with `\r\n` and trailing spaces gives deep-equal `title/status/fields/sections` (Review Focus 1).
  - `headings inside fences are ignored`: ```` ``` ```` blocks containing `## Not` give no section (Review Focus 2).
  - `tableIn splits cells, honoring escaped and backticked pipes`: the row `` | S1 | a \| b | `x | y` | `` gives cells `["S1","a | b","`x | y`"]`, the separator row is skipped, and `rows[0].line` is correct (Review Focus 3).
  - `setStatus replaces or inserts`: Draft becomes Approved in place; a doc without the line gets `**Status:** Approved` inserted after the title.
  - `docType by name`: one assertion per type, plus `null` for `README.md`.
- [ ] **Step 2: Run** `node --test test/feature/doc.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `src/feature/doc.ts`** with the signatures above. Normalize `\r\n` to `\n` and `trimEnd` each line before parsing, but keep `lines` 1:1 with the source lines.
- [ ] **Step 4: Run** `node --test test/feature/doc.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feature: doc parser` (with the trailers).

### Task 2: Stage names and the sign-off table

**Wave 2 · Role dev · Tier luna**

**Files:**
- Create: `src/feature/stages.ts`, `src/feature/signoff.ts`
- Test: `test/feature/signoff.test.ts`

**Interfaces:**
- Consumes: `parseDoc`, `section`, `tableIn` (Task 1).
- Produces:
  ```ts
  // stages.ts
  export const FEATURE_STAGES = ["design", "ux", "hld", "qa-plan", "plan", "build", "verify", "finish"] as const;
  export const PRD_STAGES = ["discover", "draft", "review", "backlog", "merge"] as const;
  export type FeatureStage = (typeof FEATURE_STAGES)[number]; export type PrdStage = (typeof PRD_STAGES)[number];
  export const STAGE_LABELS = ["stage:design","stage:ux","stage:hld","stage:qa-plan","stage:plan","stage:build","stage:verify","stage:done"] as const;
  export const stageLabel = (s: FeatureStage | "done"): string; // "finish" maps to "stage:verify"; "done" to "stage:done"
  export const approvalMessage = (type: DocType, key: string): string; // `${type}: approve ${key}`
  // signoff.ts
  export type Scenario = { id: string; scenario: string; source: string; mode: "automated" | "manual"; userFacing: boolean; test: string; line: number };
  export type QaVerdict = "Pass" | "Fail" | "Unverified"; export type UserVerdict = "Works" | "Broken" | "";
  export type SignoffRow = { id: string; scenario: string; mode: Scenario["mode"]; userFacing: boolean; qa: QaVerdict; user: UserVerdict; note: string };
  export function scenarios(qaPlan: Doc): Scenario[];     // rows of the Scenarios table; malformed rows skipped (check reports them)
  export function readSignoff(text: string): SignoffRow[];
  export function renderSignoff(title: string, headerLine: string, rows: SignoffRow[]): string;
  export function rebuildSignoff(sc: Scenario[], prev: SignoffRow[]): SignoffRow[]; // keeps qa/user/note by id; new ids get qa "Unverified", user ""
  export function setVerdict(rows: SignoffRow[], id: string, by: "qa" | "user", v: string, note?: string): SignoffRow[]; // throws UsageError on unknown id or invalid verdict
  export function signoffGate(rows: SignoffRow[], userVisible: boolean): { ok: boolean; blocking: string[] };
  ```
- `signoffGate` blocks:
  - any automated row whose qa is not `Pass`;
  - when `userVisible`, any user-facing row whose user verdict is not `Works`.

  `blocking` lists the ids.
- The rendered table layout is exactly the spec's `signoff.md` block.

- [ ] **Step 1: Write the failing tests:**
  - `scenarios parses the qa-plan table`: assert `mode`, `userFacing` (`y` → true) and `line`.
  - `render then read round-trips`.
  - `rebuild keeps verdicts by id and adds new rows Unverified`: drop S2, add S3.
  - `setVerdict rejects an unknown id and a bad verdict`: `assert.throws(..., /unknown scenario S9/)` and `/verdict must be one of Works, Broken/`.
  - `signoffGate`: a manual Unverified row with user Works passes; automated Fail blocks; user-facing Broken blocks only when `userVisible`.
  - `stageLabel("finish") === "stage:verify"` and `approvalMessage("plan","foo/F3-x") === "plan: approve foo/F3-x"`.
- [ ] **Step 2: Run** `node --test test/feature/signoff.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** both files with the signatures above.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feature: stages and sign-off table`.

### Task 3: Check rules for prd, architecture and ux

**Wave 3 · Role dev · Tier luna**

**Files:**
- Create: `src/feature/check.ts`
- Create: `test/fixtures/feature/` (one passing fixture per type: `prd.md`, `architecture.md`, `ux.md` plus `mockups/list.html`)
- Test: `test/feature/check.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  ```ts
  export type Finding = { path: string; line: number; message: string };
  export type CheckCtx = { exists?: (relToDocDir: string) => boolean; roles?: string[]; scenarios?: Scenario[] };
  export function checkDoc(d: Doc, c?: CheckCtx): Finding[];
  ```
- Messages (tests assert these substrings):
  - `missing section <Title>`;
  - `missing Status`;
  - `Sub-features must be a table with columns Id | Sub-feature | Epic | Serves | Depends on | Issue`;
  - `F<n> has no ### F<n> section`;
  - `F<n> has no Given/When/Then`;
  - `F<n> depends on unknown F<m>`;
  - `dependency cycle F1 -> F2 -> F1`;
  - `decision <title> has no Rejected: line`;
  - `<screen> names missing mockup <file>`;
  - `missing User-visible`.
- Required sections are exactly the spec's lists (prd: Problem, Who it serves, Outcomes, Sub-features, Out of scope, Risks and open questions; architecture: Decisions, Reuse, Interfaces, Data flow, Failure handling, Risks; ux: Flows, Screens and states, Accessibility).
- Architecture also needs a `user-visible` field matching `^(yes|no) — .+`.
- In ux, each bullet in Screens and states names a file as `` `mockups/<file>` ``.

- [ ] **Step 1: Write the failing tests:**
  - each passing fixture gives `[]`;
  - for each message above, a fixture mutated in one place gives exactly that finding at the asserted line;
  - the cycle test uses F1 depends on F2 and F2 depends on F1.
- [ ] **Step 2: Run** `node --test test/feature/check.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `checkDoc`** for `prd`, `architecture` and `ux`. Other types return `[]` until Task 4. Cycle detection is a DFS over the Depends on column; it reports the first cycle found, as a path.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feature: check prd, architecture, ux`.

### Task 4: Check rules for qa-plan and plan; checkPath

**Wave 4 · Role dev · Tier sol** (wave and dependency rules)

**Files:**
- Modify: `src/feature/check.ts`
- Add fixtures: `test/fixtures/feature/qa-plan.md`, `test/fixtures/feature/plan.md`
- Test: `test/feature/check.test.ts`

**Interfaces:**
- Consumes: `scenarios` (Task 2), `checkDoc` (Task 3).
- Produces:
  ```ts
  export type PlanTask = { n: number; name: string; role: string; tier: string; wave: number; dependsOn: number[]; files: string[]; covers: string[]; line: number };
  export function planTasks(d: Doc): PlanTask[]; // from `### Task N. <name>` sections; fields are `**Role:**` style lines or `- Role: x` bullets
  export function checkPath(root: string, relPath: string, roles: string[]): Finding[]; // reads the doc; for plan, also reads sibling qa-plan.md; sets exists relative to the doc dir
  ```
- New messages:
  - `scenario <id>: Mode must be automated or manual`;
  - `scenario <id>: User-facing must be y or n`;
  - `scenario <id>: automated scenario names no Test`;
  - `missing section Risk areas`;
  - `Task <n> missing <Field>`;
  - `Task 1 must cover every automated scenario (missing S2)`;
  - `Task 1 must be the only task in wave 1`;
  - `automated scenario <id> is not covered by any task after Task 1`;
  - `Task <a> and Task <b> share wave <w> but Task <b> depends on Task <a>`;
  - `Task <a> and Task <b> share wave <w> and both touch <file>`;
  - `Task <n>: unknown role <r>`;
  - `not a workflow doc` (from `checkPath` when `docType` is null).

- [ ] **Step 1: Write the failing tests:**
  - the passing qa-plan and plan fixtures give `[]`;
  - one mutation per message, with its line;
  - `checkPath` on a plan without a sibling qa-plan reports `missing qa-plan.md`.
- [ ] **Step 2: Run** `node --test test/feature/check.test.ts`. Expected: FAIL on the new tests.
- [ ] **Step 3: Implement** the qa-plan and plan rules, `planTasks` and `checkPath`.
- [ ] **Step 4: Run** `node --test test/feature/check.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feature: check qa-plan, plan`.

### Task 5: Ref resolution (PRD side)

**Wave 2 · Role dev · Tier luna**

**Files:**
- Create: `src/feature/ref.ts`
- Test: `test/feature/ref.test.ts`

**Interfaces:**
- Consumes: `parseDoc`, `section`, `tableIn` (Task 1).
- Produces:
  ```ts
  export type FeatureErrorCode = "not_found" | "ambiguous" | "exists" | "gate" | "findings";
  export class FeatureError extends Error { code: FeatureErrorCode; constructor(code: FeatureErrorCode, message: string) } // assigns this.code in the body (no parameter properties)
  export type FeatureRef = { kind: "prd" | "feature"; prd: string; prdPath: string; id: string | null; // "F3"
    title: string; slug: string; key: string; folder: string | null; branch: string; issue: string | null };
  export function slugify(name: string, fallback: string): string;
  export function listPrds(root: string): { prd: string; path: string }[]; // .maestro/docs/prd/*.md excluding *.notes.md; prd = name minus date prefix and .md
  export function resolveRef(root: string, ref: string): FeatureRef;      // "F3" | "<prd> F3" | "<prd>"
  export function currentRef(root: string, branch: string): FeatureRef | null; // prd/<p> → the prd; feat/... → the feature whose computed branch matches
  ```
- Rules:
  - `slugify`: NFKD, strip non-ASCII, lowercase, runs of non-`[a-z0-9]` become `-`, trim `-`, cut to 40 characters at a `-` boundary when possible; an empty result gives `fallback`.
  - A feature's `slug` is `slugify(sub-feature name, "f<n>")`, its `folder` is `.maestro/docs/features/<prd>/F<n>-<slug>`, its `branch` is `feat/<prd>-f<n>-<slug>` and its `key` is `<prd>/F<n>-<slug>`.
  - A PRD's `branch` is `prd/<prd>`, its `key` is `<prd>` and its `folder` is null.
  - `issue` is the row's Issue cell when it is non-empty.
  - `#<n>` and `T<n>` refs throw `UsageError("issue refs need the tracker (slice A2)")`.
- Errors:
  - `FeatureError("not_found", "no F7 in any PRD")`;
  - `FeatureError("ambiguous", "F3 is in foo, bar; use \"<prd> F3\"")`.

- [ ] **Step 1: Write the failing tests:**
  - with two PRDs in a temp root, assert each ref form;
  - a bare F that is in both PRDs is `ambiguous`;
  - an unknown F is `not_found`;
  - `slugify("Export → CSV (beta)","f3") === "export-csv-beta"`, `slugify("日本","f3") === "f3"`, and a 60-character name is cut at a dash (Review Focus 4);
  - `currentRef` for `prd/foo` and for a feature branch, and `null` for `main`.
- [ ] **Step 2: Run** `node --test test/feature/ref.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/feature/ref.ts`.**
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feature: resolve PRD and feature refs`.

### Task 6: Templates and scaffold

**Wave 2 · Role dev · Tier luna**

**Files:**
- Create: `workflow/templates/{prd,notes,architecture,ux,qa-plan,plan,signoff}.md`
- Create: `src/feature/scaffold.ts`
- Modify: `package.json` (`files` adds `"workflow"`)
- Test: `test/feature/scaffold.test.ts`

**Interfaces:**
- Consumes: `FeatureRef` (Task 5; import the type only).
- Produces:
  ```ts
  export const TEMPLATE_DIR: string; // fileURLToPath(new URL("../../workflow/templates/", import.meta.url))
  export function scaffold(root: string, type: DocType, ref: FeatureRef, today: string /* yyyy-mm-dd */, dir = TEMPLATE_DIR): string; // returns the written path relative to root
  ```
- Rules:
  - Placeholders are `{{title}}`, `{{feature}}` (`F3 <title> (#42)`, or `F3 <title>` when there's no issue), `{{prd}}` (`<prdPath>@<HEAD sha>`, filled by the caller via `ref`; scaffold takes the sha from `git rev-parse HEAD` in `root`) and `{{date}}`.
  - The `prd` and `notes` types write `.maestro/docs/prd/<today>-<prd>[.notes].md`. Other types write into `ref.folder`.
  - An existing file is `FeatureError("exists", "<path> exists")`.
  - Every template starts with the header block and has every required section heading from Tasks 3 and 4, plus an HTML comment under each saying what goes there. The prd template's Sub-features table has the exact column header.

- [ ] **Step 1: Write the failing tests:**
  - each scaffolded type, run through `checkDoc`, gives no `missing section` or `missing Status` finding;
  - placeholders are all replaced (`!/\{\{/.test(text)`);
  - an existing target throws `exists`;
  - the prd path uses `today`.
- [ ] **Step 2: Run** `node --test test/feature/scaffold.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the templates and `scaffold`.**
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feature: doc templates and scaffold`.

### Task 7: Approval history and derived stage

**Wave 5 · Role dev · Tier sol**

**Files:**
- Create: `src/feature/history.ts`, `src/feature/stage.ts`
- Test: `test/feature/stage.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2, 4 and 5 (`planTasks`, `readSignoff`, `signoffGate`, `approvalMessage`, `FeatureRef`).
- Produces:
  ```ts
  // history.ts
  export function approvalCommit(root: string, relPath: string, type: DocType, key: string, env: Record<string, string>): string | null; // git log -1 --format=%H --fixed-strings --grep=<approvalMessage> -- <path>
  export function changedSinceApproval(root: string, relPath: string, type: DocType, key: string, env: Record<string, string>): boolean; // true when Approved without an approval commit, or `git diff --quiet <sha> -- <path>` exits 1
  export function taskCommits(root: string, base: string, env: Record<string, string>): Set<number>; // subjects of base..HEAD matching /\bplan task (\d+)\b/i
  // stage.ts
  export type DocState = { type: DocType; path: string; status: Status | null; changed: boolean }; // status null = missing
  export type StageReport = { ref: FeatureRef; track: "prd" | "feature"; stage: PrdStage | FeatureStage; docs: DocState[];
    userVisible: boolean | null; openTasks: number[]; blocking: string[]; reason: string };
  export function deriveStage(root: string, ref: FeatureRef, base: string, env: Record<string, string>): StageReport;
  ```
- A doc whose `changed` is true counts as not approved.
- PRD track:
  1. no notes → `discover`;
  2. no PRD → `draft`;
  3. PRD not Approved → `review`;
  4. any Sub-features row without an Issue → `backlog`;
  5. else `merge`.
- Feature track:
  1. no `architecture.md` → `design`;
  2. `architecture.md` Draft with `userVisible` and `ux.md` not Approved → `ux`;
  3. architecture not Approved → `hld`;
  4. qa-plan not Approved → `qa-plan`;
  5. plan not Approved → `plan`;
  6. any `planTasks` n not in `taskCommits` → `build`;
  7. `signoffGate` not ok, or signoff.md missing → `verify`;
  8. else `finish`.
- `reason` is one sentence naming the doc or tasks, e.g. `architecture.md changed since approval`.
- `base` is `git merge-base HEAD <main branch>`. The caller passes it.

- [ ] **Step 1: Write the failing tests** (a temp repo per test; commit the fixture docs, then approve by committing with `approvalMessage`):
  - every stage in order on the PRD track;
  - every stage in order on the feature track;
  - `User-visible: no` goes from `design` straight to `hld` with no `ux`;
  - editing an approved `architecture.md` after its approval commit drops the stage back to `hld` with `reason` naming it;
  - an `Approved` doc with no approval commit counts as changed;
  - `build` lists `openTasks` until commits `plan task 1` and `plan task 2` exist.
- [ ] **Step 2: Run** `node --test test/feature/stage.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `history.ts` and `stage.ts`.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feature: approval history and derived stage`.

### Task 8: Approve

**Wave 5 · Role dev · Tier luna**

**Files:**
- Create: `src/feature/approve.ts`
- Test: `test/feature/approve.test.ts`

**Interfaces:**
- Consumes: `checkPath` (Task 4), `setStatus`, `docType` (Task 1), `approvalMessage` (Task 2), `currentRef`/`FeatureRef`, `FeatureError` (Task 5).
- Produces:
  ```ts
  export type Approval = { root: string; path: string; type: DocType; key: string; commit: string; ref: FeatureRef };
  export type Mirror = (a: Approval) => Promise<void>;
  export async function approve(o: { root: string; path: string; ref: FeatureRef; roles: string[]; env: Record<string, string>; mirror?: Mirror }):
    Promise<{ commit: string; type: DocType; key: string; mirror: "done" | "skipped" | { error: string } }>;
  ```
- Steps:
  1. `checkPath`; findings throw `FeatureError("findings", <n> findings; run maestro feature check <path>)`.
  2. `setStatus(..., "Approved")` and write the file.
  3. `git commit -m <approvalMessage(type, key)> -- <path>`, which commits only that path. The subject is exactly the approval message, because `approvalCommit` greps for it.
  4. Call `mirror` when given; a throw becomes `{error}` and does not undo the commit.

  When the doc is already Approved and unchanged since approval, it's a no-op that returns the existing commit and `mirror: "skipped"`.

- [ ] **Step 1: Write the failing tests:**
  - the commit touches only the doc (`git show --name-only`);
  - another file that is staged and another that is modified stay staged and modified after approval (Review Focus 5);
  - findings refuse and leave the file unchanged;
  - a mirror that throws gives `{error}` and the commit exists;
  - with no mirror, `"skipped"`;
  - re-approving an unchanged doc is a no-op.
- [ ] **Step 2: Run** `node --test test/feature/approve.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `approve`.**
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feature: approve docs`.

### Task 9: CLI and MCP surfaces

**Wave 6 · Role dev · Tier luna**

**Files:**
- Modify: `src/cli/args.ts` (USAGE lines and `SPECS.feature`), `src/cli/main.ts` (a `case "feature"`), `src/mcp/tools.ts` (`feature_*` tools; `guarded` maps `FeatureError`)
- Create: `src/feature/surface.ts` (shared glue used by both surfaces)
- Test: `test/cli/feature.test.ts`, `test/mcp/feature.test.ts`

**Interfaces:**
- Consumes: Tasks 2 and 4–8.
- Produces (`surface.ts`, used by A2 to add `start`/`finish`):
  ```ts
  export function featureRoot(cwd: string, env: Record<string, string>): { root: string; branch: string; base: string }; // git toplevel, current branch, merge-base with the main checkout's branch
  export function refFor(cwd: string, env: Record<string, string>, ref?: string): FeatureRef; // explicit ref, else currentRef; else FeatureError("not_found","not in a PRD or feature worktree; pass REF")
  ```
- CLI (JSON on stdout):
  ```
  maestro feature resolve REF
  maestro feature stage [REF]
  maestro feature check DOC|REF          (REF checks every existing doc of that feature)
  maestro feature new TYPE [REF]
  maestro feature approve DOC
  maestro feature signoff [REF] [--set S<n>=<verdict>]... [--by qa|user] [--note T]   (no --set: prints rows; also rebuilds from qa-plan.md)
  ```
- Exit codes: `check` with findings exits 1 and prints `{findings}`. `FeatureError` exits 1 with its message on stderr. `UsageError` exits 2.
- MCP tools `feature_resolve {ref}`, `feature_stage {ref?}`, `feature_check {target}`, `feature_new {type, ref?}`, `feature_approve {path}`, `feature_signoff {ref?, set?: Record<string,string>, by?, note?}`. `feature_check` returns `{findings}` and is not an error; `FeatureError` is a tool error.
- `approve` from the surfaces passes the enabled role names from the loaded config and no mirror (A2 adds it).

- [ ] **Step 1: Write the failing tests** (use `makeProject` from `test/helpers/project.ts` plus committed fixture docs):
  - each CLI subcommand's JSON output;
  - `check` with a broken doc exits 1;
  - an unknown ref exits 1 with stderr `no F9 in any PRD`;
  - a bad flag exits 2;
  - each MCP tool round-trips through `createServer`;
  - `FeatureError` is `isError: true`.
- [ ] **Step 2: Run** `node --test test/cli/feature.test.ts test/mcp/feature.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `surface.ts`, then the CLI case and the MCP tools.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: all PASS, typecheck clean.
- [ ] **Step 5: Commit** `feature: CLI and MCP surfaces`.
