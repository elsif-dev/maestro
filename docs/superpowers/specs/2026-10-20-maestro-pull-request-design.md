# Maestro pull request: design

Status: design approved in conversation 2026-10-20; awaiting written-spec
review. Builds on the core, inbox, worktrees and issue-management specs.
Prior art: sagaly's `/watch-ci` skill
(`sagaly/.agents/skill-sources/watch-ci/SKILL.md`).

## Goal

A `pull-request` plugin skill that, from a feature worktree's controller:

1. opens (or reuses) a GitHub pull request for the worktree's branch,
2. starts a **watcher** that ends on its own, and
3. actively resolves failing checks by dispatching `dev` and `reviewer`
   runs, committing, pushing and watching again, within fixed caps.

**Done means:** the skill ships in `plugin/skills/pull-request/`, the
`pr_create`, `pr_watch` and `pr_rerun` MCP tools and `maestro pr` CLI
commands exist, and the tests below pass against the fake `gh`.

## Decisions

| Question | Decision |
|---|---|
| Where does it end? | At green. The user merges. The watcher also ends on merged, closed, timeout, no checks, head moved, or error. |
| What is the watcher? | A Maestro run with a built-in non-LLM `watch` runtime. The controller waits on it with the existing `wait`. |
| Fix policy | Sagaly-style: triage into ours / flaky / base broken / not ours; one rerun per check; at most 3 pushed fix rounds; escalate otherwise. |
| Review comments | Out of scope. The report carries `review_decision` so the controller can mention it. |

## Out of scope

- Merging, auto-merge and post-merge cleanup.
- Acting on review comments or review threads.
- Rebasing, force-pushing, or resolving base-branch conflicts.
- Forges other than GitHub.
- Changing the BMAD workflow's F8 (it still merges locally).

## Components

New code lives in `src/pr/`; existing files get small edits only.

| Unit | Responsibility |
|---|---|
| `src/pr/github-pr.ts` | PR client over an injectable `gh` binary, built on the same `gh api` call and error classification as `src/tracker/github.ts` (shared helper extracted if needed, not a second client). Pulls: find open PR by head branch, create, update, get. Checks: check runs and commit statuses for a SHA. Actions: rerun failed jobs of a workflow run, download a job's logs. |
| `src/pr/create.ts` | `prCreate(ctx, o)`: push and create or reuse the PR. |
| `src/pr/checks.ts` | Pure: bucket check runs and statuses into pass, fail, pending; compute a verdict from a snapshot. |
| `src/pr/poll.ts` | The watch loop run by `maestro _pr-poll`. Prints one final JSON verdict line. |
| `src/pr/logs.ts` | Pure: trim a job log for the report. |
| `src/pr/state.ts` | Per-worktree PR state in `muxState` (kind `pr`, keyed by worktree path). |
| `src/pr/watch.ts` | `startWatch(ctx, o)`: records and hosts a `pr-watch` run. |
| `src/runtimes/watch.ts` | The `watch` runtime adapter. |
| `plugin/skills/pull-request/SKILL.md` | Drives the lifecycle. |

Edits: `src/runtimes/index.ts` (register `watch`), `src/mcp/tools.ts`
(three tools), `src/cli/main.ts` (`pr create|watch|rerun`, hidden
`_pr-poll`), `src/config/schema.ts` (`pr:` block).

## PR state

Stored with `ctx.store.muxState.set("pr", <worktree path>, JSON)`:

```json
{ "number": 12, "url": "https://github.com/o/r/pull/12", "branch": "feat/x",
  "base": "main", "rounds": 1, "reruns": { "test (ubuntu)": 1 } }
```

It survives a resumed or restarted controller, so caps hold across calls.

## Configuration

```yaml
pr:
  max_rounds: 3     # pushed fix rounds per PR
  rerun_cap: 1      # reruns per check name per PR
  max_passes: 3     # dev/reviewer passes per round (skill-enforced)
  interval_s: 30    # poll interval
  appear_s: 600     # how long to wait for any check to appear
```

