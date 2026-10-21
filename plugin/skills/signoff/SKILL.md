---
name: signoff
description: Use when a feature needs explicit user verdicts for its user-facing scenarios before a gated PR merge.
---

# Get user sign-off

1. Call `signoff_open {ref?}` (CLI: `maestro feature signoff-open`). It opens a `signoff: <feature>` tab in the worktree workspace at the worktree root. The tab runs `maestro feature signoff-sheet <ref>` to show each user-facing scenario's id, text, source criterion and QA verdict, then opens the user's shell. If no tab opens, give the user the returned sheet and command.
2. If the project configures `services` or `workflow.signoff_url`, start the service on its assigned port using the `ports` skill. Give the user its URL and the worktree server's `/signoff/<feature>` page.
3. Ask with AskUserQuestion, `multiSelect: true`: "Which of these work as described?" Each option is one `S<n>: <scenario>`. Put at most 4 scenarios in a question and at most 4 questions in a call. Use more calls for remaining scenarios.
4. For every unchecked scenario, ask a follow-up AskUserQuestion: "What's wrong with S<n>?" Offer "Broken, I'll describe it" and "Not tried yet". For Broken, get the user's description and record `Broken` with that text as the note. For Not tried yet, record nothing.
5. Record each checked scenario as `Works` and each explicitly reported broken scenario as `Broken` with `feature_signoff {set, by: "user", note}`. Never record a verdict the user did not give.

End with exactly one line: `result: <recorded verdicts>`, `needs input: <missing user verdicts>` or `failed: <unrecoverable tool error>`.
