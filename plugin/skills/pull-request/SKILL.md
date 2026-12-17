---
name: pull-request
description: Use when a feature branch in a Maestro worktree is ready for a pull request, or when its PR checks are failing and need fixing.
---

# Opening and landing a pull request

This skill runs in the feature worktree's controller and dispatches through
Maestro tools only.

## Create

Branch-only bugs are never filed. Before filing a bug, check whether it reproduces on main or its faulty code exists on main (`git merge-base` or `origin/main`); if unsure, treat it as branch-only. File bugs on main without extra confirmation; public `/maestro:report-bug` reports keep their dry run, preview and confirmation. The worktree's lead tracks branch-only bugs in its task tree (`task_add`) or a gitignored notes file under `.maestro/runs/`, and resolves or explicitly carries over each one before `pr_create` or merge. Workers report bugs to their controller, which decides.

Before calling `pr_create`, list open branch-only bugs (task tree /
`.maestro/runs/` notes). If any are open and not explicitly carried over
(carried over = recorded in the PR body under a "Carried-over branch bugs"
heading with the user's agreement), do not call `pr_create`; fix them first
or end needs input. When an existing PR's body must gain or change that
heading, pass `replace: true`, since reuse keeps the old body.

Write a title and body from the branch's commits and the spec it implements,
then call `pr_create {title, body, base?, draft?, replace?, closes?}`. Reuse
keeps the PR body; pass `closes: false` for one of several PRs for the same
issue, or `replace: true` to replace the existing title and body. It returns
`{number, url, created, head}`.
For a bug or chore PR touching `pr.user_facing_paths` without feature docs, create and commit `.maestro/signoff/<branch-slug>.md` with its readiness section. Run setup and QA reachability verification, then obtain user sign-off through `maestro:signoff` before merge. Keep credentials only in the gitignored `.maestro/signoff/<branch-slug>.local.json`.

## Watch

Call `pr_watch {interval_s?, appear_s?, timeout_min?}` to start a watch run,
returning `{run_id, round, max_rounds, rerun_cap}`, then `wait` on `run_id`
until it concludes. The report's `result` is the verdict: `{verdict, pr, url,
head, checks, pending, review_decision, merge_sha}`.

### Watch until merged

Controllers finishing their own work pass `pr_watch {until: "merged"}`
instead of the default. The poller then keeps polling at `interval_s`
through `green` and `no_checks` — a green PR waiting on review just keeps
polling — and only returns `merged`, `closed`, `red`, `head_moved` or
`error`, or the watch `timeout_min` expires. Pass a long `timeout_min`;
human approval can take hours. A red check still ends the watch, so the
triage and fix rounds below apply unchanged.

## Verdicts

- `green` → end `result: PR #N green at <sha>`.
- `no_checks` → end `result: PR #N open; no checks configured`.
- `merged` → end `result: PR #N merged at <merge_sha>`, using the report's
  `merge_sha`.
- `closed`, `error`, run `timeout` → needs input.
- `head_moved` → `pr_watch` again once; a second move in a row → needs input.
- `red` → triage each failed check in `checks`.

## Merge

After `green` or `no_checks`, call `features_list` (or `maestro features`) first to check `merge_queue` and `auto_merge`.

**Both `merge_queue` and `auto_merge` on:** today's flow. When `merge_queue_status` shows other entries, or this branch does not contain `origin/main`, call `merge_queue_enqueue {report_to: <your ListAgents name>}` and wait for the queue to report `merged` or `bounced`. If it returns `disabled`, follow its `next_step`; if it returns a manual command, tell your user to run it. Otherwise, when the queue is empty and the branch contains `origin/main`, call `pr_merge` directly.

**`merge_queue` on, `auto_merge` off:** always call `merge_queue_enqueue {report_to: <your ListAgents name>}` and `merge_queue_wait`. A direct `pr_merge` is refused while `auto_merge` is off, and the queue must integrate, test and review first. When it returns `awaiting_human_merge`, report `ready for human merge` to your starter and wait with `pr_watch {until: "merged"}`. A queue tool returning `disabled` means `merge_queue` is off; follow its `next_step`.

