# Plan: One shared serve/proxy host per machine

**Status:** Approved
**Task:** T313 One shared serve/proxy host per project (#313)
**PRD:** none — task brief at 2d818844ba4d690890b207d26761dacbb91cfffd
**Architecture:** none — the Design section below is the implementation contract
**QA plan:** .maestro/docs/features/tasks/T313-one-shared-serve-proxy-host-per-project/qa-plan.md@7b34c98 (approved)
**UX:** none — all S1–S13 scenarios are automated infrastructure checks; no browser sign-off fixture or account is needed.

## Design

Verified project facts: `src/mcp/daemon-lifecycle.ts` already provides a per-user lock, build-stamp health check, ownership-checked restart, and state directory pattern. `src/serve/lifecycle.ts` currently creates detached `_serve`/`_proxy` children and per-worktree records; `src/worktree/manage.ts` opens a `serve` mux tab. `src/serve/server.ts` and `proxy-routes.ts` implement worktree-specific handlers and identity/navigation routes; `proxy.ts` handles overlay/CSP injection. `assignPorts` owns the existing `maestro` and `maestro-proxy` port assignments. Build stamps from `scripts/build-stamp.ts` have the form `<ISO timestamp>-<random>` and compare lexically. `src/cli/bin.ts` is a light fast path; hidden process entries are in `src/cli/main.ts`. There is no PRD, architecture, or UX document for this task. The upstream issue could not be fetched in this planning environment, so the task brief and approved QA plan are the requirements source.

Architectural decisions for implementation:

- Add `src/serve/host-lifecycle.ts` (client startup and authenticated control calls) and `src/serve/host.ts` (one long-lived Node HTTP host). Keep the MCP daemon independent; import its small lifecycle types/helpers where useful or duplicate the small pattern in `src/serve/`, but avoid editing `src/mcp/daemon*.ts` because task/299 may change them. The host is per **machine/user**, not per project. Its loopback control listener uses port `47991` by default, next to the MCP daemon's `47990`; a conflict is a clear startup failure, never a reason to kill an unknown process. The host record, log, lock, control secret, and registry live under `${XDG_STATE_HOME ?? HOME/.local/state}/maestro/` as `serve-host.json`, `serve-host.log`, `serve-host.json.lock`, `serve-host.token`, and `serve-host-registry.json`. The secret file is mode `0600`; control requests require `Authorization: Bearer <secret>`, validate Origin/Host, and accept bounded JSON bodies. This is a local machine boundary, not a remote API.
- Build selection is monotonic across projects and worktrees. `GET /__maestro` reports the host build, including an explicit absent value when the host has no stamp. Under the machine startup lock, replace a healthy host only when the caller has a stamp strictly newer than the host's, when the host has no stamp and the caller has one, or on explicit `serve --restart-host`; an unhealthy host is repaired with the caller's own entry. An older stamped caller or an unstamped `node src/cli/bin.ts` caller reuses a healthy host without restart, even when its build differs. Compare stamped values lexically; equal stamps reuse. Spawn a replacement through the requesting caller's own `src` or `dist` entry (the `resolveDaemonMainEntry` pattern), using the hidden `_serve-host` command in `src/cli/main.ts`. Thus docs/proxy handlers run the newest stamped build seen by the machine, while unstamped callers cannot downgrade it. A versioned registry reader must accept known newer versions without data loss or refuse them cleanly before stopping the current host or writing registry state; explicit restart from an incompatible older build must fail without replacing a healthy host. Do not copy the MCP daemon's equality-based stale-build rule.
- The control wire contract is `GET /__maestro` (kind `maestro-serve-host`, pid, build), `GET /__maestro/registrations`, `PUT /__maestro/registrations` (idempotent upsert by canonical absolute worktree root), and `DELETE /__maestro/registrations` (idempotent removal by root). Registration contains canonical `root`, canonical `main`, `branch`, assigned `docsPort`, and optional `{proxyPort,target,slug}`; the host validates paths, port range, uniqueness, and target/slug before changing state. Successful upsert replies with existing `{url,port,pid,started}` shape and proxy `target` when relevant; a failed bind returns a scoped error and leaves existing registrations serving. `findProxy` reads this control state. The machine registry is an atomically replaced, versioned JSON file written only by the host after successful mutations. It contains no token or process PID; on startup the host rebinds its active entries and reports invalid/missing worktrees or occupied ports as per-entry errors without crashing. The host serializes mutations and restart/replay, persists a deletion before confirming unregister, and makes retries safe if a client loses the response. Clients ensure the host under the machine lock, then retry bounded control calls after a concurrent restart. Do not infer registrations by scanning project directories.
- Each registration owns a docs HTTP listener on its assigned `maestro` port and, when requested, a proxy HTTP listener on its assigned `maestro-proxy` port. Reuse `createDocsServer`, `createProxyServer`, and `createLocalHandler`; construct each from that registration's root/main/config, never the host's cwd. Preserve docs `GET /__maestro` and proxy `GET /__maestro/health` identity fields (`root`, `pid`, and proxy `target`/`slug`) plus navigate/events/ack and overlay/CSP paths. The host PID replaces the old child PID in those responses. A per-project store is opened lazily for a proxy registration from its own main checkout `.maestro/maestro.db`, shared only within that project as appropriate, and closed after its last proxy unregister. Store and handler reference counts are changed only inside the host's ordered mutation queue: open on the first proxy registration for a project and close after the last unregister or replacement. Docs store/watchers and local SSE handlers close with their listener. No schema migration is needed.
- `serve(ctx)`, `serveProxy(ctx)`, `findProxy`, `stopServe`, `openPage`, `startWork`, `createWorktree`, and `removeWorktree` become host clients. `startWork` and `createWorktree` register docs even without a mux; both return a `{url,port}` serve result and keep their current assigned ports. `serve_tab` is an obsolete configuration key: accept it for compatibility but do not let `false` suppress registration, then remove its obsolete skip reason from results. Stop opening new serve tabs. `maestro serve --foreground [root]` becomes a deprecated compatibility command that registers, prints the URL, and exits; detached `serve` registers and exits as usual. Add `maestro serve --restart-host` to stop only an ownership-confirmed host, restart it under the lifecycle lock, and replay the persisted registry; retain the normal stale-build restart. `serve --stop` unregisters only the selected root. During adoption/removal, retire legacy records and only send signals to `_serve`, `_proxy`, or foreground processes proven by `ownsProcess`; close a legacy serve tab only if its identity matches the selected worktree. Remove legacy records after safe retirement, without letting an old process reclaim a port.
- Failure boundaries: wrap each docs, local-proxy, and control request; attach listener error handlers; use bounded upstream connection/header/body timeouts and existing proxy body injection cap. A thrown render/config/store operation returns 5xx for that worktree; a hung upstream returns 504; EADDRINUSE marks only the attempted registration failed. Synchronous parsing/rendering can still block a single Node event loop: impose byte limits before reading/rendering documents and bound expensive directory/index work (or move it to an async worker boundary) so one worktree cannot monopolize the host. Keep existing CSP nonce and SSE behavior unchanged. The host logs errors with the owning root and continues serving other listeners.

Rejected directions: one host per project contradicts the machine-wide requirement; one shared URL would break assigned port contracts; embedding this in the MCP daemon couples unrelated restarts and conflicts with task/299; keeping a foreground serve tab keeps an extra process per worktree; a client-writable registry invites lost updates across concurrent projects.

## Global constraints

- Work test first. Task 1 alone in Wave 1 writes failing assertions for every S1–S13 automated scenario in the approved QA plan. New-module imports may use minimal throwing stubs solely so tests load; no production behavior is implemented in Task 1. Later tasks make those assertions green without weakening them.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only, `.ts` relative imports, no new dependencies or native modules. Only `src/config/` and `src/runner/` read `process.env` (existing OpenCode plugin exception); pass env, clock, and probes through the host lifecycle and server. Never edit existing migrations; no migration is planned.
- Tests use fake spawn/kill/ownership/probe/mux and temp state/project dirs with in-process HTTP. Never call a real model CLI or mux. Use `npm run test:file -- <files>`, never bare `node --test`; a `qa` run executes `npm run test:quiet` once before the PR. Tier `pool` means no tier override. The controller reviews each diff with `git diff` and the `reviewer` role before committing.
- Preserve `assignPorts` output, URLs, docs/UX rendering, annotations, SSE navigation/acknowledgement, live overlay injection, CSP per-response nonce, and `open_page` tab reuse. `docs/setup.md` belongs to `tech-writer`; plugin skill prose belongs to `dev`.
- Task/299 may touch `src/mcp/`; implement the serve host in `src/serve/` and reuse MCP lifecycle behavior through imports only where stable. Do not edit `src/mcp/daemon.ts` or `src/mcp/daemon-lifecycle.ts` for this task.

## Waves

- **Wave 1:** Task 1 alone writes the failing S1–S13 test inventory.
- **Wave 2:** Task 2 builds host lifecycle/control/registry/listener management.
- **Wave 3:** Task 3 adapts docs/proxy handlers, storage, and failure isolation after the host exists.
- **Wave 4:** Task 4 replaces per-worktree serve lifecycle with host calls.
- **Wave 5:** Task 5 updates worktree and CLI flows, including legacy tab cleanup and restart command.
- **Wave 6:** Tasks 6 and 7 are independent and file-disjoint: plugin prose and setup documentation.
- **Wave 7:** Task 8 runs integrated verification and reports the S1–S13 result to the controller.

### Task 1. Write failing tests for every approved scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/serve/host.test.ts, test/serve/lifecycle.test.ts, test/serve/open-page.test.ts, test/worktree/manage.test.ts, test/cli/cli.test.ts, test/skills.test.ts, src/serve/host.ts, src/serve/host-lifecycle.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13

Add a failing test block per scenario, matching the QA plan's file mapping. `host.test.ts` covers machine-wide singleton and retained assigned ports (S1–S2), cross-project docs/UX/config routing (S3), per-worktree SSE/overlay/CSP nonce (S4), unregister isolation (S7), build-stamp replay (S9), render/config/upstream failure isolation (S10), occupied port (S11), and concurrent register/restart/remove ordering (S12). In S9 and S12, assert a newer stamped caller replaces and replays once; alternating older stamped and unstamped callers reuse that healthy host without flapping or listener loss; equal stamps reuse; a host with no stamp can be upgraded; an explicit restart uses the caller entry; and an incompatible newer registry is refused before a downgrade or write. `open-page.test.ts` covers tab reuse (S5). `manage.test.ts` covers both creation paths and no serve tab (S6). `lifecycle.test.ts` covers detached/proxy/findProxy host calls and legacy process/tab retirement (S8, S13). CLI and skill tests assert the planned restart/foreground/help and skill wording. Include hostile control requests, invalid registry entries, retry-after-lost-response, and lazy store close in the closest scenario blocks. Use minimal throwing exports in new source files only if imports otherwise fail. Run the targeted tests and record the expected red inventory; pre-existing tests must remain green.

### Task 2. Implement machine host lifecycle, control API, and registry

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/serve/host.ts, src/serve/host-lifecycle.ts, src/serve/process-owner.ts, src/cli/main.ts
**Covers:** S1, S2, S7, S9, S11, S12

Implement the Design contract's machine lock, ownership-checked restart, 0600 token, control HTTP routes, ordered mutation queue, atomic versioned registry, and startup replay. Read the host build from health; restart only for a strictly newer stamped caller, a stamped caller upgrading an unstamped host, an unhealthy host, or explicit `--restart-host`. Older or unstamped callers must reuse a healthy host. Spawn through the caller's own entry using hidden `_serve-host` in `src/cli/main.ts`; preflight registry-version compatibility before any replacement so an older build refuses cleanly without destroying newer state. A register is committed only after its requested listener binds; rollback a partial bind, return a scoped conflict, and keep other entries. Persist unregister before reply and close only that entry. Revalidate each replayed root; keep an error entry visible in `list` if replay fails, without opening an arbitrary path. Ensure concurrent callers converge on one host and an interrupted control response can be retried idempotently. Test `listen(0)`/injected ports in process and injected process controls for lifecycle; no real detached child in tests. The later `src/cli/main.ts` edits are in sequential Tasks 2 and 5, never parallel waves.

### Task 3. Make docs and proxy handlers safe for many worktrees

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/serve/host.ts, src/serve/server.ts, src/serve/proxy.ts, src/serve/proxy-routes.ts, src/serve/markdown.ts
**Covers:** S2, S3, S4, S9, S10, S11

Wire one docs and optional proxy listener per registration using existing server factories. Resolve config and docs paths from each root, maintain the existing listener-specific identity and navigation endpoints, and preserve nonce/SSE/overlay behavior. Add per-request and listener error boundaries, finite upstream timeouts, and document/render work bounds; cap reads before synchronous parsing so malformed or huge content cannot stall every worktree. The existing proxy injection byte cap remains. Release each docs server's watchers and SSE resources when its listener closes; host teardown closes all listeners. Do not change the public URL/path scheme.

### Task 4. Replace per-worktree serve children with host registrations

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3
**Files:** src/serve/lifecycle.ts, src/serve/open.ts, src/serve/opener.ts, src/serve/host.ts
**Covers:** S3, S4, S5, S7, S8, S9, S13

Keep `serve`/`serveProxy` return shapes; resolve assigned ports and target locally, then upsert the matching registration through the host. `findProxy` queries control state by canonical root and slug; `stopServe` removes one root and returns the existing stopped flags. `openPage` and opener keep their existing URL and navigate/ack behavior through the assigned listener. Make `serveForeground` register/print/exit, and retire any pre-upgrade `_serve`/`_proxy` record/process only after `ownsProcess` proves identity; do not kill a foreign PID. For each proxy registration, open its owning project's store lazily on the first registration, pass the correct checkout to `createLocalHandler`, and close the store and handler after the last unregister or replacement. All per-project store and handler reference count changes run in the host's ordered mutation queue; concurrent project registrations cannot race a last-close against a new open. Eliminate new `_serve`/`_proxy` spawning while retaining a safe compatibility path for old records.

### Task 5. Register on worktree creation and expose host restart

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 4
**Files:** src/worktree/manage.ts, src/cli/main.ts, src/cli/args.ts, src/mux/herdr.ts, src/config/schema.ts, src/config/load.ts, src/config/merge.ts
**Covers:** S1, S2, S6, S7, S8, S9, S13

Have `createWorktree` and `startWork` register docs on assigned `maestro` port without requiring a mux; both return `{url,port}` in their `serve` field. Keep `serve_tab` parseable in config for existing projects but ignore it for registration and mark it deprecated in documentation. Remove serve-tab creation and disabled/no-mux/no-open-tab skip paths; report real registration and port failures. `removeWorktree` unregisters before deleting the worktree and closes a matching obsolete serve tab if found, without touching another tab. Update `serve --stop`, `serve --proxy`, deprecated `serve --foreground`, new `serve --restart-host`, and internal `_serve`/`_proxy` compatibility parsing/usage. A restart returns only after health and registry replay settle; report failed registrations separately. Add no new process.env reads.

### Task 6. Update plugin skill guidance

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 5
**Files:** plugin/skills/start/SKILL.md, plugin/skills/feature-start/SKILL.md
**Covers:** S6, S8, S13

Remove serve-tab setup and recovery instructions; explain shared host registration, returned URL, no mux requirement, and restart behavior. Check the named skill paths and update only those that exist and mention the old tab; `test/skills.test.ts` from Task 1 verifies the prose. Plugin skill prose is routed to `dev`.

### Task 7. Document operator behavior

**Role:** tech-writer
**Tier:** pool
**Wave:** 6
**Depends on:** Task 5
**Files:** docs/setup.md
**Covers:** S1, S6, S7, S8, S9, S13

Replace the per-worktree serve-tab explanation with one on-demand host per machine/user, assigned worktree URLs/ports, control state location, `serve --restart-host`, `serve --stop`, and the new `serve --foreground` compatibility behavior. Explicitly document the behavior change: `serve_tab: false` no longer disables serving; it only disabled the former tab, and there is no serve tab now. Explain that older or unstamped callers reuse a healthy newer host, while a newer stamped caller upgrades it and replays registrations. Update all setup and feature-workflow examples that mention a serve tab, stale foreground process, or manual tab recovery. Explain that a port conflict affects only that worktree and that legacy records/processes are retired after ownership checks.

### Task 8. Verify integrated scenarios and handoff

**Role:** dev
**Tier:** pool
**Wave:** 7
**Depends on:** Task 6, Task 7
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13

Run the targeted S1–S13 files, inspect failures, and report the result. Have the controller dispatch `qa` on the cheapest cloud tier to run `npm run test:quiet` once before the PR. Review `git diff` for only intended source, skill, and setup changes, especially cross-project root resolution and absence of serve-tab creation. Report any remaining operational risk or unresolved test failure; no live model or mux session is needed.
