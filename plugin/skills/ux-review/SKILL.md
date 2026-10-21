---
name: ux-review
description: Use when a user wants to see and iterate live mockups of an app's current or changed UI before writing a PRD, or to annotate the app's own running UI with `--live`.
---

# Live UX review

Use this skill for `/maestro:ux-review <slug> [focus]`. It reconstructs the app's current UI as HTML mockups, lets the user watch and revise them round by round on the worktree server, then hands the settled design to `/prd`.

Check `git rev-parse --git-dir` against `git rev-parse --git-common-dir`: differing paths mean this is a linked worktree.

## Hand-off (main checkout)

Validate the slug (kebab-case, at most five words). Run `git show-ref --verify refs/heads/prd/<slug>`; if that branch exists, refuse this slug, propose another, and repeat the check. Call `start_work` with branch `prd/<slug>`, a prompt beginning exactly `/maestro:ux-review <slug>, continuing a hand-off.` followed by `--live [service|url]` when the user asked for it, then the focus text, and `report_to` set to your own session name (`ListAgents` prints "This session is <name>"). Report the result as `maestro:idea` does: if `controller` is `"started"`, tell the user the review session is running in its workspace; if it has a `command`, give the user that command to run. Then stop.

## In the worktree

Browse rendered docs at `<serve url>/docs/` after `maestro serve`; append `?raw` for the Markdown source.

Call the `ux_init` MCP tool, then `maestro serve`. Give the user `http://127.0.0.1:<MAESTRO_PORT>/ux/<slug>/` (the port is `MAESTRO_PORT` from `.env.worktree`; never hard-code it). The controller never edits mockups or `ux.md` itself; every change goes through `ux-designer`, dispatched with `tier` omitted. Ask every user question through AskUserQuestion, one at a time, recommended option first.

Use the `ux_init`, `ux_snapshot`, `ux_revert`, `ux_versions`, `ux_check`, and `ux_settle` MCP tools for these steps; fall back to the `maestro ux …` CLI only when MCP is unavailable. The one exception is the background wait below, where the CLI is primary because the MCP call would block the session.

| # | Stage | Do |
|---|---|---|
| U1 | Extrapolate | Dispatch `explorer` to map routes, screens, components, style sources, tokens, and copy in scope. Dispatch `ux-designer` in `mode: extrapolate` with that report, naming the `.maestro/docs/ux/<slug>/` folder. Offer the optional screenshots below before it runs. Call `ux_snapshot` with `summary: "current app"` for v0, omitting `feedback_through` (there is no prior round). |
| U2 | Iterate | Each round: wait for feedback, resume the same `ux-designer` run in `mode: revise` with it, then call `ux_snapshot` with the worker's one-liner as `summary` and the batch's `feedback_through` captured below. |
| U3 | Settle | Resume `ux-designer` in `mode: finalize`. Call `ux_check`; it must pass before the gate. |
| U4 | Hand-off | Continue in this same session with `/prd <slug>` (P1 onward). |

### U1 gate

AskUserQuestion: "Does v0 match the current app?" Options: "Yes, start iterating (Recommended)"; "No, here's what's off". A mismatch becomes round feedback to `ux-designer` before any design change — do not treat it as a new feature request.

### U2 gate

After every round, AskUserQuestion: "Keep iterating, compare, revert, or settle?" Options: "Keep iterating (Recommended while feedback is pending)"; "Compare two versions"; "Revert to a version"; "Settle this design". Link `/ux/<slug>/compare?file=<screen>&a=v<i>&b=current` for a compare request. Only offer revert between rounds, never while `ux-designer` is still running.

### U3 gate

AskUserQuestion: "Approve this design?" Options: "Approve and hand off to /prd (Recommended)"; "More changes first". Never call `ux_settle` without this explicit approval; on yes it sets `**Status:** Approved` and commits `ux: approve <slug>`.

## Round mechanics

Start `maestro ux wait <slug> --json` as a background command where the harness supports one (Claude Code's `run_in_background`), so chat stays free and the session wakes when it exits; elsewhere call the `ux_wait` MCP tool with a timeout of at most 10 minutes and loop. Use chat feedback as soon as the user types it, then stop the background wait. A round takes every pending box entry plus the chat message, in arrival order; tell the user a round takes about 30-90 seconds so they know to keep typing rather than wait in silence.

**Before resuming `ux-designer`, compute that round's `feedback_through` yourself: the greatest `at` among the batch's box entries (`ux_snapshot` has no default and will not compute it for you).** Pass that value explicitly to `ux_snapshot` after the round when the batch had box entries. An entry that arrives while `ux-designer` is still running has a later `at` than this captured value, so it stays pending and falls into the next round instead of being silently marked handled.

Omit `feedback_through` for a chat-only round (no box entries) and for v0. The cursor is monotonic and never moves backwards, so omitting it just keeps the previous round's cursor — old box feedback already consumed is never replayed, and nothing pending is silently consumed either.

Brief `revise` with the folder, the round number, the feedback entries verbatim (`text`, `page`, `selector`, `snippet`, `version`), and the chat text verbatim.

To revert, call `ux_revert` with the target version — it snapshots the current mockups first, so nothing is lost — then resume `ux-designer` with "the mockups were reverted to v<n>; continue from them" before the next round.

## Optional screenshots

In U1, if `.maestro/config.yml` defines a service for the app and the session has a browser tool, ask once (AskUserQuestion) whether to capture the running app. On yes, get its assigned port with the `ports` skill (never a hard-coded port), start the service, capture each screen named in `ux.md` to `reference/<screen>.png`, and resume `ux-designer` with "compare your mockups against reference/". Without a configured service or a browser tool, proceed from source only; `ux.md` records that reference screenshots are no.

## PRD hand-off

After settle, continue with `/prd <slug>` in the same session; its P1 stage picks up the Approved design from `.maestro/docs/ux/<slug>/ux.md`. The PRD's P6 stage owns the PR, merge and worktree cleanup for this session; nothing here does that work itself.

## Live review

Use this flow for `/maestro:ux-review <slug> --live [service|url]`. Instead of mockups, the user annotates the app's own running UI through a reverse proxy, and annotations reach you while you work.

1. Call `ux_init` if the slug folder doesn't exist yet.
2. Start the app on its assigned port (the `ports` skill), then run `maestro serve --proxy <service|url> --slug <slug>`.
3. Give the user the proxy URL `http://127.0.0.1:<MAESTRO_PROXY_PORT>/` (the port is `MAESTRO_PROXY_PORT` from `.env.worktree`; never hard-code it).
4. Start `maestro ux follow <slug>` under Claude Code's Monitor tool, so each printed line wakes this session. Where the harness has no Monitor-style tool, call `ux_annotations` between tasks instead; nothing is lost, because annotations stay queued until that call returns them.
5. On each wake, call `ux_annotations`. Triage every annotation:
   - **Code or style changes** go to `dev`, with the annotation's url, selector, snippet, box, viewport and text verbatim, and `tier` omitted. The app hot-reloads through the proxy.
   - **Design questions** go to `ux-designer`.
   - **Anything else** is answered directly.
6. After each fix lands, call `ux_address` with a one-line reply; the overlay shows it.
7. Explain the CSP note once: in review mode only, the proxy adds a nonce to the app's `script-src` and `'self'` to its `connect-src` so the overlay can run under the app's own policy; the app itself and its builds are unchanged.
8. When the user is done, stop the follower and run `maestro serve --stop`.

Ask every user question through AskUserQuestion, one at a time, recommended option first.
