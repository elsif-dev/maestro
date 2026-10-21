---
name: prd
description: Use when turning a new idea into an approved PRD and linked feature backlog.
---

# PRD workflow

Check `git rev-parse --git-dir` against `git rev-parse --git-common-dir`: differing paths mean this is a linked worktree. In the main checkout, choose a short PRD slug. Call `start_work` with branch `prd/<slug>`, a prompt beginning exactly `/prd <slug>, continuing a hand-off.` followed by the user's idea text, and `report_to` set to your own session name (`ListAgents` prints "This session is <name>"). Run `maestro serve` in the returned worktree path, pass its address to the user, and stop here. The new controller continues there.

In a worktree, run `maestro feature stage` and open the matching stage file:

Browse rendered docs at `<serve url>/docs/` after `maestro serve`; append `?raw` for the Markdown source.

- `discover`: `stages/p1-discover.md`
- `draft`: `stages/p2-draft.md`
- `review`: `stages/p3-review.md`, then `stages/p4-approve.md` for the user gate
- `backlog`: `stages/p5-backlog.md`
- `merge`: `stages/p6-merge.md`

After any interruption, re-run `maestro feature stage`. If an approved document changed since approval, return it to Draft, repeat its review and approval, and do not skip a gate. Ask every user question through AskUserQuestion, one at a time. The controller never writes code or workflow artifacts itself; dispatch every such job through Maestro roles. A dispatch brief gives the folder path, upstream documents with commit SHAs, the mode, the expected output, and checks. Omit `tier` at dispatch so the role's pool chooses the runtime; pass a tier only when the plan names one or to escalate after a weak result. Review worker diffs and reports before the next gate.