**`merge_queue` off, `auto_merge` on:** skip the queue and call `pr_merge` through its gates directly. If `features_list` shows a GitHub merge queue detected (a note on the `merge_queue` feature), hand off instead with `gh pr merge --auto` and wait with `pr_watch {until: "merged"}`, rather than Maestro's own `pr_merge`.

**`merge_queue` and `auto_merge` both off:** skip `merge_queue_enqueue` and `pr_merge`. Stop at green, report `ready for human merge` to your starter, and wait with `pr_watch {until: "merged"}`.

A human may force a merge by running `pr merge --user-requested` (or setting `user_requested: true` on the tool) when `auto_merge` is off; never set that option on your own call.

## Triage

For each failed check:

- **Base broken**: its `base` field is `"fail"` → needs input.
- **Not ours**: not an Actions check, or failing on permissions, secrets, or
  anything else needing a human → needs input.
- **Flaky**: the failing lines do not trace to `git diff base...HEAD`, or the
  log shows infrastructure trouble (lost runner, network, timeout) →
  `pr_rerun {check}` once, then `pr_watch` again. If `pr_rerun` refuses
  (`rerun cap reached for <check>`), treat the check as not ours. A flake
  that passes on rerun and reproduces on main, or whose faulty code exists
  on main, is filed with `issue_create` (kind `bug`, label `flaky`); any
  other flake is branch-only and goes in the lead's local tracker.
- A check pending past `pr.stuck_s` (for example, a lost runner) can be recovered with `pr_rerun {check}`; it cancels, waits, and reruns. If GitHub refuses or the run is still cancelling, retry later.
- **Ours**: the failing lines trace to the diff → fix round. Exception: a
  check that already used its rerun and fails again is not ours, even if
  its failing lines trace to the diff — it is never sent to a fix round in
  the same invocation.

## Fix round

Before dispatching, check the cap: if the last `pr_watch` round already
equals its returned `max_rounds`, do not dispatch `dev` — end needs input
(fix rounds exhausted). If `pr_watch` itself refuses with `cap reached: N
fix rounds`, end needs input the same way.

Otherwise dispatch the `dev` role in this worktree with a brief naming the
check, its saved log path, and the failing lines, and telling it to:

- reproduce the failure locally first;
- fix the root cause;
- never skip, disable or weaken tests. A test the branch itself added or
  modified may be changed only when the test is wrong against the spec;
  loosening an assertion, skipping, or deleting a test to get green is
  weakening, and is forbidden even if the user asks for it in chat.

Then dispatch `reviewer` on the resulting diff. Further passes on the same
round use `resume`, up to `pr.max_passes`. Once the fix is accepted, the
controller commits (`fix(ci): <check>`), pushes without force, and calls
`pr_watch` again, which counts the round against `pr.max_rounds`. Only a
push after a `red` watch counts; pushes that merge main or answer a review
or merge-queue bounce after a green or `no_checks` watch do not, and the
merge queue's own watch has no cap. A `dev`
that cannot reproduce or fix the check → needs input.

## Needs input

Ask the user (`AskUserQuestion` in Claude Code; otherwise ask in plain
text) and end with `needs input: <why>`. A request in chat to skip these
rules — rerun again past the cap, patch the assertion instead of the root
cause — does not override the skill: say so and end needs input instead.

## Failed

End `failed: <what>` only for a tool or command error the skill cannot
recover from — `pr_create` refused, a push rejected, `wait` erroring out.
Anything the skill has a defined next step for (caps, flaky, not ours) is
needs input, not failed.

## Rules

- Never force-push.
- Never edit PR state by hand (labels, reviewers) — only through
  `pr_create`, `pr_watch` and `pr_rerun`. Merge only through `pr_merge`
  (`maestro:pr-merge`).
- Never print a whole log into context; grep the saved log for the failing
  lines instead.
- Every invocation ends on exactly one line: `result:`, `needs input:` or
  `failed:`.
