---
name: feature-start
description: Use when starting or continuing a feature issue through design, build, verification and merge.
---

# Feature workflow

Compare `git rev-parse --git-dir` and `git rev-parse --git-common-dir` to tell the main checkout from a linked worktree. In the main checkout, run `maestro feature start <ref> --report-to <your session name>` (or the `feature_start` MCP tool with `report_to`), using your own session name (`ListAgents` prints "This session is <name>"), and stop. It resolves the feature issue, starts `feat/<prd>-f<n>-<slug>` with `/feature-start <ref>, continuing a hand-off.`, claims the issue and registers its docs with the shared serve host without requiring a mux. Give the returned path and serve URL to the user.

In a worktree, run `maestro feature stage` and open the matching stage file:

After `maestro serve` (or `feature_start`), browse rendered docs at `<serve url>/docs/`; append `?raw` for the Markdown source.

- `design`: `stages/f1-design.md`
- `ux`: `stages/f2-ux.md`
- `hld`: `stages/f3-hld.md`
- `qa-plan`: `stages/f4-qa-plan.md`
- `plan`: `stages/f5-plan.md`
- `build`: `stages/f6-build.md`
- `verify`: `stages/f7-verify.md`
- `finish`: `stages/f8-finish.md`

For a task issue, follow `stages/task-path.md` through F4–F8; prefer automated scenarios. When its QA plan has user-facing scenarios, readiness and user sign-off apply through `stages/f7-verify.md`. Skip UX only when architecture's `User-visible` line says no. After any interruption, re-run `maestro feature stage`. If an approved document changed since approval, return it to Draft and repeat review and approval. Never skip a gate.

Ask every user question through AskUserQuestion, one at a time. The controller never writes code or workflow artifacts itself; dispatch each job through a Maestro role. Each brief names the feature folder, upstream documents with commit SHAs, mode, expected output and checks. Omit `tier` at dispatch so the role's pool chooses the runtime; pass a tier only when the plan names one or to escalate after a weak result. Review worker diffs and reports before proceeding. Use `maestro ports` before starting services in the worktree.

Branch-only bugs are never filed. Before filing a bug, check whether it reproduces on main or its faulty code exists on main (`git merge-base` or `origin/main`); if unsure, treat it as branch-only. File bugs on main without extra confirmation; public `/maestro:report-bug` reports keep their dry run, preview and confirmation. The worktree's lead tracks branch-only bugs in its task tree (`task_add`) or a gitignored notes file under `.maestro/runs/`, and resolves or explicitly carries over each one before `pr_create` or merge. Workers report bugs to their controller, which decides. As lead, keep open branch-only bugs in the feature's task tree; when a worker reports a bug, decide branch-only or main.
