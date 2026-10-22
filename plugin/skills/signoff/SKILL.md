---
name: signoff
description: Use when a feature needs explicit user verdicts for its user-facing scenarios before a gated PR merge.
---

# Get user sign-off

1. For a bug or chore without feature docs, first create and commit `.maestro/signoff/<branch-slug>.md` (replace `/` in the branch name with `-`). Give it a title, `**Readiness:**` header, `| Id | Scenario | Mode | User-facing | QA | User | Note |` table and its own `## Sign-off readiness` section in the QA plan format. Keep generated throwaway account credentials only in gitignored `.maestro/signoff/<branch-slug>.local.json`.
2. Run the QA plan's or branch doc's idempotent setup command and confirm services, seed data and accounts are ready; use the `ports` skill for assigned service ports. Have QA verify each scenario's reachability and record `**Readiness:** Verified` with a per-scenario note. If it is Unverified, return to setup and QA verification; do not ask the user yet. `signoff_open`, user verdicts, `feature stage`, the `/signoff` page and the `pr_merge` signoff gate refuse until readiness is Verified.
3. Call `signoff_open {ref?}` (CLI: `maestro feature signoff-open`). It opens a `signoff: <feature>` tab in the worktree workspace at the worktree root. The tab runs `maestro feature signoff-sheet <ref>` to show each user-facing scenario's URL, login username and password, data, steps, id and QA verdict, then opens the user's shell. If no tab opens, give the user the local sheet command. Give the user the worktree server's `/signoff/<feature>` page, which shows the same details. The user only clicks and judges. Keep credentials on the local sheet and page; never paste them into chat, PRs, issues or commits.
4. Ask with AskUserQuestion, `multiSelect: true`: "Which of these work as described?" Each option is one `S<n>: <scenario>`. Put at most 4 scenarios in a question and at most 4 questions in a call. Use more calls for remaining scenarios.
5. For every unchecked scenario, ask a follow-up AskUserQuestion: "What's wrong with S<n>?" Offer "Broken, I'll describe it" and "Not tried yet". For Broken, get the user's description and record `Broken` with that text as the note. For Not tried yet, record nothing.
6. Record each checked scenario as `Works` and each explicitly reported broken scenario as `Broken` with `feature_signoff {set, by: "user", note}`. Never record a verdict the user did not give.

End with exactly one line: `result: <recorded verdicts>`, `needs input: <missing user verdicts>` or `failed: <unrecoverable tool error>`.
