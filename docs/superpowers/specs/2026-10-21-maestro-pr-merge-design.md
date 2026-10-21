# Gated PR merge

A controller may merge its own PR, but only when explicit gates pass. The user's rule:

- **User-facing changes:** the user has explicitly signed off on the interactions.
- **Backend changes:** every outstanding item from the BMad agents has been addressed.

A deterministic tool, `pr_merge`, decides whether the gates pass. The model never judges a gate. If any gate fails, the controller does not merge. It tells the user what is missing and keeps waiting for a human merge with `pr_watch {until: "merged"}`.

## Classification

`kind` is `user-facing`, `backend` or `mixed`, derived from the worktree:

- **With feature docs** (the branch resolves to a feature ref with a folder):
  - The PR is user-facing when `architecture.md` says `User-visible: yes`, or `qa-plan.md` has any scenario with `User-facing` `y`.
  - It is `mixed` when it is user-facing and `git diff --name-only <base>...<head>` also touches paths outside `docs_paths` and the feature folder.
  - Otherwise it is `backend`.
- **Without feature docs** (plain `start_work` bugs and tasks): `backend`, unless the diff touches a path matching a glob in the new config key `pr.user_facing_paths`. That key is a list of globs and defaults to `[]`. Such a PR is `user-facing`. It has no sign-off to check, so it always refuses.

## Gates

Each gate returns `{name, ok, detail}`. `detail` says exactly what is missing (`S3 user verdict is Broken`, `2 unresolved review threads`, `#41 blocks #38 and is open`).

### Every PR

| Gate | Passes when |
|---|---|
| `pr-open` | The PR is open, not a draft, and its head equals the local `HEAD` of the worktree. |
| `mergeable` | GitHub's `mergeable` is `true` and `mergeable_state` is not `dirty` or `blocked`. |
| `checks` | The same verdict `pr_watch` computes is `green` or `no_checks`. |
| `review-threads` | No review thread on the PR has `isResolved: false` (GraphQL `reviewThreads`). |
| `blocking-issues` | The PR's issue has no open `blockedBy` relation. The issue is the feature ref's issue, or `Closes #N` in the PR body. The gate passes with `no linked issue` when there is no issue or no tracker. |
| `docs-approved` | Feature docs only: `deriveStage` returns `finish`, so every required doc is `Approved` and unchanged since approval. This covers po and architect review. |
| `qa` | Feature docs only: every automated scenario in `signoff.md` has QA `Pass`. |
| `reviewer` | The latest concluded `reviewer` attempt whose cwd is inside this worktree recorded a `tree` equal to `<head>^{tree}`, and its result's last `verdict:` line is `verdict: approve`. |

Gates that do not apply (no feature docs) are reported with `ok: true` and `detail: "n/a: no feature docs"`. That way the list always shows them.

### User-facing and mixed PRs, additionally

| Gate | Passes when |
|---|---|
| `signoff` | `signoff.md` exists and every user-facing row has user verdict `Works`. |

We trust the controller to record only verdicts the user gave. The `maestro:signoff` skill below is the one sanctioned way to get them.

### Reviewer tree

Reviewers usually review an uncommitted diff before the controller commits it, so the dispatch-time `HEAD` does not identify what was reviewed. When an attempt launches, dispatch records the tree of the worktree's full contents, uncommitted changes included. It computes this with a temporary `GIT_INDEX_FILE`: `read-tree HEAD`, `add -A`, `write-tree`. It also records `head`, for display only.

- Migration (append-only): `{ id: "2026-10-21-attempts-tree", sql: "ALTER TABLE attempts ADD COLUMN tree TEXT; ALTER TABLE attempts ADD COLUMN head TEXT;" }`.
- A cwd that is not a git checkout records `NULL`.
- A merge of main into the branch, or any later edit, changes the tree. It needs a fresh reviewer approval, and the refusal says so (`reviewer approved tree abc123, head tree is def456`).
- The reviewer prompt (`agents/reviewer.md`) ends: `End with exactly one final line: verdict: approve, or verdict: changes when any finding must be fixed first.`

## pr_merge tool

`src/pr/merge.ts` exports `evaluateGates(...)`, which is pure apart from injected `gh`, `git`, `store` and `tracker` dependencies, and `mergePr(...)`.

- MCP: `pr_merge {dry_run?: boolean}`.
- CLI: `maestro pr merge [--dry-run] [--json]`.
- It works from the worktree's PR, recorded by `pr_create` in `muxState("pr", worktree)`. It refuses with a usage error if there is none.

It returns `{mergeable, merged, kind, pr, url, head, gates: [{name, ok, detail}], merge_sha?}`.

Order:

