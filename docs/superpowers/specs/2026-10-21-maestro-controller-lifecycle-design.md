# Controller finish lifecycle

A worktree controller started from another session (`start_work`, `maestro start`, `maestro feature start`, `/prd`, `/maestro:ux-review`) now owns its whole finish: it opens a PR, watches it until merged, tells the session that started it, and removes its own worktree. The starting session no longer merges or cleans up.

## Finish flow

The "## When you finish" section appended by `coordinationSection(reportTo)` says, in order:

1. When the work is reviewed and green, open a PR with the `maestro:pull-request` skill (`pr_create`).
2. Watch it with `pr_watch {until: "merged"}`, fixing red checks per the skill's triage. Done means merged, not green. `closed`, `error` or a watch timeout: message the starting session and your user, then stop.
3. Once merged, send the starting session one `SendMessage` with the branch, PR number and URL, the merge sha from `pr_watch`'s `merge_sha`, what landed and test results. The starting session is `reportTo`, or the session whose cwd is the main checkout (found with `ListAgents`) when none is given. If it is not listed, tell your user.
4. As the very last action, `git fetch origin`, stop the worktree server if one runs, and call `remove_worktree` on your own branch. It closes the workspace and ends the session.

The old lines "never remove your own worktree" and "do not merge into main yourself" are removed. The PR merge replaces the direct merge into main.

## report_to plumbing

`maestro feature start REF --report-to NAME` and the `feature_start` MCP tool's `report_to` pass `reportTo` through `startFeature` into `startWork`. The `/prd`, `/maestro:ux-review` and `/feature-start` hand-offs pass the caller's own session name (`ListAgents` prints "This session is <name>") as `report_to`.

## Watching until merged

`pr_watch` used to end at `green` or `no_checks`, which does not tell you whether the PR has merged. `pr_watch` gains `until: "checks" | "merged"` (default `"checks"`, the old behaviour). With `"merged"` the poller keeps polling at `interval_s` through `green` and `no_checks`. It returns only `merged`, `closed`, `red`, `head_moved` or `error`, or the run times out. The run's `timeout_min` bounds the wait. Controllers pass a long one, because a human approval can take hours. A red check still ends the watch so the skill's triage and fix rounds apply unchanged. A green PR waiting on review just keeps polling. The CLI flag is `_pr-poll --until-merged`.

On a `merged` verdict, the report carries `merge_sha`: GitHub's `merge_commit_sha` for the PR, plumbed from `Pull.mergeSha` in `src/pr/github-pr.ts` through `VerdictReport` in `src/pr/poll.ts`. The finish flow's `SendMessage` and the `pull-request` skill's `result:` line both read it from there, not from a local `git fetch`.

## Merged detection in remove_worktree

`remove_worktree` deletes the branch with `git branch -d`. That accepts a branch merged into the main checkout's HEAD or into the branch's upstream, so it misses two common cases:

- **GitHub squash or rebase merge.** The branch's commits are not ancestors of main.
- **Local main behind origin.** The PR merged upstream, but the main checkout has not pulled.

When `git branch -d` fails, `remove_worktree` checks the branch against each target: the main checkout's HEAD and that branch's upstream (for example `origin/main`, current after the controller's `git fetch`). When the main checkout's HEAD is detached — `git rev-parse --abbrev-ref HEAD` is `HEAD` — there is no branch to read an upstream from, so the targets are `origin/HEAD` (when it resolves) plus HEAD's own commit. For each target it checks, in order:

1. The branch tip is an ancestor of the target.
2. Merging the branch into the target would add nothing: `git merge-tree --write-tree <target> <branch>` exits 0 and its tree equals `git rev-parse <target>^{tree}`.

The second check replaced an earlier pair of `git cherry`-based checks (patch-equivalence against the target, and against a synthetic squash commit). `git cherry` matches a commit's patch anywhere in the target's history, so a change that was applied to the target and later reverted still looked merged, and `branch -D` deleted unmerged work. `merge-tree` instead asks whether merging now is a no-op: a reverted change is a real diff again, so it is correctly not counted as merged, and a merge that conflicts also counts as not merged (the branch is kept). It still covers both squash and rebase merges, because in each case replaying the branch's tree onto the target's current tree lands back on that same tree.

If any check matches, the branch is deleted with `git branch -D` and counts as merged, so issue release keeps the assignee. Nothing touches the main checkout's working tree. Fast-forwarding local main from inside a sibling session would edit another checkout, which the coordination rules forbid. Comparing against the upstream ref (or `origin/HEAD` when detached) gives the same answer without that edit.

## Generated ignored leftovers

Cleanup used to stop on ignored build output (`dist/`) and superpowers scratch (`.superpowers/sdd/`). `remove_worktree` now skips ignored entries (`!!` in `git status --ignored`) at or under the paths in `GENERATED_IGNORED` (`dist/`, `.superpowers/sdd/`) in `src/worktree/manage.ts`. `git worktree remove` without `--force` already allows ignored files.

We chose tolerance over having the controller delete them first, for three reasons:

- It keeps the finish flow a single tool call, with no Bash `rm -rf` in a prompt.
- Only *ignored* paths in a fixed, known-generated list are skipped. An untracked (`??`) file under `dist/`, or any other ignored path such as `.env.local`, still blocks removal, so user data is never silently lost.
- The list sits next to the check, so adding another generated path is a one-line, tested change.

## BMad stages

- `feature-start` F8 exit: on merge approval, run the finish flow above instead of `maestro feature finish`. The PR body says `Closes <issue>`. After the merge, the controller closes the issue with `issue_update` (state closed, label `stage:done`) and comments the merge sha.
- `prd` P6 exit: the same, with no issue to close.
- `ux-review`: U4 continues into `/prd` in the same session, so P6 owns the finish.

`maestro feature finish` stays available for local-only repos without a GitHub remote.
