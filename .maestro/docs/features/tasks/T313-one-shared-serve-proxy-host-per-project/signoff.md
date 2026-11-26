# Sign-off: T313 One shared serve/proxy host per project instead of a serve and _proxy process per worktree
**Feature:** T313 One shared serve/proxy host per project instead of a serve and _proxy process per worktree (#313)
**Readiness:** Unverified

| Id | Scenario | Mode | User-facing | QA | User | Note |
|---|---|---|---|---|---|---|
| S1 | Register N worktrees from the Maestro, sagaly-ex, leap, and avim projects and verify the shared host lifecycle creates one host process for the machine, keeps each worktree's assigned docs and proxy ports, and does not create per-worktree serve or proxy processes. | automated | n | Pass |  |  |
| S2 | Register a worktree and verify its docs and optional UX proxy listeners bind only its assigned `maestro` and `maestro-proxy` ports; existing URLs and `ports` output remain unchanged. | automated | n | Pass |  |  |
| S3 | Route requests to two registered worktrees and verify docs, UX pages, and live overlay injection resolve against the correct worktree and project configuration. | automated | n | Pass |  |  |
| S4 | Exercise proxy navigation and acknowledgement SSE, overlay injection, and per-response CSP nonce handling through the shared host; each worktree receives only its own events and nonce. | automated | n | Pass |  |  |
| S5 | Call `open_page` repeatedly for a registered worktree and verify the existing UX tab is reused while its route resolves through the host. | automated | n | Pass |  |  |
| S6 | Add a worktree through `start_work` and `create_worktree`; verify each registers routes and returns its usual URL without opening a serve mux tab or starting a per-worktree Node serve process. | automated | n | Pass |  |  |
| S7 | Unregister a worktree through `serve --stop` and `remove_worktree`; verify only that worktree's docs and proxy listeners close and remaining registrations continue serving. | automated | n | Pass |  |  |
| S8 | Start the host on demand through detached `maestro serve`, `serve --proxy`, and `findProxy`; verify callers register or look up host state rather than spawning `_serve` or `_proxy` children. | automated | n | Pass |  |  |
| S9 | Change the build stamp and request the host again; verify stale host shutdown/restart follows the MCP daemon pattern and every persisted worktree route is rebound after restart. | automated | n | Pass |  |  |
| S10 | Cause one worktree's docs render/config handler to throw and another upstream proxy request to hang; verify failures/timeouts are contained and other worktrees remain responsive. | automated | n | Pass |  |  |
| S11 | Register a worktree on a port already occupied by another process; verify the conflict is reported for that registration without stopping or stalling existing worktree listeners. | automated | n | Pass |  |  |
| S12 | Race registrations from two projects with host startup/restart and concurrent removal; verify the persisted registry is consistent, each active worktree is rebound once, and removed routes do not reappear. | automated | n | Pass |  |  |
| S13 | Simulate a pre-upgrade detached `_serve` or `_proxy` record/process and existing herdr serve tab; verify stale-build cleanup safely adopts or retires legacy state and removal does not leave obsolete per-worktree serve tabs. | automated | n | Pass |  |  |
