---
name: ux-review
description: Use when a user wants to review live mockups before writing a PRD or annotate a running app through the live proxy annotator.
---

# Live UX review

Use this skill for `/maestro:ux-review <slug> [focus]`. Review mockups through the proxy annotator, then hand the settled design to `/prd`. When the user wants to review the running app, use the same annotator in front of that app.

Check `git rev-parse --git-dir` against `git rev-parse --git-common-dir`: differing paths mean this is a linked worktree.

## Hand-off (main checkout)

Validate the slug (kebab-case, at most five words). Run `git show-ref --verify refs/heads/prd/<slug>`; if that branch exists, refuse this slug, propose another, and repeat the check. Call `start_work` with branch `prd/<slug>`, a prompt beginning exactly `/maestro:ux-review <slug>, continuing a hand-off.` followed by the running app target when requested, then the focus text, and `report_to` set to your own session name (`ListAgents` prints "This session is <name>"). Report the result as `maestro:idea` does: if `controller` is `"started"`, tell the user the review session is running in its workspace; if it has a `command`, give the user that command to run. Then stop.

## In the worktree

Browse rendered docs at `<serve url>/docs/` after `maestro serve`; append `?raw` for the Markdown source.

For mockups, call `ux_init`, start `maestro serve`, then run `maestro serve --proxy http://127.0.0.1:<MAESTRO_PORT>/ --slug <slug>`. Use the proxy URL for annotation rounds and the URL returned by `open_page` for the approval gate. Read both ports from `.env.worktree`; never hard-code them. The proxy forwards mockup pages and live reload through `/events`. The controller never edits `ux.md` or `mockups/` itself; every change goes through `ux-designer`, dispatched with `tier` omitted. Ask every user question through AskUserQuestion, one at a time, recommended option first.

Brief `ux-designer` to supply HTML mockups for UI screens, `.txt` or `.ansi` frames showing commands, success output, and error states for CLI/MCP, and both kinds on the same rendered page for a hybrid review. Keep `ux.md` as the index into those files.

Use the `ux_init`, `ux_snapshot`, `ux_revert`, `ux_versions`, `ux_check`, and `ux_settle` MCP tools for these steps; fall back to the `maestro ux …` CLI only when MCP is unavailable.

| # | Stage | Do |
|---|---|---|
| U1 | Extrapolate | Dispatch `explorer` to map routes, screens, components, style sources, tokens, and copy in scope. Dispatch `ux-designer` in `mode: extrapolate` with that report, naming the `.maestro/docs/ux/<slug>/` folder. Offer the optional screenshots below before it runs. Call `ux_snapshot` with `summary: "current app"` for v0. |
| U2 | Iterate | Each round: collect annotations, resume the same `ux-designer` run in `mode: revise` with them, call `ux_snapshot` with the worker's one-liner as `summary`, then address each annotation. |
| U3 | Settle | Resume `ux-designer` in `mode: finalize`. Call `ux_check` to validate the review before the gate, then follow the U3 gate below. |
| U4 | Hand-off | Continue in this same session with `/prd <slug>` (P1 onward) only after `ux_check` returns `settled: settled` with empty findings. |

## Optional screenshots

In U1, if `.maestro/config.yml` defines a service for the app and the session has a browser tool, ask once (AskUserQuestion) whether to capture the running app.
On yes, call `open_page` with the app target (`app_service: <service>`, `app_slug: <slug>`) (or `maestro open --app-service <service> --app-slug <slug>` if MCP is unavailable), which starts or reuses the proxy and prints its URL — never a bare app port.
Call `ux_annotations` for that slug.
Address every pending annotation with `ux_address` before continuing.
Capture each screen named in `ux.md` to `reference/<screen>.png` through the proxied page, and resume `ux-designer` with "compare your mockups against reference/". Without a configured service or a browser tool, proceed from source only; `ux.md` records that reference screenshots are no.

### U1 gate

Call `open_page` with `ref: <slug>, kind: 'mockup', file: 'v0'` (or `maestro open --ref <slug> --kind mockup --file v0` if MCP is unavailable) and print the returned URL in the message.
AskUserQuestion: "Does v0 match the current app?" Options: "Yes, start iterating (Recommended)"; "No, here's what's off". A mismatch becomes round feedback to `ux-designer` before any design change — do not treat it as a new feature request.

### U2 gate