All keys are optional with these defaults.

## `pr_create`

Input `{title, body, base?, draft?}`; CLI `maestro pr create --title T
(--body B | --body-file F) [--base B] [--draft]`.

1. Resolve the worktree from the cwd and the repo with the tracker's
   `src/tracker/repo.ts` detection.
2. Refuse with a usage error when the worktree has uncommitted changes,
   when HEAD is detached, or when the branch has no commits ahead of base.
3. `base` defaults to the repo's default branch (`GET repos/:r`); worktree
   state records a base commit, not a branch.
4. `git push -u origin <branch>` (no force).
5. If an open PR exists for the branch, reuse it and update title and body
   when given; otherwise create it.
6. When the worktree's saved state has an `issue`, append `Closes #N` to
   the body (once) and comment `PR opened: <url>` on the issue through the
   tracker. Labels are left alone: `status:in-progress` stays until merge,
   `Closes` closes the issue on merge, and `stage:*` belongs to the BMAD
   workflow.
7. Write PR state (keeping existing `rounds` and `reruns` for a reused PR)
   and return `{number, url, created, head}`.

## `pr_watch` and the watch run

Input `{interval_s?, appear_s?, timeout_min?}`; CLI `maestro pr watch`.
Returns `{run_id}`. The controller calls `wait` with it, as for any run.

**Refusals:** no PR state for the worktree, or `rounds >= max_rounds`
(`cap reached: <n> fix rounds`).

**Run shape.** `startWatch` records a run with role `pr-watch`, tier
`watch`, runtime `watch`, model `gh`, label `PR #<n>`, the worktree as
`cwd`, and timeout `timeout_min` (default `default_timeout_min`). It is
hosted through the existing `hostAttempt`, so the detached runner, mux
pane, `status`, `stop`, deadline and finish notification all apply.

- The `watch` tier is built in, priced at zero, and never part of the
  routing ladder. A user tier named `watch` is a config error.
- The run has no fallback, no inbox injection, and no brief beyond the
  poll parameters.
- `watch` adapter: `command` returns the same `node` + Maestro CLI entry the
  runner uses for `mcp --worker`, followed by `_pr-poll --pr N --head SHA
  --interval S --appear S`; `parse` reads the last
  JSON line into `result` (the verdict JSON) and sets `isError` only for
  the `error` verdict; `view` renders tick lines for the pane;
  `canProvide` is always true; no confinement warnings.

**Each tick** (`interval_s`, default 30):

1. `GET pulls/:n`. Merged → `merged`. Closed → `closed`.
2. PR head ≠ expected head → `head_moved`.
3. Read check runs and commit statuses for the head and bucket them:
   - pass: `success`, `neutral`, `skipped`;
   - fail: `failure`, `timed_out`, `cancelled`, `action_required`,
     `startup_failure`, status `error`/`failure`;
   - pending: anything else.
4. Any fail → `red` immediately, without waiting for pending checks.
5. Nothing pending, nothing failed, at least one check → `green`.
6. No checks at all after `appear_s` → `no_checks`.

The run's deadline yields the runner's normal `timeout` status.

**`gh` errors.** Rate limits, 5xx and timeouts back off (doubling from the
interval, capped at 5 minutes) and retry. Auth and not-found end the run
with verdict `error` and the message.

**On `red`**, for each failed check:

- If its `details_url` names a GitHub Actions job, download
  `actions/jobs/:id/logs`, trim it (last 400 lines plus lines matching
  `error|fail|✗|Error:`, capped at 2000 lines) and save it to
  `.maestro/runs/<run>.<job-id>.log`.
- Look up the same check name on the base branch's latest commit and
  record `base: "pass" | "fail" | "none"`.

