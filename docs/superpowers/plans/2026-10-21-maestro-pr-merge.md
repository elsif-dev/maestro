# Gated PR Merge Implementation Plan

> **For agentic workers:** this repo executes plans through Maestro roles (AGENTS.md "Dispatching work"). The controller dispatches each task to `dev` (omit `tier`), reviews with `reviewer` tagged `reviews: <run_id>`, and commits. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Add `pr_merge`. It evaluates fixed gates and merges the worktree's PR only when they all pass. Add a `maestro:signoff` skill for user sign-off, and wire both into the controller finish flow.

**Architecture:** `src/pr/gates.ts` classifies the PR and evaluates gates from injected deps (PR client, git, store, tracker). `src/pr/merge.ts` runs the gates, re-checks the head, and calls GitHub's merge API with `sha`. Dispatch records each attempt's worktree tree so the reviewer gate can prove the reviewer saw the PR head's exact contents. Skills and the coordination text only call the tools.

**Tech Stack:** Node ≥24.16, erasable TypeScript, `node:test`, `zod`, `gh` via `ghJson`, SQLite store.

**Spec:** `docs/superpowers/specs/2026-10-21-maestro-pr-merge-design.md`

## Global Constraints

- Erasable TS only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies.
- Only `src/config/` and `src/runner/` read `process.env`.
- Migrations are append-only. The new id is `2026-10-21-attempts-tree`.
- Tests never call real `gh`, a model CLI or a mux. Use `test/helpers/fake-gh.ts` and `fake-herdr.ts`.
- Work test first. Agents run the full suite with `npm run test:quiet`.
- The merge uses `merge_method: "merge"` and `sha: <gated head>`. It never deletes the remote branch.
- Gate errors fail the gate (`ok: false`, with the error's first line). They never pass and never throw past the tool.

## Review Focus

1. **A `gh` error during evaluation** (rate limit, auth) must fail that gate, not throw or pass. Test in Task 4.
2. **The head moves between evaluation and merge** (a push lands mid-call) → `merged: false`, `pr-open` gate fails with `head moved`. Test in Task 5.
3. **A reviewer run with no recorded tree** (attempts created before the migration) → the reviewer gate fails with `no reviewed tree recorded`. Test in Task 4.
4. **More than 4 user-facing scenarios**: the signoff skill must chunk options 4 per question. Pinned in the Task 7 skill text.
5. **A docless PR whose diff touches `pr.user_facing_paths`** → `kind: "user-facing"` and `signoff` fails with `no feature docs to sign off`. Test in Task 4.

---

### Task 1: Record the reviewed tree on each attempt

**Files:**
- Modify: `src/store/migrations.ts` (append), `src/store/store.ts` (`Attempt`), `src/store/sqlite.ts` (`ATTEMPT_COLS`), `src/worktree/worktree.ts`, `src/dispatch/launch.ts` (`buildAttempt`), `agents/reviewer.md`
- Test: `test/worktree/worktree.test.ts`, `test/store/sqlite.test.ts`, `test/dispatch/launch-wait.test.ts` (or the existing buildAttempt test file)

**Interfaces:**
- Produces: `worktreeTree(cwd: string, env: Record<string,string>): { tree: string; head: string } | null` in `src/worktree/worktree.ts`. `Attempt.tree?: string`, `Attempt.head?: string`.

- [ ] **Step 1: Write the failing tests**
  - `worktreeTree` on a clean repo returns `{ tree: git rev-parse HEAD^{tree}, head: git rev-parse HEAD }`.
  - With an uncommitted edit plus an untracked file, the returned tree differs from `HEAD^{tree}`. After `git add -A && git commit`, `HEAD^{tree}` equals that earlier tree.
  - The real index is untouched: `git status --porcelain` output is identical before and after.
  - A non-git dir returns `null`.
  - sqlite: inserting an attempt with `tree`/`head` round-trips through `getAttempt`.
  - `buildAttempt` for a run whose `cwd` is a git repo sets `a.tree` and `a.head`.
- [ ] **Step 2: Run them and confirm they fail**
  Run: `node --test test/worktree/worktree.test.ts test/store/sqlite.test.ts`. Expected: FAIL (`worktreeTree` is not exported; no `tree` column).
- [ ] **Step 3: Implement**
  - Migration: `{ id: "2026-10-21-attempts-tree", sql: "ALTER TABLE attempts ADD COLUMN tree TEXT; ALTER TABLE attempts ADD COLUMN head TEXT;" }`. Add `tree` and `head` to `ATTEMPT_COLS`.
  - `worktreeTree`: a temp index file under `os.tmpdir()`. Run `git read-tree HEAD`, then `git add -A`, then `git write-tree`, all with `GIT_INDEX_FILE` set in the env passed to `execFileSync`. Delete the temp file in `finally`. Return `null` on any git error.
  - `buildAttempt` sets `tree`/`head` from `worktreeTree(run.cwd, ctx.env)` when non-null.
  - `agents/reviewer.md`: replace `End with a short report and a verdict: approve or approve after fixes.` with `End with a short report, then exactly one final line: verdict: approve, or verdict: changes when any finding must be fixed first.`
- [ ] **Step 4: Run the tests and confirm they pass**, then `npm run test:quiet` (all pass).
- [ ] **Step 5: Commit** `feat(dispatch): record each attempt's worktree tree for review gating (plan task 1)`

### Task 2: PR client: draft, mergeability, review threads, merge

**Files:**
- Modify: `src/pr/github-pr.ts`, `test/helpers/fake-gh.ts`
- Test: `test/pr/github-pr.test.ts`

**Interfaces:**
- Produces:
  - `Pull` gains `draft: boolean; mergeable: boolean | null; mergeableState: string`.
  - `prClient(...).reviewThreads(n: number): Promise<{ resolved: boolean; path: string | null; url: string }[]>`. This is GraphQL `pullRequest.reviewThreads(first:100, after:$cursor){ nodes{ isResolved path comments(first:1){ nodes{ url } } } pageInfo{ hasNextPage endCursor } }`, paginated.
  - `prClient(...).merge(n: number, o: { sha: string; method: "merge" }): Promise<{ sha: string }>`. This is `PUT repos/{repo}/pulls/{n}/merge` with body `{ merge_method, sha }`.
- `FakeGhPull` gains `draft?`, `mergeable?`, `mergeable_state?` and `threads?: { resolved: boolean; path?: string }[]`.
  - The fake's merge sets `state: "closed"`, `merged: true` and `mergeSha`, and logs the call.
  - It answers 409 `Head branch was modified` when `sha !== pull.sha`, and 405 when `mergeable === false`.

- [ ] **Step 1: Write the failing tests**
  - `get` maps `draft`, `mergeable` and `mergeable_state`.
  - `reviewThreads` returns 3 threads (1 unresolved) across two pages.
  - `merge` with a matching sha → returns `{sha}`. `get` then shows `merged: true`, and the recorded call's stdin has `"merge_method":"merge"` and the sha.
  - `merge` with a stale sha rejects with an error whose message contains `409`.
- [ ] **Step 2: Run** `node --test test/pr/github-pr.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the three client additions and the fake-gh routes (`PUT .../pulls/N/merge`; a GraphQL query containing `reviewThreads`).
- [ ] **Step 4: Run** the test file, then `node --test test/helpers/fake-gh.test.ts test/pr/*.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pr): client support for draft, mergeability, review threads and merge (plan task 2)`

### Task 3: Config key `pr.user_facing_paths`

**Files:**
- Modify: `src/config/schema.ts` (`PrConfig`, `PrConfigSchema`, its `.default({...})`)
- Test: `test/config/load.test.ts`

**Interfaces:**
- Produces: `PrConfig.user_facing_paths: string[]` (default `[]`).

- [ ] **Step 1: Write the failing test:** a config with `pr: {user_facing_paths: ["plugin/skills/**"]}` loads with that list. A config without it loads `[]`. A non-string entry is a ConfigError.
- [ ] **Step 2: Run** `node --test test/config/load.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**: `z.array(z.string().min(1)).default([])`, and add it to the object default.
- [ ] **Step 4: Run** the config tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(config): pr.user_facing_paths (plan task 3)`

### Task 4: Classification and gate evaluation

**Files:**
- Create: `src/pr/gates.ts`
- Test: `test/pr/gates.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `Attempt.tree`, and `Store.listRuns` / `Store.attempts`.
  - Task 2: `Pull.draft`, `mergeable`, `mergeableState`, `reviewThreads`.
  - Task 3: `user_facing_paths`.
  - Existing: `deriveStage`, `readSignoff`, `scenarios`, `judge`, `Tracker.relations`.
- Produces:

```ts
export type Gate = { name: GateName; ok: boolean; detail: string };
export type GateName = "pr-open" | "mergeable" | "checks" | "review-threads" | "blocking-issues" | "docs-approved" | "qa" | "reviewer" | "signoff" | "merge";
export type Kind = "user-facing" | "backend" | "mixed";
export type GateDeps = {
  client: Pick<ReturnType<typeof prClient>, "get" | "checks" | "reviewThreads">;
  store: Store; env: Record<string, string>; cfg: Config;
  tracker: Tracker | null;
  feature: { root: string; ref: FeatureRef; base: string } | null; // null = no feature docs
  issueRef: string | null;  // feature issue, else `Closes #N` from the PR body
  changedPaths: string[];   // git diff --name-only <pr.base>...HEAD
};
export function classify(d: Pick<GateDeps, "feature" | "cfg" | "changedPaths">): Kind;
export async function evaluateGates(d: GateDeps, o: { worktree: string; pr: number; localHead: string }): Promise<{ kind: Kind; head: string; tree: string; gates: Gate[] }>;
```

Gate rules are exactly the spec's tables:
- Gate order is the `GateName` order, without `merge`. `signoff` is present only for user-facing and mixed PRs.
- Doc-dependent gates without feature docs are `ok: true, detail: "n/a: no feature docs"`. Exception: `signoff` on a docless user-facing PR is `ok: false, detail: "no feature docs to sign off"`.
- `checks` uses `judge(await client.checks(head), { elapsedMs: Infinity, appearMs: 0 })`. `green` and `no_checks` pass. `pending` fails with `checks pending: <names>`, and `red` fails with the failing names.
- The `reviewer` gate considers runs with `role === "reviewer"` whose `cwd` is `worktree` or inside it. Take the latest concluded attempt by `ended_at`. Pass when its `tree === git rev-parse <head>^{tree}` and the last line of the run report's `result` matching `/^verdict:\s*(\w+)/m` is `approve`.
  - Missing tree → `no reviewed tree recorded`.
  - Tree mismatch → `reviewer approved tree <7>, head tree is <7>`.
  - No reviewer run → `no reviewer run in this worktree`.
- `mixed` means user-facing and some changed path is outside `cfg.docs_paths` globs and the feature folder. Match globs with `path.matchesGlob` (Node ≥22).
- Every gate body runs in its own try/catch. A thrown error becomes `ok: false` with the first line of the message.

- [ ] **Step 1: Write the failing tests** in `test/pr/gates.test.ts`. Use a temp git repo with feature docs built the way `test/feature/*` fixtures build them, a fake-gh client and an in-memory store. Tests:
  - `classify`: architecture `User-visible: yes` → user-facing; scenario `y` with `src/x.ts` changed → mixed; docless with no matching glob → backend; docless touching `plugin/skills/a.md` with glob `plugin/skills/**` → user-facing.
  - The all-green feature fixture → every gate `ok`, and the names equal the expected ordered list.
  - Each failing case gives its exact detail:
    - draft → `pr-open` `PR is a draft`;
    - local head differs → `pr-open` `local HEAD <7> is not PR head <7>`;
    - `mergeable_state: "dirty"` → `mergeable` fails;
    - one unresolved thread → `review-threads` `1 unresolved review thread`;
    - an open blocker → `blocking-issues` `#41 blocks #38 and is open`;
    - stage `verify` → `docs-approved` fails with the stage reason;
    - an automated scenario Unverified → `qa` `S2 QA is Unverified`;
    - user verdict Broken → `signoff` `S3 user verdict is Broken`.
  - Reviewer: tree match + `verdict: approve` → ok; `verdict: changes` → fail; tree mismatch → fail; missing tree → fail.
  - `client.checks` throwing `HTTP 403 rate limit` → `checks` `ok:false`, detail `HTTP 403 rate limit`, and the other gates are still evaluated.
- [ ] **Step 2: Run** `node --test test/pr/gates.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/pr/gates.ts` to the interface above.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pr): classify PRs and evaluate merge gates (plan task 4)`

### Task 5: `pr_merge` tool, MCP and CLI

**Files:**
- Create: `src/pr/merge.ts`
- Modify: `src/mcp/tools.ts` (register after `pr_rerun`), `src/cli/main.ts` (`case "pr"`: `merge` subcommand and usage string)
- Test: `test/pr/merge.test.ts`, the existing MCP tool-list test, the CLI `pr` test

**Interfaces:**
- Consumes: Task 4's `evaluateGates`, `classify`, `Gate`, `Kind`. Task 2's `client.merge`. Existing `readPr`, `worktreeOf`, `resolveRepo`, `featureRoot`/`refFor`, `trackerFor`.
- Produces: `prMerge(ctx: Ctx, o: { cwd: string; dryRun?: boolean; bin?: string }): Promise<MergeResult>`, where `MergeResult = { mergeable: boolean; merged: boolean; kind: Kind; pr: number; url: string; head: string; gates: Gate[]; merge_sha?: string }`.
  - MCP `pr_merge {dry_run?, cwd?}`.
  - CLI `maestro pr merge [--dry-run] [--json]`. Text output is one line per gate, `ok|FAIL <name>: <detail>`, then `merged <sha>` or `not merged`.

- [ ] **Step 1: Write the failing tests** with fake gh and the Task 4 fixture:
  - All gates pass → `merged: true`, `merge_sha` set, and fake-gh recorded exactly one merge call with the gated head sha.
  - `dryRun` → `mergeable: true, merged: false`, no merge call.
  - One failing gate → `merged: false`, no merge call.
  - The head moves after evaluation (the test changes fake state between `get` calls) → `merged: false`, `pr-open` detail `head moved`, no merge call.
  - Fake merge 405 → `merged: false`, the last gate is `{name: "merge", ok: false}` with GitHub's message.
  - No PR recorded → rejects with `UsageError` `no PR for this worktree; run pr_create first`.
  - The MCP list includes `pr_merge`.
  - The CLI `pr merge --dry-run --json` prints valid JSON with `gates`.
- [ ] **Step 2: Run** `node --test test/pr/merge.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `prMerge`:
  1. Resolve the PR state.
  2. Build `GateDeps`: the feature from `refFor` when the branch resolves to a feature with a folder, else `null`. `issueRef` from the worktree muxState or the PR body. `changedPaths` from `git diff --name-only <pr.base>...HEAD`.
  3. Run `evaluateGates`. If every gate is ok and this is not a dry run, re-`get` the PR and compare the head.
  4. Call `client.merge`, catching errors into the `merge` gate.
- [ ] **Step 4: Run** the merge, MCP and CLI tests, then `npm run test:quiet`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pr): pr_merge tool with gated, head-pinned merge (plan task 5)`

### Task 6: Sign-off sheet and `signoff_open`

**Files:**
- Modify: `src/feature/surface.ts` (`featureSignoffSheet`, `featureSignoffOpen`), `src/mux/mux.ts` (optional `openTab`), `src/mux/herdr.ts`, `src/mux/none.ts`, `src/mcp/tools.ts` (`signoff_open`), `src/cli/main.ts` (`feature signoff-sheet`, `feature signoff-open`)
- Test: `test/feature/surface.test.ts` (or a new `test/feature/signoff-sheet.test.ts`), `test/mux/herdr.test.ts`

**Interfaces:**
- Produces:
  - `featureSignoffSheet(cwd, env, ref?): string`. A heading `Sign-off: <id> <title>`, one block per user-facing row (`S<n>  <scenario>`, `  source: <source>  QA: <verdict>`), then `Answer in the controller session.`
  - `Multiplexer.openTab?(o: { cwd: string; label: string; command: string; env: Record<string,string>; workspace?: unknown }): Promise<unknown>`.
  - `featureSignoffOpen(ctx, { cwd, ref? }): Promise<{ opened: boolean; sheet: string; command: string }>`.
- The tab's command is `<self> feature signoff-sheet <ref>; exec "${SHELL:-sh}"`. Label it `signoff: <id>`. Use the worktree's workspace from `store.muxState.get("worktree", <root>)`, as `workspaceFor` does.

- [ ] **Step 1: Write the failing tests**
  - A sheet for a fixture with S1 (y), S2 (n), S3 (y) lists S1 and S3 only, with source and QA verdict.
  - herdr `openTab` issues `tab create --workspace W --label "signoff: F1" --cwd <root>` then `pane run <pane> <command>` (assert on the fake-herdr call log).
  - With mux `none`, `featureSignoffOpen` returns `opened: false` with the sheet and command.
  - MCP `signoff_open` is registered.
- [ ] **Step 2: Run** the new tests. Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces. cmux gets no `openTab`, so it falls back like `none`.
- [ ] **Step 4: Run** the tests, then `npm run test:quiet`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(feature): signoff sheet and signoff_open tab (plan task 6)`

### Task 7: Skills and finish-flow wiring

**Files:**
- Create: `plugin/skills/pr-merge/SKILL.md`, `plugin/skills/signoff/SKILL.md`
- Modify: `plugin/skills/pull-request/SKILL.md` (Rules plus a `## Merge` section), `plugin/skills/feature-start/stages/f7-verify.md` (Gate), `plugin/skills/feature-start/stages/f8-finish.md` (Exit), `src/worktree/coordination.ts`
- Test: `test/worktree/coordination.test.ts`, plus any skill-frontmatter test under `test/plugin/`

**Interfaces:**
- Consumes: `pr_merge` (Task 5), `signoff_open` (Task 6), `feature_signoff {by:"user"}` (existing).

Exact copy decisions:
- **`coordination.ts`:** replace the line `Watch it with \`pr_watch {until: "merged"}\` …Done means merged, not green.` with these lines:
  - `Watch it with \`pr_watch\` until green or no_checks, fixing red checks per the skill's triage. Then merge with the maestro:pr-merge skill (\`pr_merge\`); it merges only when every gate passes.`
  - `If pr_merge refuses, send the starting session and your user each failing gate's detail, then watch with \`pr_watch {until: "merged"}\` and a long \`timeout_min\` for a human merge. Done means merged, not green.`
  - In the notify line, the merge sha is `from pr_merge's or pr_watch's \`merge_sha\``. Keep every other line.
- **`pr-merge` skill** (frontmatter `name: pr-merge`; description `Use when a controller's PR is green and it may merge it itself, only through the pr_merge gates.`): it calls `pr_merge` and never judges, argues with or works around a gate. Results:
  - On `merged`: `result: PR #N merged at <merge_sha>`.
  - On a refusal: list each `FAIL` gate with its detail, then name the real fix per gate:
    - `reviewer` → a reviewer round at the current head;
    - `signoff` → the `maestro:signoff` skill;
    - `review-threads` → address and resolve the threads;
    - `qa` → `qa` verify;
    - `blocking-issues` → wait or ask;
    - `checks`/`mergeable` → the pull-request triage.
  - It may call `pr_merge` again after a fix. Otherwise it falls back to `pr_watch {until:"merged"}`.
  - It ends on one line: `result:`, `needs input:` or `failed:`.
- **`signoff` skill:** the spec's five steps verbatim in substance. The AskUserQuestion is multiSelect, with at most 4 scenarios per question and 4 questions per call. Unchecked → the follow-up question. Record with `feature_signoff {set, by:"user", note}`. Never record a verdict the user did not give.
- **pull-request Rules:** `Never edit PR state by hand (labels, reviewers) — only through pr_create, pr_watch and pr_rerun. Merge only through pr_merge (maestro:pr-merge).`
- **f7 Gate:** `Run the maestro:signoff skill for every user-facing scenario.` (replaces the single AskUserQuestion).
- **f8 Exit:** after `pr_create`, `pr_watch` until green, then `maestro:pr-merge`. On a refusal, report the gates and `pr_watch {until: "merged"}`.

- [ ] **Step 1: Write the failing tests**
  - `coordinationSection("x")` contains `maestro:pr-merge`, `pr_merge`, `If pr_merge refuses`, and still contains `remove_worktree`.
  - The skill-frontmatter test (if present) picks up the two new skills.
- [ ] **Step 2: Run** `node --test test/worktree/coordination.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write** the skills and edits above.
- [ ] **Step 4: Run** the tests, then `npm run test:quiet`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(skills): pr-merge and signoff skills; controllers merge through gates (plan task 7)`

### Task 8: Docs (tech-writer)

**Files:**
- Modify: the PR section of `docs/` (find it with `grep -rl pr_watch docs/`) and `README.md` if it lists pr tools.

- [ ] Document `pr_merge` / `maestro pr merge`, the gates table (from the spec), `pr.user_facing_paths`, `signoff_open`, and the reviewer `verdict:` line. Commit `docs: gated PR merge (plan task 8)`.

## Waves

- **Wave 1:** Tasks 1, 2, 3. File-disjoint.
- **Wave 2:** Tasks 4 and 6. Disjoint: Task 6 touches `tools.ts`/`main.ts`, and Task 4 does not.
- **Wave 3:** Task 5. It touches `tools.ts`/`main.ts` after Task 6.
- **Wave 4:** Tasks 7 and 8.
