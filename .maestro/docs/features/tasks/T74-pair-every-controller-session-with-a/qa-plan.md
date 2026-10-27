# QA Plan: Pair every controller session with a `maestro serve` tab
**Status:** Approved
**Task:** T74 Pair every controller session with a `maestro serve` tab (#74)
**PRD:** .maestro/docs/features/tasks/T74-pair-every-controller-session-with-a/architecture.md@9df615eb29e92f638fd413a11ca754585e26fde0

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Foreground serve binds the assigned worktree port, writes the shared record, handles SIGTERM/SIGHUP/SIGINT, adopts a healthy server, and removes only its own record | AC1 | automated | n | `test/serve/lifecycle.test.ts` — foreground ownership, signal, adoption and record safety cases |
| S2 | `serve()` reuses the foreground process; stop and build-stamp replacement recognize its argv, and its pane remains available showing `stopped` while the replacement serves | AC2 | automated | n | `test/serve/lifecycle.test.ts` — reuse, process identity and stale-build cases |
| S3 | `start_work` opens an unfocused `serve` tab after the controller for a new workspace; reopening with the tab present leaves it untouched and does not type into any existing pane | AC3 | automated | n | `test/worktree/manage.test.ts` — new/reused workspace ordering, `--no-focus`, command and no-typing cases; `test/mux/herdr.test.ts` — `findTab` by label/cwd/workspace; `test/queue/session.test.ts` — no merge-queue serve tab |
| S4 | Start result reports the assigned URL and port, including when reusing an existing serve tab; CLI start preserves that result | AC4 | automated | n | `test/worktree/manage.test.ts` — result URL/port cases; `test/cli/cli.test.ts` — start JSON result shape |
| S5 | `serve_tab` defaults on, local false disables tab creation, and no mux or no `openTab` support skips gracefully | AC5 | automated | n | `test/config/schema.test.ts` and `test/config/merge.test.ts` — default and local overrides; `test/worktree/manage.test.ts` — disabled/no-mux/no-open-tab and failure reasons |
| S6 | Removing a clean worktree stops the server and closes its workspace; a dirty worktree leaves both intact. A live `remove_worktree` also stops serve and closes the workspace | AC6 | automated | n | `test/worktree/manage.test.ts` — stop-before-close and dirty-tree cases |
| S7 | Fake-herdr tests avoid real model CLIs and sessions; teardown recognizes foreground serve children and the full suite passes | AC7 | automated | n | `test/global-setup.ts` and `test/temp-space.test.ts` — foreground child reaping and argv cases; `npm run test:quiet` — full suite |
| S8 | Setup documentation and the start skill explain the shared server, result field, config switch, skip reasons, reopen behavior and build-stamp pane state | AC8 | automated | n | `test/feature/start.test.ts` — feature start reuses foreground server; docs and skill review against AC8 (no automated documentation assertion identified) |
| S9 | A newly started controller workspace shows an unfocused `serve` tab with the returned URL, and that URL serves the docs | F74 | manual | y | Live herdr workspace — follow Sign-off readiness steps |
| S10 | Reopening with the `serve` tab present leaves it open and does not type into it | F74 | manual | y | Live herdr workspace — follow Sign-off readiness steps |
| S11 | Closing the `serve` tab stops the foreground server and the URL stops serving docs | F74 | manual | y | Live herdr workspace — follow Sign-off readiness steps |
| S12 | `remove_worktree` stops the server and closes the workspace | F74 | manual | y | Live herdr workspace — follow Sign-off readiness steps |
| S13 | With `serve_tab: false` in local config, start reports disabled and does not open a serve tab | F74 | manual | y | Live herdr workspace — follow Sign-off readiness steps |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S9 | `http://127.0.0.1:${MAESTRO_PORT}` | From the herdr checkout run the setup command. In the new controller workspace, confirm a `serve` tab was added without taking focus, read its URL, open this URL in a browser, and confirm the Maestro docs load. | none | QA worktree created by setup command |
| S10 | `http://127.0.0.1:${MAESTRO_PORT}` | Keep the serve tab open. From the main checkout (`/home/fugufish/Code/maestro`), run `maestro start <branch> --reopen --prompt "T74 reopen check"` and confirm there is still one serve tab and its pane has no newly typed command. Confirm the URL still loads docs. | none | Existing QA worktree and serve tab |
| S11 | `http://127.0.0.1:${MAESTRO_PORT}` | Close the serve tab. Confirm the foreground server exits and this URL no longer loads docs. | none | Existing QA worktree |
| S12 | `http://127.0.0.1:${MAESTRO_PORT}` | From the main checkout's Claude session, call the `remove_worktree` MCP tool with the QA branch (reopen the workspace from `/home/fugufish/Code/maestro` with `maestro start <branch> --reopen --prompt "T74 remove check"` first if needed). Confirm the serve process stops and herdr closes the workspace. | none | Existing clean QA worktree |
| S13 | `http://127.0.0.1:${MAESTRO_PORT}` | From the main checkout (`/home/fugufish/Code/maestro`), temporarily set `serve_tab: false` in `/home/fugufish/Code/maestro/.maestro/config.local.yml`. Config loading reads this main-checkout file even when `maestro start` targets a worktree. Run `maestro start <branch> --reopen --prompt "T74 disabled check"` from the main checkout; confirm the result says disabled, no serve tab opens, and no docs endpoint is started for it. Revert the `config.local.yml` change immediately afterwards. | none | QA worktree and temporary main-checkout local config override |

### Seed data and fixtures

No application seed records are needed. The setup command creates or reopens a dedicated QA worktree and herdr controller workspace. The live scenarios use the checkout's built Maestro docs and assigned `maestro` service port. Automated scenarios use the fake herdr and temporary worktrees, config, records and servers; no model CLI or real herdr session is used by tests.

### Accounts

None. Herdr session is local and no account login is required.

### Flags and config

Default `serve_tab` is on. For S13, temporarily add `serve_tab: false` to `/home/fugufish/Code/maestro/.maestro/config.local.yml`, which is read from the main checkout, then revert that local file change immediately after the check. Do not change committed config. Run all `maestro start ... --reopen` commands from `/home/fugufish/Code/maestro`. Automated tests also cover `--mux none` and missing `openTab` support.

### Services

Use `maestro ports` in the QA worktree to assign/read the `maestro` service port; the `maestro` entry is exposed as `MAESTRO_PORT` in `.env.worktree`. Each live URL is `http://127.0.0.1:${MAESTRO_PORT}`. The server is local docs serving; no external service is required. In this restricted plan-writing environment `.env.worktree` is absent and `maestro ports` cannot write its assignment file, so a live port must be assigned in the herdr QA worktree before sign-off.

### Stubs and reset

No stubs are used for live scenarios. Closing the serve tab is expected to SIGHUP its foreground process and stop the server; this signal behavior is an architecture assumption and must be observed. `remove_worktree` stops the server and closes the workspace. If only the server needs stopping while retaining the tab, run `maestro serve --stop`. Automated tests use the fake herdr and process probes. Remove the QA worktree after the live scenarios; preserve `.maestro/config.local.yml` outside that disposable worktree.

### Setup command

`cd /home/fugufish/Code/maestro && maestro start qa-t74-serve-tab --prompt "T74 serve tab QA"`

Run from the main checkout (`/home/fugufish/Code/maestro`), which is the herdr checkout. This creates the named QA worktree and controller workspace; rerunning against that branch reuses the existing worktree/workspace. Capture the returned branch and serve URL for subsequent `--reopen` steps, also run from the main checkout.

## Risk areas

- Closing a herdr tab is assumed to deliver SIGHUP to the foreground process. The probe does not confirm that close signal; verify live that the server stops.
- `findTab` depends on herdr reporting pane cwd equal to the worktree path by string or realpath. A mismatch can create a duplicate tab on reopen.
- A build-stamp restart leaves the serve pane idle at the shell prompt after the URL and `stopped` output. Reopen deliberately leaves that tab untouched, though the detached replacement continues serving; recovery requires closing and reopening the tab.
- Lock races between foreground `serve()` and detached `serve()` must still produce one listener and a record naming the live process.
- #66 may conflict in `schema.ts` and `merge.ts`; retain its proxy changes and the separate `open` config key when resolving integration conflicts.