**Verdict JSON** (the report's `result`):

```json
{ "verdict": "red", "pr": 12, "url": "…", "head": "abc123",
  "checks": [{ "name": "test (ubuntu)", "conclusion": "failure", "url": "…",
               "log": ".maestro/runs/r_….123.log", "workflow_run": 456, "base": "pass" }],
  "pending": ["lint"], "review_decision": "CHANGES_REQUESTED" }
```

`verdict` is one of `green`, `red`, `merged`, `closed`, `head_moved`,
`no_checks`, `error`. Logs are never inlined.

## `pr_rerun`

Input `{check}`; CLI `maestro pr rerun <check>`. Looks up the check's
workflow run from the latest verdict, refuses when the check is not an
Actions check or `reruns[check] >= rerun_cap`, calls
`actions/runs/:id/rerun-failed-jobs`, and increments `reruns[check]`.

## The skill

`plugin/skills/pull-request/SKILL.md` runs in the feature worktree's
controller and dispatches through Maestro tools only.

1. **Create.** Write a title and body from the branch's commits and spec,
   call `pr_create`.
2. **Watch.** `pr_watch`, then `wait` on the run id until it concludes.
3. **Branch on the verdict:**
   - `green` → end `result: PR #N green at <sha>`.
   - `no_checks` → end `result: PR #N open; no checks configured`.
   - `merged` → end `result: PR #N merged`.
   - `closed`, `error`, run `timeout` → needs input.
   - `head_moved` → watch again once; a second move → needs input.
   - `red` → triage.
4. **Triage** each failed check:
   - **Base broken**: `base: "fail"` → needs input.
   - **Not ours**: non-Actions check, permissions, secrets, or anything
     needing a human → needs input.
   - **Flaky**: the failing lines do not trace to `git diff base...HEAD`,
     or the log shows infrastructure trouble (lost runner, network,
     timeout) → `pr_rerun`, then watch. A check that fails again after
     its rerun is treated as not ours. A flake that passes on rerun is
     filed with `issue_create` (kind bug, label `flaky`).
   - **Ours**: traces to the diff → fix round.
5. **Fix round.** Dispatch `dev` in the worktree with the check name, log
   path and failing lines, told to reproduce locally first, fix the root
   cause, and never skip or disable tests. Then `reviewer` on the diff.
   Further passes use `resume`, up to `max_passes`. The controller commits
   (`fix(ci): <check>`), pushes (no force), and watches again; `pr_watch`
   counts the round (see Round counting).
   A `dev` that cannot reproduce or fix → needs input.
6. **Needs input.** Ask the user (AskUserQuestion in Claude Code) and end
   with `needs input: <why>`.

Every invocation ends on exactly one line: `result:`, `needs input:` or
`failed:`.

**Round counting.** `pr_watch` compares the current HEAD with the head of
the previous watch in PR state; when HEAD moved because of a local push,
it increments `rounds` before checking the cap. The skill never edits
state by hand.

## Coordination with in-flight branches

- `feat/bmad-feature-workflow`: F8 keeps its local merge. A later change
  can let F8 call this skill instead.
- `feat/task-tree`: fix rounds could become tasks later; no dependency.
- `feat/controller-coordination`: no commits yet; nothing to align.

## Testing

Tests never call a real `gh`, model CLI or mux.

- Extend `test/helpers/fake-gh.ts` with routes for pulls (list by head,
  create, update, get), check runs, commit statuses, job logs, and
  rerun-failed-jobs, plus scripted per-tick check sequences.
- Unit tests:
  - `checks.ts` bucketing and verdicts, including fail-early and no checks;
  - `logs.ts` trimming;
  - `prCreate` refusals, idempotent reuse, `Closes #N` added once,
    issue comment;
  - `pr_watch` cap refusal and round counting;
  - `pr_rerun` cap and non-Actions refusal;
  - transient-error backoff and fatal errors in `poll.ts`.
- Integration tests:
  - `startWatch` through the real runner and `none` mux with the fake
    `gh`; `wait` returns the verdict report for green, red (with saved
    log) and merged;
  - `stop` ends a running watch;
  - `prCreate` pushes to a local bare repository as `origin`.
- The skill is checked by hand with a pressure scenario, not in CI.
