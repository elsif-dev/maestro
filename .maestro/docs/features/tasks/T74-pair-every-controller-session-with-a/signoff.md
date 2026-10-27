# Sign-off: T74 Pair every controller session with a `maestro serve` tab
**Feature:** T74 Pair every controller session with a `maestro serve` tab (#74)
**Readiness:** Verified
**Readiness note:** S9-S12 reproduced live in herdr with setup command 'maestro start qa-t74-serve-tab' (branch CLI); S13 automated per user decision

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Foreground serve binds the assigned worktree port, writes the shared record, handles SIGTERM/SIGHUP/SIGINT, adopts a healthy server, and removes only its own record | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S2 | `serve()` reuses the foreground process; stop and build-stamp replacement recognize its argv, and its pane remains available showing `stopped` while the replacement serves | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S3 | `start_work` opens an unfocused `serve` tab after the controller for a new workspace; reopening with the tab present leaves it untouched and does not type into any existing pane | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S4 | Start result reports the assigned URL and port, including when reusing an existing serve tab; CLI start preserves that result | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S5 | `serve_tab` defaults on, local false disables tab creation, and no mux or no `openTab` support skips gracefully | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S6 | Removing a clean worktree stops the server and closes its workspace; a dirty worktree leaves both intact. A live `remove_worktree` also stops serve and closes the workspace | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S7 | Fake-herdr tests avoid real model CLIs and sessions; teardown recognizes foreground serve children and the full suite passes | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S8 | Setup documentation and the start skill explain the shared server, result field, config switch, skip reasons, reopen behavior and build-stamp pane state | automated | n | Pass |  | qa 20261026T204410-qa-47fa3a: npm run test:quiet 1773/0, tsc clean, static checks pass |
| S9 | A newly started controller workspace shows an unfocused `serve` tab with the returned URL, and that URL serves the docs | manual | y | Pass | Works | user sign-off 2026-10-26; S13 on automated evidence per user |
| S10 | Reopening with the `serve` tab present leaves it open and does not type into it | manual | y | Pass | Works | user sign-off 2026-10-26; S13 on automated evidence per user |
| S11 | Closing the `serve` tab stops the foreground server and the URL stops serving docs | manual | y | Pass | Works | user sign-off 2026-10-26; S13 on automated evidence per user |
| S12 | `remove_worktree` stops the server and closes the workspace | manual | y | Pass | Works | user sign-off 2026-10-26; S13 on automated evidence per user |
| S13 | With `serve_tab: false` in local config, start reports disabled and does not open a serve tab | manual | y | Pass | Works | user sign-off 2026-10-26; S13 on automated evidence per user |
