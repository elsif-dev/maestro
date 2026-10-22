## Enter when

`maestro feature stage` says `build` and lists open task numbers from plan.md.

## Dispatch

Dispatch wave 1 `dev` to write automated QA scenarios and prove RED. Then dispatch each wave's independent, file-disjoint tasks through Maestro roles at their planned tiers (omit `tier` for `pool`). Build and test planned seed scripts, fixtures, local accounts and the setup command like any other task. Each brief names the feature folder, approved PRD, architecture, UX, QA plan and plan paths with commits, `mode: build`, task number, files, tests and constraints. Assign one `reviewer` per task, tagged with `reviews: <run_id>` of the build run it reviews. The controller reviews every diff and report, then commits each task with a subject containing `plan task N` and the required repo trailers.

## Check

Run task-specific tests, the project's `workflow.test_command`, and `maestro feature check <folder>/plan.md`. Re-run `maestro feature stage` to see remaining tasks.

## Gate

AskUserQuestion: “Proceed with the next reviewed wave?” Options: “Continue build (Recommended)”; “Request changes”. Ask one question at a time only when a user decision is needed.

## On changes

Send reviewer findings to the same worker with `maestro resume <run> --brief <file>` for fix rounds. Re-test and re-review before committing. If an approved upstream doc changes, return it to Draft and follow its gate again.

## Exit

No `maestro feature approve <folder>/plan.md` is needed when unchanged. Every plan task must have a `plan task N` commit. When `maestro feature stage` says `verify`, continue to `stages/f7-verify.md`.
