# Plan: pair every controller session with a `maestro serve` tab
**Status:** Approved
**Task:** T74 Pair every controller session with a `maestro serve` tab (#74)
**PRD:** .maestro/docs/features/tasks/T74-pair-every-controller-session-with-a/architecture.md@9df615eb29e92f638fd413a11ca754585e26fde0

## Global constraints

- Follow `AGENTS.md`: Node >=24.16, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies. Only `src/config/` and `src/runner/` read `process.env`. Tests never call a real model CLI or a real herdr (or cmux) session. Run targeted files with `npm run test:file -- <files>` and the suite with `npm run test:quiet`. Never use bare `node --test`.
- Work test first. Task 1 writes every automated test. New tests must load and compile, and each new assertion must fail because the behavior is missing. Existing tests in those files stay green. Add new `test()` blocks. Only a CLI spawn or an assertion on an existing export is allowed where a symbol does not exist yet; do not add a production stub and do not static-import `serveForeground`. Later workers make their assigned assertions pass without weakening them.
- Workers do not commit. The controller reviews each diff and commits per task with a `Task N:` subject and the required `AGENTS.md` trailers.
- Follow approved `architecture.md@9df615eb29e92f638fd413a11ca754585e26fde0` and `qa-plan.md@93372372529398a73174dc86878c46e5e0abcc51`. Issue #74's acceptance criteria are the eight criteria in that architecture's test strategy (AC1–AC8). The QA plan maps them to S1–S8 (automated) and S9–S13 (live sign-off).
- `serve(ctx, o: { cwd: string; waitMs?: number; build?: string }): Promise<{ url: string; port: number; pid: number; started: boolean }>` keeps its signature and return. `runServe` stays the detached `_serve` entry (SIGTERM only, no record). Do not edit `healthyProxy`, `serveProxy`, or the `findProxy` region from #66. Do not add #66's `open` config key. No migrations. Do not edit `.maestro/config.yml`, `src/feature/start.ts`, `src/feature/finish.ts`, `src/queue/session.ts`, `src/dispatch/launch.ts`, `src/serve/server.ts`, `src/mux/cmux.ts`, `src/mux/none.ts`, or `test/helpers/fake-herdr.ts`.
- Never type into an existing pane. A reused serve tab is left alone (`typed` length stays 0). The tab command is not prefixed with `exec`.
- Before trusting green mux tests, compare the fake herdr shapes Task 3 relies on with real herdr. Verified: `herdr tab list [--workspace ID]` returns `result.tabs[{tab_id, label, workspace_id, number, ...}]`; `herdr pane list` returns `result.panes[{pane_id, tab_id, workspace_id, cwd, foreground_cwd, agent, terminal_id, ...}]`. `findTab` matches pane `cwd` (string or realpath). Do not match `foreground_cwd`. `test/helpers/fake-herdr.ts` already returns those names from `tabJSON` and `paneJSON`. Do not edit the fake unless a required field is missing.
- `schema.ts` and `merge.ts` will conflict trivially with #66. Keep this task's edit to `serve_tab` beside `multiplexer`.
- Live sign-off (S9–S13) needs no seed script, no fixture commit, and no accounts. The single idempotent setup command is already in the QA plan, run from the main checkout: `cd /home/fugufish/Code/maestro && maestro start qa-t74-serve-tab --prompt "T74 serve tab QA"`. Rerunning it reuses that worktree and workspace. S13's `serve_tab: false` is a temporary edit to `/home/fugufish/Code/maestro/.maestro/config.local.yml`, reverted immediately afterwards. Do not change committed config. The controller runs that sign-off after the suite is green; no plan task builds setup.

## Waves

- **Wave 1:** Task 1 alone. Confirm each new assertion fails because the behavior is missing, and existing tests in the same files stay green.
- **Wave 2:** Tasks 2 and 3 in parallel. Foreground serve, CLI, and the test reaper are disjoint from config schema, merge, `loadConfig`, and `findTab`.
- **Wave 3:** Task 4 after both Wave 2 tasks. It opens and stops the tab and is the only writer of `src/worktree/manage.ts` and `src/mcp/tools.ts`.
- **Wave 4:** Tasks 5 and 6 in parallel. `docs/setup.md` and the start skill are disjoint. `tech-writer` can write only under `docs/`; the skill stays with `dev`.
- **Wave 5:** Task 7 runs the integrated suite. S9–S13 stay manual. There is no setup-script task: the QA plan command above is the whole live setup.
- **Wave 6:** Task 8 alone, after Task 2. Keep the foreground signal handlers installed through cleanup. Live S11 is re-checked by the controller after this task; the automated proof is the triple-SIGHUP tests.

### Task 1. Write failing automated tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/serve/lifecycle.test.ts, test/mux/herdr.test.ts, test/worktree/manage.test.ts, test/config/schema.test.ts, test/config/merge.test.ts, test/config/load.test.ts, test/cli/cli.test.ts, test/feature/start.test.ts, test/queue/session.test.ts, test/temp-space.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Write one new test block per case below. Use the fake herdr for mux tests. Spawn `maestro serve --foreground` as a child in lifecycle tests so signal handlers are not installed in the test runner. Do not edit `test/global-setup.ts` (Task 2 teaches the reaper the new argv). Kill any child this task spawns before the test returns; teardown does not yet recognise foreground argv. Run the files with `npm run test:file -- <files>` and record the failure message for each new test.

Expected red results:

- **S1, S2** `test/serve/lifecycle.test.ts`. Spawn the CLI. Assert a foreground child writes the shared record (`pid`, `port`, `root`, build stamp), `GET /__maestro` reports that pid, and SIGTERM, SIGHUP, and SIGINT each remove the record and exit 0. Assert a healthy pre-existing record is not replaced, the child prints the URL and does not listen, a signal while adopted SIGTERMs that pid and unlinks the record only when it still names that pid, and an adopted pid that exits under a replacement record leaves that record in place with stdout containing `adopted server exited`. Those stdout lines come from `serveForeground`'s writer; do not require `main.ts` to print them a second time. Assert `--foreground` in the main checkout, and `--foreground` combined with `--stop`, `--proxy`, `--json`, or an extra positional, is a `UsageError`. Assert `serve()` while that child is healthy returns `started: false` with that pid and port. Assert `matchesPsServe` / `stopServe` recognise `serve --foreground <root>` with no port and SIGTERM it. Assert a build mismatch SIGTERMs the child: stdout has the URL and then `stopped`, and the replacement record has a different pid, the new build, and the same port. Leave every existing serve and proxy test green, including reuse, stale-build replace, concurrent lock, stalled stop, main checkout, and wrong-pid. Do not static-import `serveForeground`. Today's failure is the CLI rejecting `--foreground` and `matchesPsServe` returning false for that argv.
- **S3** `test/worktree/manage.test.ts` with the fake herdr. A new workspace gets a tab labelled `serve` after the controller start, `tab create` includes `--no-focus`, and `pane run` is the quoted `serve --foreground <root>` argv and does not start with `exec`. A reused workspace that already has a `serve` tab at that cwd does not `pane run` it (`typed` length stays 0) and the result is still `{ url, port }`. A reused workspace with no serve tab opens one. A controller-start failure that still has a workspace ref still opens the serve tab. The original root pane's `typed` length stays 0. `test/mux/herdr.test.ts`: assert `findTab` is a function, then hit label `serve` plus cwd with no agent, miss a different cwd or label, scope `tab list` to the workspace, and do not `pane run`. The failure is `findTab` being missing and `startWork` opening no serve tab. `test/queue/session.test.ts`: the merge-queue workspace gets no serve tab and the original pane's `typed` length stays 0. This guard may already pass because `ensureQueueSession` does not open a serve tab. Record that pass. Do not invert it and do not edit `src/queue/session.ts`.
- **S4** Manage tests: the result always has `serve`. The port equals `assignPorts` for `maestro`. An existing serve tab returns `{ url, port }`, not a reason. `test/cli/cli.test.ts`: a new test runs `maestro start <branch> --prompt ... --mux none` and expects `serve: { reason: "no-mux" }` on the printed JSON (today `serve` is missing). Add `assert.match(USAGE, /--foreground/)` in a new test. Do not replace the serve usage line with a full `USAGE` snapshot. Leave the existing start JSON tests green.
- **S5** `test/config/schema.test.ts`: omitted `serve_tab` loads as `true` (today the property is absent) and `serve_tab: false` loads (today the strict schema rejects the key). `test/config/merge.test.ts`: local `serve_tab: false` overrides a committed `true`, and local `true` overrides a committed `false`, the same way `multiplexer` is overridden. `test/config/load.test.ts`: `loadConfig(repoWith(BASE))` yields `serve_tab === true`, and `loadConfig(repoWith(BASE, "serve_tab: false\n"))` yields `false`. Also assert a committed `serve_tab: false` overridden by local `serve_tab: true`. These fail because `loadConfig` builds `Config` field by field and never copies `serve_tab` (`cfg.serve_tab` is `undefined`), which is the right reason. Manage tests: `serve_tab: false` yields `{ reason: "disabled" }` and no tab; mux `none` yields `no-mux` and a successful controller fallback; a mux with a workspace and no `openTab` yields `no-open-tab`. `lookup-failed`, `open-failed`, and `ports` keep the controller result and write one stderr line.
- **S6** Manage: a clean remove stops the server (record gone, owned pid signalled) before `closeWorktree`. A dirty tree throws with the server still recorded and the workspace still open. The dirty refusal may already throw before any stop; the clean-remove ordering assertion is the one that must fail.
- **S7** `test/temp-space.test.ts`: keep `isRunServeChild(command("serve", root), run) === false` for `["node", "main.ts", "serve", root, "28123"]`. Add a positive case for `["node", "main.ts", "serve", "--foreground", root]` with no port, plus `parsePsServeLine` and `isStaleRunServeChild` for that argv (root at `argv[4]`). Those assertions fail until Task 2. Do not change `test/global-setup.ts` here.
- **S8** `test/feature/start.test.ts`: with a live foreground record, `serve()` on the feature-start path returns `started: false` (one server). Do not stub `startDeps.serve` in this test and do not change the production call. There is no automated documentation assertion; Tasks 5 and 6 cover the docs half of S8.

### Task 2. Implement foreground serve, process identity, and the test reaper

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/serve/lifecycle.ts, src/cli/args.ts, src/cli/main.ts, test/global-setup.ts
**Covers:** S1, S2, S4, S7, S8

Add `serveForeground(ctx, o: { cwd: string; root?: string; out?: { write(chunk: string): unknown } }): Promise<void>` beside `runServe`. It uses the same lock (`recordPath + '.lock'`, `wx`, steal when mtime is older than 10s), the same record shape, the same `assignPorts(..., { services: ['maestro'] })` port, and the same `GET /__maestro` health check. It listens in-process with `createDocsServer` on `127.0.0.1`, writes the record with its own pid and `readBuildStamp()`, and releases the lock after that write or after it decides to adopt, before it waits. Do not change `serve()`'s signature or return. Do not edit `healthyProxy`, `serveProxy`, or `findProxy`. Do not teach `runServe` to write the record.

Exactly one layer writes the URL. `serveForeground` writes the URL line, `stopped`, and `adopted server exited` through `o.out`, which defaults to `process.stdout`. Each line is plain text, not JSON. The CLI branch only awaits `serveForeground` and does not write those lines. Tests that need the text pass an injected writer, or read the spawned child's stdout, which is that default writer. The port is not on the argv.

Under the lock, a healthy record (same root, same build when the stamp is defined, health reports that root and pid) is adopted: write the URL through `out`, drop the lock, and wait while that pid lives. Do not listen. On SIGTERM, SIGHUP, or SIGINT, SIGTERM an owned pid (`ownsProcess`), unlink the record only when it still names that pid, and exit 0. If the adopted pid dies with no signal and a record now names a different pid, write `adopted server exited` through `out` and exit 0 without deleting that record. There is no re-adopt loop.

`--foreground` is worktree-only. The main checkout throws `UsageError` (`maestro serve runs in a worktree, not the main checkout`). Combining `--foreground` with `--stop`, `--proxy`, `--slug`, `--json`, or more than one positional is a `UsageError`. A bare `maestro serve --foreground` inside a worktree uses that worktree's toplevel; the tab passes the realpath root.

Extend `ownsProcess` and `matchesPsServe` so `/proc/<pid>/cmdline` matches `argv[2] === "serve" && argv[3] === "--foreground" && argv[4] === record.root` with `argv[1]` still `src|dist/cli/main.(ts|js)`, and `ps` matches `serve --foreground <root>` with no following port. Keep today's `_serve|_proxy` root-then-port pattern. On a build mismatch, `serve()`'s existing `stopStale` must be able to SIGTERM this process; the handler writes `stopped` through `out` and exits, unlinking the record only when it still names its pid.

In `src/cli/args.ts`, add `--foreground` to the serve options and to the usage line: `maestro serve [--stop] [--json] | [--proxy [<service|url>] --slug <slug> [--json]] | --foreground [<root>]`. In `src/cli/main.ts`, the `serve --foreground` branch only awaits `serveForeground`. It does not write the URL, `stopped`, or `adopted server exited`. The `start` case already prints the whole `startWork` value; do not add a flag there. Do not read `process.env` or `MAESTRO_PORT` in this path.

In `test/global-setup.ts`, teach `isRunServeChild`, `isStaleRunServeChild`, `parsePsServeLine`, and `serveChildrenForRoot` the foreground argv (`argv[2] === "serve"`, `argv[3] === "--foreground"`, root at `argv[4]`, no port). `serve <root> <port>` stays a non-match. Make the Task 1 lifecycle, CLI usage, feature-start reuse, and temp-space assertions pass. Leave proxy tests green.

### Task 3. Add the serve_tab switch and findTab

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/config/schema.ts, src/config/merge.ts, src/config/load.ts, src/mux/mux.ts, src/mux/herdr.ts, test/routing/routing.test.ts, test/routing/pick.test.ts
**Covers:** S3, S5

On `ConfigSchema`, add `serve_tab: z.boolean(BOOL_MSG).default(true)` immediately after `multiplexer`. On `LocalConfigSchema`, add `serve_tab: z.boolean(BOOL_MSG).optional()` in the same place, with no default. In `mergeConfig`, copy it next to the multiplexer scalar: `if (local.serve_tab !== undefined) merged.serve_tab = local.serve_tab`. An absent key means on. Do not add an `open` key. Do not edit `.maestro/config.yml`.

`Config` in `src/config/schema.ts` is hand-written, and `loadConfig` builds `cfg` field by field. The schema default never reaches `ctx.cfg` until both of these exist. Add `serve_tab: boolean` to the `Config` type, beside `multiplexer`. In `loadConfig`, copy `serve_tab: final.serve_tab` in the `cfg` literal, next to `multiplexer: final.multiplexer`. Make the Task 1 schema, merge, and `test/config/load.test.ts` assertions pass.

`tsc` includes only `src/**/*.ts`, so test files are not typechecked, but two helpers return a `Config` object literal and must grow the required field in this task: `cfg()` in `test/routing/routing.test.ts` and `cfg()` in `test/routing/pick.test.ts`. Add `serve_tab: true` beside `multiplexer: "none"`. Leave `test/configure/check.test.ts`: its object is `as unknown as Config` and does not read `serve_tab`. YAML strings that mention `multiplexer:` and the `Diagnostics` fixtures in `test/bugreport/` are not `Config` literals.

Add optional `findTab?(o: { cwd: string; label: string; workspace?: unknown }): Promise<unknown | undefined>` on `Multiplexer`, next to `findController`. Herdr lists tabs with `tab list --workspace <id>` when the ref is a workspace ref. Real herdr returns `result.tabs` entries with `tab_id`, `label`, `workspace_id`, and `number`. Keep labels equal to the requested label. Then list panes. Real herdr returns `result.panes` entries with `pane_id`, `tab_id`, `workspace_id`, `cwd`, `foreground_cwd`, `agent`, and `terminal_id`. Match pane `cwd` to the worktree path by string or by realpath. Do not match `foreground_cwd`. It does not require an agent. The fake's `tabJSON` and `paneJSON` already use these names; confirm that before treating the herdr tests as green, and do not edit the fake unless a required field is missing. Return a pane ref of the same shape `findController` returns, or `undefined`. A `MuxUnavailable` propagates. A herdr call error propagates too; do not turn it into `undefined` the way `findController` does. `findController` stays as it is. cmux and `none` do not grow `findTab` or `openTab`. Make the schema, merge, load, and herdr `findTab` tests pass.

### Task 4. Open the serve tab from start_work and stop it on remove

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 2, 3
**Files:** src/worktree/manage.ts, src/mcp/tools.ts
**Covers:** S3, S4, S5, S6

In `startWork`, after the controller attempt, on both the `"started"` path and the printed-command fallback, whenever the workspace ref is non-null, open the serve tab before returning. Move today's early `return` on the `startController` success path to after that step. The tab label is `serve`. Build the command as `[...ctx.self, "serve", "--foreground", root]` (realpath toplevel), each word through `shQuote`, joined with spaces, with no `exec`, the same way `featureSignoffOpen` builds its `openTab` command. `openTab` already passes `--no-focus`. Herdr's `openTab` ignores `env` (it forwards only cwd, label, command, and workspace). Do not wire env through herdr, and do not change `src/mux/herdr.ts` to honor it. The foreground process assigns its own port; the URL in the result is computed in `startWork`. The `Multiplexer` type still requires `env` on the call, so pass the map `startWork` already builds, and do not depend on that map reaching the pane.

When `created === true`, open the tab and do not look up. Otherwise call `findTab({ cwd, label: "serve", workspace })`. A hit does nothing to that pane: no `openTab`, no `pane run`. A miss opens the tab. Never type into an existing pane.

The result always includes `serve: { url: string; port: number } | { reason: "disabled" | "not-a-worktree" | "no-mux" | "no-open-tab" | "lookup-failed" | "open-failed" | "ports" }`. An existing serve tab is `{ url, port }`, not a reason. The URL is `http://127.0.0.1:<port>` from `assignPorts(ctx, { path, branch, services: ['maestro'] })`. Do not wait on `/__maestro`. Call `assignPorts` only when the result will be `{ url, port }` or when assignment itself fails (`ports`). Reasons: `disabled` when `serve_tab` is false; `not-a-worktree` when `realpath(path) === realpath(mainCheckout)`; `no-mux` when the mux is `none`, has no worktree capability, or the workspace ref is null (cmux lands here); `no-open-tab` when the ref is non-null and the mux has no `openTab`; `lookup-failed` when `findTab` throws `MuxUnavailable` (do not open a tab on that uncertainty); `open-failed` when `openTab` throws; `ports` when `assignPorts` throws. `lookup-failed`, `open-failed`, and `ports` write one stderr line shaped like the controller-start failure (`maestro: could not ...`). The controller result is unchanged and `start_work` still succeeds. `maestro start` already JSON-prints the whole return.

In `removeNamedWorktree`, call `stopServe(ctx, { branch })` after the dirty check passes and before `git worktree remove`. A dirty refusal throws first and leaves the server running. `closeWorktree` stays last. The second `stopServe` from `finishFeature` stays idempotent. Do not edit `src/queue/session.ts`; the merge-queue guard from Task 1 stays green because this helper is not called there and it refuses the main checkout.

In `src/mcp/tools.ts`, description text only: `start_work` mentions the `serve` field, and `remove_worktree` mentions stopping the server before the workspace closes. Make the manage, queue, and `--mux none` CLI JSON tests pass.

### Task 5. Document the serve tab in setup

**Role:** tech-writer
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 3, 4
**Files:** docs/setup.md
**Covers:** S8

This role writes only under `docs/`. Update the start section and the feature-workflow serve paragraph. Document one shared server, the `serve` result field (`{ url, port }` or a reason), `serve_tab` defaulting on, the skip reasons, reopen leaving an existing serve tab untouched, and the usage line where `maestro serve --foreground` is the tab command. `feature start` still starts or reuses that one server. Say what the pane shows after a build-stamp restart: the URL, then `stopped`, then a shell prompt, while a detached server keeps the port, and the next reopen does not type into that pane. Review the page against AC8.

### Task 6. Document the serve result in the start skill

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 2, 3, 4
**Files:** plugin/skills/start/SKILL.md
**Covers:** S8

`tech-writer` cannot write outside `docs/` (`docs_paths` is `docs/**`). Update `plugin/skills/start/SKILL.md` so that, after `start_work` / `maestro start`, the user is told the serve URL or the skip reason. Do not tell them to start a second server. Leave the controller-start and manual-command instructions in place. Review the skill against AC8.

### Task 7. Verify the integrated automated suite

**Role:** qa
**Tier:** pool
**Wave:** 5
**Depends on:** 1, 2, 3, 4, 5, 6
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Run the Task 1 files with `npm run test:file -- <files>` and the full suite once with `npm run test:quiet`. Read the totals and failures. Confirm the fake herdr is the mux in the manage, herdr, and queue tests, and that its `tabJSON` / `paneJSON` still match the verified herdr shapes in Global constraints (`cwd`, not `foreground_cwd`). Confirm foreground children are reaped, no test calls a real model CLI or herdr, production code outside `src/config/` and `src/runner/` does not read `process.env`, `serve()`'s signature and return are unchanged, and the proxy regions are untouched. Report any failure to the controller for the owning task to fix, without weakening assertions. S9–S13 are not this task. The controller runs live sign-off with the QA plan command in Global constraints. No seed script or account file is part of this plan.

### Task 8. Keep foreground signal handlers installed through cleanup

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** 2
**Files:** src/serve/lifecycle.ts, test/serve/lifecycle.test.ts
**Covers:** S1, S2

Live sign-off: herdr `tab close` sends SIGHUP three times in quick succession. `serveForeground` cleanup removed its SIGTERM, SIGHUP, and SIGINT listeners before the record was unlinked, so a repeat SIGHUP hit the default disposition and killed the process. Two of three live closes left the serve record. An adopted server could survive.

Keep the three listeners installed for the whole wait. Do not `process.off` or `removeListener` them in cleanup. A repeat signal is a no-op through the `stopping` flag: the first signal unlinks the record (only when it still names the owned or adopted pid), writes `stopped`, and exits 0; later signals return immediately and do not throw. Cleanup output writes tolerate a closed TTY (`EPIPE` or a throw from `out.write`). A closed stdout must not escape the handler before the record is removed.

In `test/serve/lifecycle.test.ts`, send three rapid SIGHUPs to the owning foreground child and to the adopted waiter. Both exit 0, the record is gone, stdout contains `stopped`, and the adopted pid is no longer alive. Do not weaken the single-signal cases. `serve()`'s signature and return stay unchanged. Do not edit `runServe`, `healthyProxy`, `serveProxy`, or `findProxy`.

After the automated tests pass, the controller re-checks live S11 on the existing QA worktree: 5 of 5 serve-tab closes leave no record, and an adopted detached server is stopped. No new seed script.