1. Evaluate all gates (never short-circuit, so the user sees everything missing at once).
2. If any gate fails, or `dry_run` is set, return with `merged: false`.
3. Re-read the PR. If its head changed since step 1, return with `merged: false` and the `pr-open` gate failing with `head moved`.
4. Call `PUT repos/{repo}/pulls/{n}/merge` with `merge_method: "merge"` and `sha: <gated head>` (GitHub's equivalent of `--match-head-commit`). The remote branch is kept. `remove_worktree` still deletes the local branch.
5. If GitHub rejects the merge (405/409), return `merged: false` with a `merge` gate failing and GitHub's message. On success, return `merged: true` and `merge_sha`.

New `prClient` methods: `pull` gains `draft`, `mergeable` and `mergeableState`. New methods: `reviewThreads(n)` (GraphQL, paginated) and `merge(n, {sha, method})`.

## maestro:signoff skill

This is a new skill, `plugin/skills/signoff/SKILL.md`. It replaces the F7 verify gate's single question, and is the only way user verdicts get recorded.

1. Call `signoff_open {ref?}` (MCP; CLI `maestro feature signoff-open`). It opens a new mux tab named `signoff: <feature>` in the worktree's workspace, cwd at the worktree root. The tab runs `maestro feature signoff-sheet <ref>`, which prints every user-facing scenario: id, scenario text, source criterion and the QA verdict. Then it `exec`s the user's `$SHELL`. With mux `none`, the tool returns the sheet text and the command to run instead.
2. If the project configures a service (`services`) or `workflow.signoff_url`, the skill starts the service on its assigned port (the `ports` skill, never a hard-coded port). It also gives the user the URL and the worktree server's `/signoff/<feature>` page.
3. Ask through AskUserQuestion with `multiSelect: true`: "Which of these work as described?" Each option is one scenario (`S<n>: <scenario>`). Up to 4 options per question and 4 questions per call; more scenarios take more calls.
4. For each scenario left unchecked, ask a follow-up AskUserQuestion: "What's wrong with S<n>?" with options "Broken, I'll describe it" and "Not tried yet". Broken records `Broken` with the user's text as the note. Not tried records nothing.
5. Record verdicts with `feature_signoff {set, by: "user", note}`. Never record a verdict the user did not give in this skill.

## Wiring

- **`src/worktree/coordination.ts` finish text:**
  - The PR line stays.
  - The watch line becomes: `pr_watch` (default `until: "checks"`) until `green` or `no_checks`, fixing red per triage. Then call `pr_merge` (the `maestro:pr-merge` skill).
  - On a merge, go straight to notify and remove.
  - On a refusal, send the starting session and the user the failing gates' `detail` lines. Then `pr_watch {until: "merged"}` with a long `timeout_min` as today.
  - The notify line reads `merge_sha` from `pr_merge` or `pr_watch`, whichever reported the merge.
- **`plugin/skills/pr-merge/SKILL.md`** (new): call `pr_merge`. On `merged`, end `result: PR #N merged at <merge_sha>`. On a refusal, print each failing gate and its detail, never argue with a gate or try to satisfy it by hand, and fall back to the human-merge watch. Gates are fixed by real work: a reviewer round, the signoff skill, resolving threads. Then `pr_merge` runs again.
- **`plugin/skills/pull-request/SKILL.md` Rules:**
  - "Never edit PR state by hand (labels, reviewers, merge)" becomes "…; merge only through `pr_merge`".
  - A "Merge" section points to `maestro:pr-merge`.
- **feature-start:**
  - `stages/f7-verify.md`'s Gate uses `maestro:signoff`.
  - `stages/f8-finish.md`'s Exit runs `maestro:pr-merge` after the green watch, with the same refusal fallback.
  - The "Merge this verified feature?" question stays. It approves opening the PR and attempting the gated merge.
- **`docs/`:** the tech-writer updates the PR docs with the gates table and the new config key.

## Failure handling

- `gh` errors while evaluating fail that gate, with the error's first line in `detail`. Errors are never treated as passing.
- A store or tracker error fails its gate the same way.
- If the merge call itself throws, the tool returns `merged: false`. It never throws past the tool boundary for gate or merge failures. Usage errors (no PR recorded) still throw.

## Testing

Test first, with the fake `gh` binaries already used in `test/pr/` and temporary git repos. No real `gh` and no real mux.

- Classification: docs `user-visible`, scenario `y`, mixed paths, docless with and without `user_facing_paths`.
- Each gate passing and failing, including errors. The reviewer gate covers tree match and mismatch, `verdict: changes`, and a missing tree.
- `mergePr` merges only when every gate passes, sends `sha`, refuses on `dry_run`, refuses on a moved head, and maps a 405 to a failing `merge` gate.
- Tree recording at launch, with uncommitted changes, plus the migration.
- `signoff-sheet` output and `signoff_open` with the `none` mux.
- The coordination finish text contains the `pr_merge` step and the refusal fallback.

## Out of scope

- Cryptographic proof that the user wrote a verdict. We trust the controller, by decision.
- Auto-merging PRs that a controller did not create through `pr_create`.
- Squash or rebase merges, and remote branch deletion.
