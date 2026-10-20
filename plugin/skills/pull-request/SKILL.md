---
name: pull-request
description: Use when a feature branch in a Maestro worktree is ready for a pull request, or when its PR checks are failing and need fixing.
---

# Opening and landing a pull request

This skill runs in the feature worktree's controller and dispatches through
Maestro tools only.

## Create

Write a title and body from the branch's commits and the spec it implements,
then call `pr_create {title, body, base?, draft?}`. It returns
`{number, url, created, head}`.

## Watch

Call `pr_watch {interval_s?, appear_s?, timeout_min?}` to start a watch run,
then `wait` on its `run_id` until it concludes. The report's `result` is the
verdict: `{verdict, pr, url, head, checks, pending, review_decision}`.

## Verdicts

- `green` → end `result: PR #N green at <sha>`.
- `no_checks` → end `result: PR #N open; no checks configured`.
- `merged` → end `result: PR #N merged`.
- `closed`, `error`, run `timeout` → needs input.
- `head_moved` → `pr_watch` again once; a second move in a row → needs input.
- `red` → triage each failed check in `checks`.

## Triage

For each failed check:

- **Base broken**: its `base` field is `"fail"` → needs input.
- **Not ours**: not an Actions check, or failing on permissions, secrets, or
  anything else needing a human → needs input.
- **Flaky**: the failing lines do not trace to `git diff base...HEAD`, or the
  log shows infrastructure trouble (lost runner, network, timeout) →
  `pr_rerun {check}` once, then `pr_watch` again. A check that fails again
  after its rerun is treated as not ours, not retried further. A flake that
  passes on rerun is filed with `issue_create` (kind `bug`, label `flaky`).
- **Ours**: the failing lines trace to the diff → fix round.

## Fix round

Dispatch the `dev` role in this worktree with a brief naming the check,
its saved log path, and the failing lines, and telling it to:

- reproduce the failure locally first;
- fix the root cause;
- never skip, disable or weaken tests.

Then dispatch `reviewer` on the resulting diff. Further passes on the same
round use `resume`, up to `pr.max_passes`. Once the fix is accepted, the
controller commits (`fix(ci): <check>`), pushes without force, and calls
`pr_watch` again, which counts the round against `pr.max_rounds`. A `dev`
that cannot reproduce or fix the check → needs input.

## Needs input

Ask the user with the question tool and end with `needs input: <why>`.

## Rules

- Never force-push.
- Never edit PR state by hand (labels, reviewers, merge) — only through
  `pr_create`, `pr_watch` and `pr_rerun`.
- Never print a whole log into context; grep the saved log for the failing
  lines instead.
- Every invocation ends on exactly one line: `result:`, `needs input:` or
  `failed:`.
