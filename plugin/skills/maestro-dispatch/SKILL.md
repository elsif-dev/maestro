---
name: maestro-dispatch
description: Use when a task can be handed to a cheaper coding-agent worker (implementation, review, exploration, docs) through the maestro MCP tools instead of being done inline. Covers choosing a role and tier, dispatch then wait loops, reading reports and fallbacks, resume and stop.
---

# Dispatching work through Maestro

Maestro runs coding-agent workers (Claude Code, Codex, OpenCode, Grok Build) in the background on a ladder of cost tiers. You call it through the `maestro` MCP tools: `dispatch`, `wait`, `resume`, `stop`, `status`, `costs`, `inbox`, `answer`, `send`.

To open or land a pull request for a finished branch, use `pull-request` instead of dispatching these tools ad hoc. For design-led work on an existing UI, use `maestro:ux-review` instead of dispatching `ux-designer` directly.

## When to dispatch

Dispatch when the work is self-contained and a brief can describe it: implementing a task, reviewing a diff, answering a codebase question, writing docs. Several independent tasks can run at once. Work inline when the task is a few tool calls, needs your conversation context, or is faster to do than to brief.

Roles come from the project's `.maestro/config.yml`. Each role has an access level, a floor (the lowest tier it may run on) and sometimes a default tier.

Workflow roles also include `qa` for planning and verification, and `triager`, which files, dedupes, links and audits issues (`triage <ref>`). In the P5 backlog stage, `triager` does not draft the batch — the controller drafts the proposal and the user approves it under the sha256 gate; `triager` then audits each newly filed epic.

## Choosing a tier

Omit `tier` by default: the role's weight pool or explicit `models` list rotates runs across tiers, models and runtimes, preferring a free or subscription (prepaid) candidate over one billed per token. Pass `tier` only when the plan names a specific tier or model, or to escalate after a weak result. An explicit tier or the role's fixed `default_tier` wins over rotation. A tier below the role's floor is rejected.

For a review, use `tags: {reviews: "<run_id>"}` so Maestro can prefer a different runtime from the run being reviewed.

## The dispatch loop

Always `dispatch`, then `wait`. `dispatch` returns `{run_id}` immediately.

Before running a heavy command yourself, call `lease_acquire` with its command string. If it returns `queued`, do not run the command; poll `lease_poll` with that id about every 30 seconds or between other useful work, or call `lease_cancel` if you no longer need it. Run the command once only after `granted`, then call `lease_release` as soon as it ends, even if it failed. Never hold one lease while waiting for another. If an acquire response is lost, repeat the same command acquire to recover the same active id; retry a lost release response with the same id.

```
dispatch {role, brief, tier?, label?, tags?, timeout_min?, cwd?, worktree?}  ->  {run_id}
wait     {ids: [run_id, ...], for?}                               ->  {reports, pending, questions}
```

- Write a self-contained brief: goal, the files involved, constraints, how to verify, what to report.
- Pass `worktree: true` when a `docs` or `write` run should be isolated in its own git worktree; omit it to use the role default. The CLI equivalents are `--worktree` and `--no-worktree`. A worktree run's report gives `worktree.branch` and `worktree.base`; review it with `git diff <base>..<branch>` and merge the branch when ready.
- `wait` blocks for at most `for` seconds (default 50, max 110) and may return before the runs finish. Loop: call `wait` again with the `pending` ids until `pending` is empty. Never assume a run finished because one `wait` returned.
- Dispatch several runs first, then `wait` on all their ids together.
- `status {ids?, active?}` shows where runs stand without blocking.
- A worker can block on a question mid-run. When `wait` returns a non-empty `questions` (each `{id, body, run_id, ...}`), the run is `input_required`, not done: `answer {id, text}` each one, then `wait` again on the same ids. Use `send {run_id, kind: "fix-request", text}` to push a correction without waiting to be asked, or `send {run_id, kind: "stop", text}` to end a run early.

The controller gets a one-time reminder after a tool call or prompt when runs checked out to this worktree have questions or messages waiting; respond with `inbox` and `answer`. Workers are reminded of your `send`s, and a worker with an unread fix-request or stop is asked once to read it before finishing.

## Reading a report

Each report has `status` (`done`, `error`, ...), `result` (the worker's final message), `tier`, `model`, `tokens`, `cost_usd`, `session_id`, `log` and `tier_reason`.

- `tier_reason` explains why the tier and model were chosen: an explicit request, the role's default, or the rotation choice (its class, metric and comparison). It is `null` on older runs.

- `status: "error"`: read `result` and the file named by `log` before retrying.
- `fell_back: true` means the run did not stay on the requested tier. `fell_back_reason` says why (for example the tier's health check failed or a model was unavailable). Compare `requested_tier` with `tier` and `model`. If the lower quality matters for the task, re-dispatch on the tier you want, or fix the cause the reason names.
- Verify claimed results yourself (run the tests, read the diff) before relying on them.

## Follow-ups: resume

To continue a finished run with the same session context, call `resume {run_id, brief, timeout_min?}`. It starts a new run and returns `{run_id}`; `wait` on it like any other. Use it for review fixes and clarifications instead of re-briefing from scratch. A run that is still going cannot be resumed.

## What the developer sees in cmux and herdr

With the `cmux` multiplexer each worker's terminal is a registered agent named for its runtime (`claude`, `codex`, `opencode` or `grok`). The state is `working` while it runs and `blocked` while a question is open; it is removed when the worker ends. Notifications appear for a worker starting, a worker asking a question (`maestro: <role> asks`), a run concluding (`maestro: <role> <status>`, raised when `wait` collects the report) and a worker spawning its own native subagent. Keep questions short: the first line is the notification body. Under `herdr` the workers sit in a `workers` tab of the dispatcher's herdr workspace, each pane is a herdr agent (`claude`, `codex`, `opencode` or `grok`) that is `working`, then `blocked` while a question is open, and the pane closes when the run ends; herdr notifications may be suppressed by the user's herdr settings or rate limits. Under `none` there is none of this.

## Stopping

`stop {ids, reason?}` ends runs and returns `{stopped, unknown, already_ended}`: ids it stopped, ids it does not know, and ids that had already ended (nothing to stop). Stop runs that are stuck, wrong, or no longer needed.

## Costs

`costs {since?, tags?, by?}` groups spend by `tier` (default), `model`, `runtime` or `tag:<key>`. `costs by: runtime` also shows each runtime's share of runs. Tag dispatches (`tags: {task: "13"}`) to attribute cost.

Grok emits Claude-style lifecycle events (`system/init`, `assistant`, `result`). Its `read` access uses a kernel read-only sandbox and `write` uses a kernel workspace sandbox. `docs` access uses the workspace sandbox plus a Maestro PreToolUse guard that restricts file-writing tools to `docs_paths` and denies shell commands; docs confinement is enforced at the tool level.
