# QA Plan: One shared serve/proxy host per machine
**Status:** Approved
**Task:** T313 One shared serve/proxy host per project (#313)
**PRD:** N/A (task brief)@2d818844ba4d690890b207d26761dacbb91cfffd

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | Register N worktrees from the Maestro, sagaly-ex, leap, and avim projects and verify the shared host lifecycle creates one host process for the machine, keeps each worktree's assigned docs and proxy ports, and does not create per-worktree serve or proxy processes. | AC1 | automated | n | `test/serve/host.test.ts` — one machine host serves registrations from multiple projects and worktrees |
| S2 | Register a worktree and verify its docs and optional UX proxy listeners bind only its assigned `maestro` and `maestro-proxy` ports; existing URLs and `ports` output remain unchanged. | F313 | automated | n | `test/serve/host.test.ts` — assigned docs and proxy ports preserve URLs |
| S3 | Route requests to two registered worktrees and verify docs, UX pages, and live overlay injection resolve against the correct worktree and project configuration. | AC2 | automated | n | `test/serve/host.test.ts` — cross-worktree docs, UX, overlay, and config routing |
| S4 | Exercise proxy navigation and acknowledgement SSE, overlay injection, and per-response CSP nonce handling through the shared host; each worktree receives only its own events and nonce. | AC2 | automated | n | `test/serve/host.test.ts` — proxy SSE isolation, overlay injection, and CSP nonce |
| S5 | Call `open_page` repeatedly for a registered worktree and verify the existing UX tab is reused while its route resolves through the host. | AC2 | automated | n | `test/serve/open-page.test.ts` — open_page reuses tab with host registration |
| S6 | Add a worktree through `start_work` and `create_worktree`; verify each registers routes and returns its usual URL without opening a serve mux tab or starting a per-worktree Node serve process. | F313 | automated | n | `test/worktree/manage.test.ts` — worktree creation registers shared serve routes without serve tab |
| S7 | Unregister a worktree through `serve --stop` and `remove_worktree`; verify only that worktree's docs and proxy listeners close and remaining registrations continue serving. | F313 | automated | n | `test/serve/host.test.ts` — unregister closes only removed worktree listeners |
| S8 | Start the host on demand through detached `maestro serve`, `serve --proxy`, and `findProxy`; verify callers register or look up host state rather than spawning `_serve` or `_proxy` children. | F313 | automated | n | `test/serve/lifecycle.test.ts` — on-demand host registration and proxy lookup avoid child processes |
| S9 | Change the build stamp and request the host again; verify stale host shutdown/restart follows the MCP daemon pattern and every persisted worktree route is rebound after restart. | F313 | automated | n | `test/serve/host.test.ts` — build-stamp restart restores persisted registrations |
| S10 | Cause one worktree's docs render/config handler to throw and another upstream proxy request to hang; verify failures/timeouts are contained and other worktrees remain responsive. | AC3 | automated | n | `test/serve/host.test.ts` — handler errors and upstream hangs are isolated per worktree |
| S11 | Register a worktree on a port already occupied by another process; verify the conflict is reported for that registration without stopping or stalling existing worktree listeners. | F313 | automated | n | `test/serve/host.test.ts` — listener port conflict does not affect registered worktrees |
| S12 | Race registrations from two projects with host startup/restart and concurrent removal; verify the persisted registry is consistent, each active worktree is rebound once, and removed routes do not reappear. | AC3 | automated | n | `test/serve/host.test.ts` — concurrent cross-project registration and restart/removal ordering |
| S13 | Simulate a pre-upgrade detached `_serve` or `_proxy` record/process and existing herdr serve tab; verify stale-build cleanup safely adopts or retires legacy state and removal does not leave obsolete per-worktree serve tabs. | F313 | automated | n | `test/serve/lifecycle.test.ts` — legacy serve process and tab cleanup on host adoption/removal |

There are no user-facing scenarios; browser review is covered by automated route and response assertions without opening a real mux session.

## Risk areas

- **Port conflicts:** The host owns many independently assigned listeners. A conflict for one worktree must be visible and isolated, and must not prevent other registrations from binding.
- **Concurrent project registration:** Multiple project worktrees may request startup and registry writes together. Locking and atomic persistence must prevent lost routes or duplicate listeners.
- **Restart races:** A build-stamp restart can overlap registration and removal. Rebinding must restore only current registry entries, with no transient loss or resurrection of removed routes.
- **Legacy process and record cleanup:** Existing `_serve`, `_proxy`, and foreground serve tabs may predate the shared host. Adoption and cleanup must not kill unrelated processes or leave stale routes/tabs.
- **Cross-project configuration:** Each route must load docs, UX data, and app upstream settings from the owning worktree/project, not from the host's launch cwd or a neighboring registration.
- **Failure isolation:** A bad config, render exception, upstream hang, or listener error must remain scoped to one worktree and must not block the host's event loop or other worktrees.
- **Compatibility:** Distinct assigned URLs, `ports` output, docs and UX behavior, annotations, SSE navigation/acknowledgement, overlay injection, CSP nonce behavior, and `open_page` tab reuse must remain compatible.
- **Resource count:** Tests should assert shared lifecycle decisions through injected process/host controls rather than launching real model CLIs or real mux sessions.