Call `open_page` with `ref: <slug>, kind: 'mockup', file: <screen>` (or `maestro open --ref <slug> --kind mockup --file <screen>` if MCP is unavailable) and print the returned URL in the message.
After every round, AskUserQuestion: "Keep iterating, compare, revert, or settle?" Options: "Keep iterating (Recommended while feedback is pending)"; "Compare two versions"; "Revert to a version"; "Settle this design".
For a compare request, call `open_page` with `url: http://127.0.0.1:<MAESTRO_PROXY_PORT>/ux/<slug>/compare?file=<screen>&a=v<i>&b=current` (or `maestro open <url>` if MCP is unavailable) and print the returned URL. Only offer revert between rounds, never while `ux-designer` is still running.

### U3 gate

Call `open_page` with `ref: <slug>, kind: 'ux'` (or `maestro open --ref <slug> --kind ux` if MCP is unavailable) and print its returned serve-origin `/ux/<slug>/` URL in the pane.
AskUserQuestion in the pane: "Approve this design?" Options: "Approve and hand off to /prd (Recommended)"; "More changes first". On "More changes first", return to U2 through `ux-designer`, then recheck and show the rendered page for approval again. Never call `ux_settle` without an explicit yes. On yes, call `ux_settle`; it sets `**Status:** Approved` and commits `ux: approve <slug>`. Immediately call `ux_check`. Continue to U4 only if it returns `settled: settled` with empty findings.

If `ux_check` reports `changed` now or later, return to U2 through `ux-designer`, recheck the revision, re-review the rendered page, ask for approval again, and re-settle. An `unhashed` legacy approval also needs a new rendered-page review and explicit approval before settlement. For `invalid`, have `ux-designer` repair the review first, then check and request approval on the rendered page. Do not hand off while findings remain.

## Round mechanics

Start `maestro ux follow <slug>` under Claude Code's Monitor tool so each printed line wakes this session. If Monitor is unavailable, call `ux_annotations` between tasks. On every wake call `ux_annotations`; annotations stay queued until delivered. Chat text the user types also counts as round input. Tell the user a round takes about 30-90 seconds.

Brief `revise` with the folder, round number, each annotation's url, selector, snippet, box, viewport and text verbatim, and any chat text verbatim. The url identifies the mockup page under `/ux/<slug>/`; a stale selector can be resolved from its snippet on that page. After `ux_snapshot`, call `ux_address` for each annotation with a one-line reply. Annotations arriving during revision remain for the next round.

To revert, call `ux_revert` with the target version — it snapshots the current mockups first, so nothing is lost — then resume `ux-designer` with "the mockups were reverted to v<n>; continue from them" before the next round.

## PRD hand-off

After `ux_check` confirms `settled: settled` with empty findings, continue with `/prd <slug>` in the same session; its P1 stage picks up the Approved design from `.maestro/docs/ux/<slug>/ux.md`. The PRD's P6 stage owns the PR, merge and worktree cleanup for this session; nothing here does that work itself.

## Live review

Use this flow when the user wants to annotate the running app with `/maestro:ux-review <slug> [service|url]`. Annotations reach you while you work.

1. Call `ux_init` if the slug folder doesn't exist yet.
2. Start the app on its assigned port (the `ports` skill), then run `maestro serve --proxy <service|url> --slug <slug>`.
3. Give the user the proxy URL `http://127.0.0.1:<MAESTRO_PROXY_PORT>/` (the port is `MAESTRO_PROXY_PORT` from `.env.worktree`; never hard-code it).
4. Use the follower and `ux_annotations` as in Round mechanics. Triage every annotation:
   - **Code or style changes** go to `dev`, with the annotation's url, selector, snippet, box, viewport and text verbatim, and `tier` omitted. The app hot-reloads through the proxy.
   - **Design questions** go to `ux-designer`.
   - **Anything else** is answered directly.
5. After each fix lands, call `ux_address` with a one-line reply; the overlay shows it.
6. Explain the CSP note once: in review mode only, the proxy widens restrictive script sources and `connect-src` for the overlay (using `'self'` instead of a nonce where adding one would disable `'unsafe-inline'`); unrestricted sources stay unrestricted, and the app itself and its builds are unchanged.
7. When the user is done, stop the follower and run `maestro serve --stop`. Do the same after mockup review ends.

Ask every user question through AskUserQuestion, one at a time, recommended option first.
