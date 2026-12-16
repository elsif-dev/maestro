---
name: report-bug
description: Use when a bug in Maestro itself needs a report to the Maestro repository, not when the current project's code fails.
---

# Report a Maestro bug

File reports in `elsif-dev/maestro`, never in the current project's issue tracker. Use the `maestro` MCP tools or their CLI equivalents below.

## Is it a Maestro bug?

Report a `maestro` CLI command or MCP tool that crashes, throws an internal error, or returns a result contrary to its docs. Report wrong or impossible Maestro skill instructions. Report run harness failures: a run that never finishes or has the wrong status, lost output, broken resume or answer, wrong worktree or ports, or wrong cost accounting.

Do not report failures in the project's code or tests, poor work by a dispatched worker, model CLI auth or quota failures, provider outages, or `gh` not being logged in. For a missing or invalid `.maestro/config.yml` or a misconfigured tier, direct the user to `maestro:configure`.

When unsure, reproduce once with the smallest call that shows the problem. If it still fails with input valid under the docs, treat it as a Maestro bug.

## Branch-only or main?

Branch-only bugs are never filed. Before filing a bug, check whether it reproduces on main or its faulty code exists on main (`git merge-base` or `origin/main`); if unsure, treat it as branch-only. File bugs on main without extra confirmation; public `/maestro:report-bug` reports keep their dry run, preview and confirmation. The worktree's lead tracks branch-only bugs in its task tree (`task_add`) or a gitignored notes file under `.maestro/runs/`, and resolves or explicitly carries over each one before `pr_create` or merge. Workers report bugs to their controller, which decides.

If the bug is branch-only, do not file it; tell the user and hand it to the worktree lead's local tracker instead. Bugs on main follow the existing steps unchanged (the dry run/confirm gates stay).

## Gather the report

1. Call `bug_report_context { runs?: string[] }`, passing the IDs of involved runs. CLI: `maestro bug-report context [--run ID]...`. It returns redacted Maestro version and SHA, plugin version, Node, OS, runtime CLI versions, multiplexer, and run log tails.
2. Write a one-line title naming the command or tool and its symptom. Add a summary; what happened, including the exact failing call and exact error output verbatim; minimal repro steps using only Maestro commands and generic inputs; expected behavior; and actual behavior.
3. Never include secrets, tokens, environment values, or private project code. Replace project-specific names, paths, and code with generic placeholders unless needed to reproduce. Tool redaction is only a backstop; inspect everything you write and the returned body.
4. Propose one severity with a one-line reason using the `issue_create` scale: 0 Critical (outage, data loss, security exposure, or core flow broken for most users without a workaround); 1 Major (major feature broken without a reasonable workaround); 2 Moderate (non-core feature broken, or core flow broken with a workaround and limited reach); 3 Minor (cosmetic issue, typo, annoyance, or edge case without lost function). Let the user change it.

## Check duplicates and confirm

5. Call `bug_report_search { text }` with the key symptom words. CLI: `maestro bug-report search TEXT`. Check `results` for open and closed bugs in `elsif-dev/maestro`. If one matches, default to adding the new environment and repro to it with `comment_on` instead of opening a new issue. If search returns `{ unavailable, results: [] }`, tell the user duplicates were not checked and continue to the dry run and filing fallback.
6. Call `bug_report_file { title, summary, happened, repro, expected, actual, severity, severity_reason, runs?, comment_on?, dry_run: true }`. CLI: `maestro bug-report file --input FILE|- --dry-run [--comment-on REF]`, with JSON using the same snake_case keys. Show the user the returned `target`, full body exactly as returned, proposed severity, and duplicate candidates. Keep the returned `digest`; it is bound to the filing target. Ask with the host's question tool (or harness equivalent): file new issue, comment on #N, edit first, or don't file. Filing and commenting are public: require an explicit yes in this conversation. After edits or a target change, run the dry run again and show the new body and target before asking again.

## File and return

7. On approval, call `bug_report_file` again with the same fields and `confirm_digest` from the dry run, without `dry_run` (CLI: `maestro bug-report file --input FILE|- --confirm-digest D [--comment-on REF]`; JSON input may contain `confirm_digest`). If reusing a JSON input file, remove `dry_run` or set it to `false` and add `confirm_digest`; `--confirm-digest` does not override `dry_run: true` in the file. If it returns `{ previewChanged: true, digest, target, title, body, url }`, show the new target and body and ask for confirmation again before filing with the new digest. Report the issue URL from `{ filed, ref }` or the comment result `{ commented }`. If it returns `{ fallback: { reason, markdown, url } }` because `gh` is missing, not logged in, or lacks access, give the user the Markdown, pre-filled browser URL, and reason. A dry run returns `{ dryRun, target, body, url, digest }`.
8. Continue the original task if there is a workaround. Otherwise tell the user the task is blocked on the reported issue.
