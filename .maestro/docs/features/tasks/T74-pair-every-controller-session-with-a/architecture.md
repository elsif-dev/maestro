# Architecture: pair every controller session with a `maestro serve` tab
**Status:** Approved
**Feature:** T74 Pair every controller session with a `maestro serve` tab (#74)
**PRD:** @4b5db73057121e05746dcd1c40caa23198e6ab9f
**User-visible:** yes — a worktree controller workspace gains an unfocused `serve` tab running `maestro serve`, and `start_work` / `maestro start` report that server's URL and port or why the tab was skipped.

For sign-off: use a herdr session with `serve_tab` left at its default (on). No accounts. Seed is `maestro start <branch> --prompt "..."` from a herdr checkout: it creates the worktree and opens the workspace. The URL is `http://127.0.0.1:${MAESTRO_PORT}` from the worktree `.env.worktree` (`maestro` service) and from the `serve` field of the start result. Flags: `serve_tab: false` in `.maestro/config.local.yml` for the disabled scenario (leave the committed config alone); `--mux none` for no multiplexer. Stubs: none for the live tab; automated tests use the fake herdr. Reset: `remove_worktree` stops the server and closes the workspace; closing the serve tab is assumed to SIGHUP the foreground process and stop the server; `maestro serve --stop` stops the server and leaves the tab. Reach an existing serve tab with `maestro start <branch> --reopen` while that tab is still open (its pane is not typed into). Reach a reused workspace with no serve tab by closing the serve tab, then `maestro start <branch> --reopen`. The build-stamp replacement (the pane shows the URL, then `stopped`, then a shell prompt, while a detached server keeps the port) is automated only: it needs a second build stamp.

## Decisions

### The foreground server shares `serve()`'s lock, record, and port
`serve(ctx, o: { cwd: string; waitMs?: number; build?: string }): Promise<{ url: string; port: number; pid: number; started: boolean }>` stays the single source of truth, together with `.maestro/runs/serve/<branch>.json` (`recordPath`). Its signature and return shape do not change. In-flight #66 (`feat/open-doc-for-approval`) calls `serve()` from `open_page` and only touches the proxy parts of `src/serve/lifecycle.ts` (`healthyProxy`, `serveProxy`, and a `findProxy` it adds). This task does not edit those regions and does not add the `open` config key #66 adds beside `serve_tab`.

`maestro serve --foreground` is a new entry, `serveForeground`, beside `runServe`. It uses the same lock file (`recordPath + '.lock'`, `wx`, steal when mtime is older than 10s), the same record shape `{ port, pid, started_at, root, build? }`, the same `assignPorts(..., { services: ['maestro'] })` port, and the same health check (`GET /__maestro` returns `{ ok, root, pid }` from `src/serve/server.ts`). It listens in-process with `createDocsServer` on `127.0.0.1`, writes the record with its own pid and `readBuildStamp()`, and releases the lock after that write (or after it decides to adopt) and before it waits. `serve()` is therefore not blocked for the life of the tab. `runServe` stays the detached `_serve` entry: SIGTERM only, no record.

`--foreground` is worktree-only. In the main checkout it throws `UsageError` (`maestro serve runs in a worktree, not the main checkout`), the same class of refusal `serveProxy` already makes. `serve()` itself keeps allowing the main checkout (its own record, `freePort()` or `cfg.services.maestro`). `--foreground` combined with `--stop`, `--proxy`, `--slug`, `--json`, or more than one positional is a `UsageError`. The tab always passes the realpath root; a bare `maestro serve --foreground` from inside a worktree uses that worktree's toplevel. Stdout is one plain URL line, not JSON.

Rejected: a second record or lock for the tab, or changing `serve()`'s return. #66 and `feature_start` already depend on that return, and a second record would make `open_page` and the tab disagree about which process owns the worktree.

### A healthy recorded server is adopted
Under the lock, a record is healthy when `healthy()` already says so: same `root`, same `build` when `readBuildStamp()` is defined, and `GET /__maestro` reports that root and that pid. The foreground process then does not listen. It prints the URL, drops the lock, and waits while that pid lives.

On SIGTERM, SIGHUP, or SIGINT while the adopted pid is alive, it SIGTERMs that pid when `ownsProcess` matches, unlinks the record only when the file still names that pid, and exits 0. If the adopted pid dies with no signal delivered to the waiter, and a record now names a different pid, the waiter does not delete that record: it prints `adopted server exited` and exits 0. There is no re-adopt loop. If the record is gone or still names the dead pid, it unlinks only that pid's record, prints the same line, and exits 0.

Rejected: always binding a second listener, ignoring tab close for an adopted server, or refusing to open the tab when a detached server already exists. `open_page` and `feature_start` already start that detached server; the tab has to attach to it.

### Process identity includes `serve --foreground <root>`
The tab command is `[...ctx.self, "serve", "--foreground", root]` with `root` the realpath toplevel (`ctx.self` is `[process.execPath, MAIN_FILE]`). The port is not on the argv; it comes from `assignPorts`. `ownsProcess` and `matchesPsServe` recognise that shape so `stopServe` and a build-stamp restart can stop the tab's process:

- `/proc/<pid>/cmdline`: `argv[2] === "serve" && argv[3] === "--foreground" && argv[4] === record.root`, and `argv[1]` still matches `src|dist/cli/main.(ts|js)`.
- `ps` / `matchesPsServe`: the same `serve --foreground <root>` with no following port. Today's pattern (`_serve|_proxy`, then root, then a port) stays for the detached children.

A cwd check alone is not identity. `stopServe` unlinks the record even when `ownsProcess` is false, so a foreground process it cannot recognise would be left listening with no record, and the next `serve()` could fail to bind the same port.

Rejected: identifying the server by the pane's cwd. `stopServe` and the test reaper see a process, not a pane, and the detached `_serve` child is already identified by argv.

### A build-stamp restart leaves the serve pane up on `stopped`
`healthy()` returns false when `record.build !== build` (`readBuildStamp()` from #71). `serve()` then `stopStale`s that pid, and `ownsProcess` must match the foreground argv so the SIGTERM lands. The foreground handler prints `stopped` and exits. It unlinks the record only when the file still names its pid. `serve()` writes the replacement record only after the new detached `_serve` is healthy, and `stopStale` waits until the old process is gone before that spawn, so the unlink removes the old record and not the replacement. The handler cannot tell a build-stamp SIGTERM from `remove_worktree`'s SIGTERM.

The tab command is not prefixed with `exec`. The herdr probe (`docs/research/2026-10-19-herdr-adapter-probe.md` §5) shows that `pane run` of `exec ...` closes the pane when that process exits. `openTab` already uses `pane run` without `exec`. After SIGTERM the pane stays and shows the startup URL line, then `stopped`, then the login shell's prompt. The replacement is a detached `_serve` on the same assigned port. Closing the now-idle tab does not signal that replacement. The next `start_work --reopen` still sees the label+cwd tab and does not type into it, so it does not respawn a foreground process. That is the #44 / #57 rule applied to this pane. Recovery is to close the idle tab and reopen: the new tab adopts the detached server. `remove_worktree` is the case where the workspace goes away instead of the pane remaining.

Rejected: re-running a command in the existing pane after the process exits, and prefixing the tab command with `exec`. The first types into a pane #44 and #57 leave alone; the second closes the pane and hides the `stopped` line.

### The serve tab opens after the controller, and only when that workspace has no serve tab
The open happens in `startWork` (`src/worktree/manage.ts`), after the controller attempt finishes, on both the `"started"` path and the printed-command fallback, whenever the workspace ref is non-null. Today's success path returns before any later step (the `return` at the `startController` try); that return moves to after the serve-tab step. A fallback workspace is still the controller's workspace and still gets the server tab.

The tab label is `serve`. `openTab` already passes `--no-focus` (`tab create --workspace --label --cwd --no-focus`, then `pane run`). The command string is the argv above, each word through `shQuote`, joined with spaces, with no `exec`. The caller builds that string the way `featureSignoffOpen` builds its `openTab` command. The env map is the port env `startWork` already builds for the controller; the foreground process assigns its own port and does not read `MAESTRO_PORT` to choose it.

Open rules, using the herdr workspace ref's `created` flag (`already_open === false` on `worktree open`):

- `created === true`: open the tab. Do not look up. A workspace herdr just created has no serve tab.
- Otherwise (`created === false`, or `created` missing): `findTab({ cwd, label: "serve", workspace })`. A hit means do nothing to that pane: no `openTab`, no `pane run`. A miss means `openTab`.

`findTab` is a new optional method on `Multiplexer`, next to `findController`:

```ts
findTab?(o: { cwd: string; label: string; workspace?: unknown }): Promise<unknown | undefined>;
```

Herdr lists tabs with `tab list --workspace <id>` when the ref is a workspace ref (without `--workspace`, `tab list` is global; probe §6), keeps labels equal to `serve`, then keeps panes of those tabs whose `cwd` equals the worktree path by string or by realpath. It does not require an agent. `findController` stays as it is: label + cwd + a non-empty agent, which a shell serve tab does not have. cmux and `none` do not grow `findTab` or `openTab`.

`startController` on a reused herdr workspace already opens a new controller tab and leaves the original pane's `typed` length at 0 (`test/mux/herdr.test.ts`). This task follows that behavior. Issue #44 and #57 were not re-fetched (the tracker token cannot read them); the rule used here is the one those tests encode plus acceptance criterion 3: never type into an existing pane, and on reuse open a serve tab only when `findTab` misses.

Rejected: opening the tab only when `controller === "started"`. The manual-command fallback still has a workspace, and the server belongs to that workspace. Also rejected: reusing `findController` (a shell tab has no agent, so the lookup would miss and a second tab would open), typing a command into the existing serve pane, opening another `serve` tab whenever the workspace is reused, and treating a tab label of `merge-queue` as a special case (the main-checkout cwd check below is enough).

### `start_work` reports the assigned URL without waiting for health
`assignPorts(ctx, { path, branch, services: ['maestro'] })` is the synchronous source of the URL and port. The URL is `http://127.0.0.1:<port>`, the same port `serve()` will bind. `start_work` does not wait on `/__maestro`. The controller start is already submit-and-return; `feature_start`'s later `serve()` is the health wait (default 5s). `withPorts` only assigns configured services plus the requested `services` list, and `maestro` is not in this repo's `services`, so the tab path calls `assignPorts` itself. That rewrites `.env.worktree` with `MAESTRO_PORT`, which `serve()` already does. The start result's `ports` map and the "No ports assigned" hint stay about configured services.

The field is always present:

```ts
serve:
  | { url: string; port: number }
  | { reason: "disabled" | "not-a-worktree" | "no-mux" | "no-open-tab" | "lookup-failed" | "open-failed" | "ports" }
```

An existing serve tab is not a skip: the result is still `{ url, port }`. Reasons:

- `disabled` — `serve_tab` is false.
- `not-a-worktree` — `realpath(path) === realpath(mainCheckout)`. `start_work`'s path is a named worktree, so this is the helper's guard, not the normal start path.
- `no-mux` — mux `none`, no worktree capability, or the workspace ref is null (open failed or was skipped). cmux lands here: its capabilities are `agent` and `notify` only, so `openWorktree` is not called.
- `no-open-tab` — the workspace ref is non-null and the mux has no `openTab`.
- `lookup-failed` — `findTab` throws `MuxUnavailable`. Do not open a tab on that uncertainty. `findController` treats a herdr call error as "missing" and then creates; this lookup does not, because a duplicate serve tab is worse than a skip.
- `open-failed` — `openTab` throws.
- `ports` — `assignPorts` throws (full block, conflict exhausted, invalid name).

Skipped paths other than `ports` do not call `assignPorts` just for the tab. `ports` is the assignment failure itself. `lookup-failed`, `open-failed`, and `ports` write one stderr line, the same shape as the controller-start failure line (`maestro: could not ...`). The controller result is unchanged and `start_work` still succeeds. `maestro start` already JSON-prints the whole `startWork` return, so the field shows up with no extra CLI shaping. The MCP `start_work` description mentions `serve`.

Rejected: blocking `start_work` until `GET /__maestro` succeeds. A slow or failed listen would stall the controller start, and the URL is already determined by the port assignment.

### `serve_tab` defaults on, beside `multiplexer`
`ConfigSchema` gains `serve_tab: z.boolean(BOOL_MSG).default(true)` immediately after `multiplexer`. `LocalConfigSchema` gains `serve_tab: z.boolean(BOOL_MSG).optional()` in the same place, with no default, because the local overlay is strict and a `config.local.yml` key has to be declared. `mergeConfig` copies it next to the multiplexer scalar: `if (local.serve_tab !== undefined) merged.serve_tab = local.serve_tab`. An absent key means on. This task does not add #66's top-level `open` boolean; that branch will insert it beside `serve_tab`, so `schema.ts` and `merge.ts` expect a trivial conflict. Do not edit `.maestro/config.yml` (this repo has `multiplexer: herdr`, no `services.maestro`, and no `serve_tab`).

Rejected: nesting the switch under `services:` or `workflow:`, using an environment variable, or treating "is `services.maestro` configured" as the switch. The tab is a workspace behavior, not a port default, and the main checkout's fixed `services.maestro` port is a different question (`serve()` already has that path).

### The tab is only for worktrees
The helper refuses when `realpath(path) === realpath(ctx.cfg.mainCheckout)`, reason `not-a-worktree`. The merge-queue workspace is that case: `ensureQueueSession` opens a workspace with `cwd: ctx.cfg.mainCheckout` and label `merge-queue`, and it does not call the helper. `src/queue/session.ts` stays unchanged. cmux and `none` stay unchanged; they skip because `openTab` or the workspace ref is absent.

Rejected: opening a serve tab in the main checkout or in the merge-queue workspace, and a special case on the label `merge-queue`. The cwd check covers both, including a future caller that reuses the helper.

### `remove_worktree` stops the server before it deletes the checkout
`removeNamedWorktree` today checks dirty state, runs `git worktree remove`, releases ports, deletes mux state, deletes the branch, releases the issue, and calls `closeWorktree` last. The comment at that call is load-bearing: closing the caller's workspace ends the caller. The new step is `stopServe(ctx, { branch })` after the dirty check passes and before `git worktree remove`. A dirty refusal throws first and leaves the server running. `closeWorktree` stays last and still closes the serve tab by closing the workspace.

`finishFeature` already calls `stopServe` before `removeNamedWorktree`. The second `stopServe` is idempotent: the record is already gone, `stopped` is false, and the workspace close still runs.

Rejected: stopping only inside `finishFeature` (a direct `remove_worktree` would leave the server up), calling `closeWorktree` before `stopServe` (close can end the caller before the stop), and stopping only immediately before close (the checkout would already be gone out from under the listener).

### `feature_start` keeps calling `serve()`
`startFeature` calls `startDeps.serve(ctx, { cwd: path })` after `startWork` on the new-worktree path, and the same call alone on the existing-worktree path (`controller: "existing"`). Both stay. The shared lock is the reconciliation: if the foreground server holds the lock and becomes healthy first, `serve()` waits and returns `started: false`; if `serve()` wins the lock, it starts a detached `_serve` and the foreground command adopts it. `feature_start` already turns a serve failure into `warning` and `url: null`. `src/feature/start.ts` and `src/feature/finish.ts` do not change. The existing-worktree path still does not open a tab; `maestro start <branch> --reopen` does, and that tab adopts the server `feature_start` already recorded.

Rejected: removing the `serve()` call from `feature_start`. The existing-worktree path, a mux-less start, and the serve-failure warning all depend on it, and the tab is not a substitute for those.

## Reuse

- `serve()`, `recordPath`, the `wx` lock, `healthy()`, `stopServe` / `stopRecorded` / `stopStale`, `assignPorts` for the `maestro` service, and `createDocsServer` plus `GET /__maestro`. The foreground path is another caller of that protocol, not a second server stack.
- `openTab` (`--no-focus` then `pane run`) and `shQuote`. The new command is built the way `featureSignoffOpen` builds its signoff command.
- Herdr `openWorktree`'s `created` flag (`already_open === false`) decides "new workspace" versus "look up".
- `findController`'s tab-list-then-pane-cwd shape, without its agent requirement.
- The fake herdr already implements `tab list` (optional `--workspace`), `tab create`, and `pane run` into `typed[]`. It does not need a new verb. Production `openTab` always passes `--no-focus`; the fake's `tab create` does not require that flag.
- `startFeature`'s `serve()` call and `finishFeature`'s `stopServe`-then-remove order.

`src/dispatch/launch.ts` (`openWorktree` already returns a null ref and keeps the git worktree when open fails), `src/queue/session.ts`, `src/serve/server.ts`, `src/mux/cmux.ts`, and `src/mux/none.ts` stay as they are.

## Interfaces

`serve()` is unchanged. New:

```ts
export async function serveForeground(ctx: Ctx, o: { cwd: string; root?: string }): Promise<void>;
```

It resolves the worktree root (`o.root` when the tab passes it, otherwise the cwd toplevel), refuses the main checkout, then either adopts or listens until a signal. CLI:

```
maestro serve [--stop] [--json] | [--proxy [<service|url>] --slug <slug> [--json]] | --foreground [<root>]
```

`maestro start` / MCP `start_work` return the existing fields plus `serve` as specified above. `remove_worktree`'s return shape is unchanged; it stops the server as a side effect. MCP description text for `start_work` and `remove_worktree` mentions the tab and the stop.

```ts
findTab?(o: { cwd: string; label: string; workspace?: unknown }): Promise<unknown | undefined>;
```

Herdr resolves a pane ref of the same shape `findController` returns, or `undefined`. A `MuxUnavailable` from the server propagates. A herdr call error on this lookup propagates to the caller as a failed lookup (`lookup-failed`), rather than becoming `undefined`.

Config: committed `serve_tab` boolean, default true; local overlay optional boolean, copied when present.

Invariants: one serve record per branch; one listener per worktree; the lock serializes `serve()` and `--foreground`; a build mismatch is unhealthy; proxy records stay a separate file and are not owned by this tab; no migration; `closeWorktree` stays last in `removeNamedWorktree`.

## Data flow

1. `start_work` creates or reopens the named worktree and opens the mux workspace (`openWorktree`). The ref is null when the mux has no worktree support or the open fails; the git worktree still exists.
2. It starts the controller when `startController` exists (`"started"`), or writes the prompt file and returns a command. It does not return yet.
3. The serve-tab helper applies the guards (`disabled`, `not-a-worktree`, `no-mux`, `no-open-tab`). On a new workspace it opens the tab. On a reused workspace it `findTab`s by label `serve` and cwd. A hit leaves the pane alone. A miss opens the tab. `assignPorts` for `maestro` runs only when the result will be `{ url, port }` or when assignment itself fails (`ports`).
4. The tab's shell runs `maestro serve --foreground <root>`. That process takes the serve lock. A healthy record is adopted. Otherwise it stops a stale owned pid, listens on the assigned port, writes the record with its pid and build stamp, releases the lock, prints the URL, and waits.
5. `feature_start`, after `startWork`, calls `serve()` on the worktree. The lock makes that call reuse the foreground server or win the race and be adopted. `open_page` (#66) will call the same `serve()` and reuse the same record. Neither call site changes in this task (`open_page` is the other branch).
6. `remove_worktree` refuses a dirty tree, then `stopServe` (SIGTERM when `ownsProcess` matches, always unlink the record), then the git remove and the rest of today's cleanup, then `closeWorktree`.
7. Closing the serve tab is assumed to deliver SIGHUP to the foreground process (see Risks). The handler stops an owned server or the adopted pid and removes the record only when it still names that pid.

## Failure handling

- **No multiplexer, or no workspace ref.** `serve.reason` is `no-mux`. `start_work` still returns the controller field. No tab, no extra port assignment.
- **Mux with a workspace but no `openTab`.** `no-open-tab`. Same: start succeeds, no tab.
- **`findTab` cannot reach the mux.** `lookup-failed`, one stderr line, no second tab.
- **`openTab` fails.** `open-failed`, one stderr line, start succeeds. No detached server is started to compensate; a later `serve()` (`feature_start`, `open_page`, or `maestro serve`) can still start one.
- **Port block full or `assignPorts` throws.** `ports`, one stderr line, controller start kept. No tab.
- **`serve_tab: false`.** `disabled`. No tab and no maestro port assigned for it.
- **Dirty `remove_worktree`.** The existing `UsageError` fires before `stopServe`. The server and the tab stay.
- **Foreground loses the lock race to `serve()`.** It adopts the detached pid, prints that URL, and stopping the tab stops that pid.
- **`serve()` finds a stale-build foreground record.** It SIGTERMs the foreground pid, waits until the process is gone, and starts `_serve`. The pane shows `stopped` and a shell prompt. The new record names the detached pid.
- **Adopted pid exits on its own.** The waiter prints `adopted server exited`, leaves a replacement record alone, and exits 0.
- **`feature_start` serve failure.** Unchanged: `warning` set, `url` null. The tab may still be coming up; the warning is the health wait timing out, not a second server.
- **SIGKILL of a foreground owner.** The record can outlive the process. The next `serve()` sees it unhealthy and replaces it. `stopServe` unlinks the record even when the pid is already dead.
- **Two overlapping reopens.** Both can pass `findTab` before either `openTab` returns, and herdr will then show two `serve` tabs. The lock still yields one listener; closing either tab stops it (the second waiter finds the pid already dead). Accepted; not a second design.

## Risks

- **SIGHUP on tab close is an assumption.** The herdr probe documents `pane run` and that `exec` closes the pane; it does not document the signal a tab close delivers. The handler covers SIGTERM, SIGHUP, and SIGINT. If herdr closes the pane without one of those signals, an adopted detached server stays up until `remove_worktree` or `maestro serve --stop`. `remove_worktree` always unlinks the record.
- **Pane cwd equality is an assumption.** `findTab` treats a match as string equality or realpath equality with the worktree path passed to `tab create --cwd`. If herdr reports a different cwd string that realpath does not repair, a reused workspace grows a second `serve` tab. The lock still keeps a single listener.
- **The URL can precede a successful listen.** `start_work` returns the assigned port before `pane run` has bound it. `feature_start`'s `serve()` is the recovery that waits and, if the foreground process never becomes healthy, starts the detached server itself.
- **A build-stamp restart strands an idle serve tab.** The pane remains, labelled `serve`, and the next reopen will not type into it, so the foreground command is not restarted until a person closes that tab. The detached replacement keeps serving the port. This is the #44 / #57 consequence, and it should be in `docs/setup.md` so it does not look like a stuck tab.
- **#66 will conflict on `schema.ts` and `merge.ts`.** Both add a top-level boolean next to `multiplexer`. Leave `open` for that branch. Do not edit `healthyProxy`, `serveProxy`, or the `findProxy` region #66 adds.
- **Issue text for #44 and #57 was not re-read.** The tracker token for this worktree cannot read GitHub. The behavior this HLD follows is the herdr `startController` reuse test (new tab, original pane `typed.length === 0`) plus acceptance criterion 3 and the brief.

## File-level changes

Production:

- `src/serve/lifecycle.ts` — `serveForeground`; share the lock protocol with `startDetached`; adopt and signals; extend `ownsProcess` and `matchesPsServe`. Do not edit `healthyProxy` or `serveProxy`. Do not change `serve()`'s signature or return. Do not teach `runServe` to write the record.
- `src/cli/args.ts` — `--foreground` on the serve spec and the usage line.
- `src/cli/main.ts` — `serve --foreground` branch. It awaits until the signal path exits, prints the URL line, and does not JSON-print. `UsageError` when combined with `--stop`, `--proxy`, `--slug`, `--json`, or extra positionals, and when the root is the main checkout. The `start` case already JSON-prints the whole `startWork` value; it does not need a new flag.
- `src/mux/mux.ts` — optional `findTab`.
- `src/mux/herdr.ts` — `findTab` by label and cwd, scoped to the workspace, with no agent check.
- `src/worktree/manage.ts` — open the tab from `startWork` after the controller attempt, on both return paths; `stopServe` in `removeNamedWorktree` after the dirty check and before `git worktree remove`.
- `src/config/schema.ts` — `serve_tab` on `ConfigSchema` (default true) and `LocalConfigSchema` (optional).
- `src/config/merge.ts` — copy `local.serve_tab` when it is present, next to the multiplexer copy.
- `src/mcp/tools.ts` — description text only, on `start_work` and `remove_worktree`.
- `docs/setup.md` — the start section (the tab, the `serve` result field, `serve_tab`, skip reasons, reopen versus an existing tab) and the feature-workflow serve paragraph plus the usage line (`maestro serve --foreground` is the tab command; `feature start` still starts or reuses the one server). Say what the pane shows after a build-stamp restart.
- `plugin/skills/start/SKILL.md` — tell the user the serve URL, or the skip reason. Do not tell them to start a second server.

Tests (see the strategy below; this task's implementer writes them, the HLD does not):

- `test/serve/lifecycle.test.ts`
- `test/mux/herdr.test.ts`
- `test/worktree/manage.test.ts`
- `test/config/schema.test.ts`
- `test/config/merge.test.ts`
- `test/cli/cli.test.ts`
- `test/feature/start.test.ts`
- `test/queue/session.test.ts`
- `test/global-setup.ts` — required. `isRunServeChild`, `isStaleRunServeChild`, `parsePsServeLine`, and `serveChildrenForRoot` only treat argv kind `_serve` or `_proxy` with the root at `argv[3]`. A foreground child is `serve --foreground <root>` (`argv[2] === "serve"`, `argv[3] === "--foreground"`, root at `argv[4]`). Without this, leaked foreground servers survive teardown.
- `test/temp-space.test.ts` — required. The existing assertion that `command("serve", root)` (`["node", "main.ts", "serve", root, "28123"]`) is not a serve child stays false. Add a positive case for `["node", "main.ts", "serve", "--foreground", root]` with no port.

Unchanged on purpose: `src/feature/start.ts`, `src/feature/finish.ts`, `src/dispatch/launch.ts`, `src/queue/session.ts`, `src/serve/server.ts`, `src/mux/cmux.ts`, `src/mux/none.ts`, `test/helpers/fake-herdr.ts`, `.maestro/config.yml`.

## Test strategy

Work test first. Run the files below with `npm run test:file`, then `npm run test:quiet`. Node `>=24`, no new dependencies. Spawn `maestro serve --foreground` as a child process in lifecycle tests so the signal handlers are not installed in the test runner. Acceptance criteria, in the issue's wording:

1. **`maestro serve --foreground` runs the docs server in-process on the worktree's assigned `maestro` port, writing the same serve record `serve()` uses; it removes the record and exits on SIGTERM, SIGHUP, and SIGINT. With a healthy server already recorded, it adopts it and stops it when the tab closes.** `test/serve/lifecycle.test.ts`: foreground child writes the record (pid, port, root, build stamp) and `GET /__maestro` reports that pid; each of the three signals removes the record and exits 0; a healthy pre-existing record is not replaced, the child prints the URL and does not listen; a signal while adopted SIGTERMs that pid and removes the record only when it still names that pid; if the adopted pid exits and a new record names another pid, that record is still there and stdout contains `adopted server exited`. Also assert `--foreground` in the main checkout, and `--foreground` with `--stop`, `--proxy`, `--json`, or an extra positional, are `UsageError`.

2. **`serve()` (used by `open_page` and `feature_start`) reuses the tab's server; `stopServe` and build-stamp restarts can stop it. `serve()`'s signature and return shape do not change.** Same file: while a foreground child is healthy, `serve()` returns `started: false` with that pid and port. `matchesPsServe` / `stopServe` recognise `serve --foreground <root>` and SIGTERM it. A build mismatch SIGTERMs the foreground child: its stdout has the URL and then `stopped`; the new record has a different pid, the new build, and the same port; the process exit leaves the caller able to observe that the command was not wrapped in `exec` (the HLD's pane behavior is asserted at the mux layer by the command string, not by a real herdr). Do not edit the proxy cases. Keep the existing reuse, stale-build replace, concurrent lock, stalled stop, main checkout, and wrong-pid cases.

3. **`start_work` / `maestro start` opens the `serve` tab after the controller in a newly created workspace; on a reused workspace with an existing serve tab it does nothing; it never types into an existing pane.** `test/worktree/manage.test.ts` with the fake herdr: a new workspace gets a tab labelled `serve` after the controller start, the `tab create` argv includes `--no-focus`, and the `pane run` command is the quoted `serve --foreground <root>` argv and does not start with `exec`. A reused workspace that already has a `serve` tab at that cwd does not `pane run` it (`typed` length stays 0) and the result is still `{ url, port }`. A reused workspace with no serve tab opens one. A controller-start failure that still has a workspace ref still opens the serve tab. The original root pane's `typed` length stays 0. `test/mux/herdr.test.ts`: `findTab` hits label+cwd with no agent, misses a different cwd or label, scopes to the workspace, and does not `pane run`. `test/queue/session.test.ts`: the merge-queue workspace gets no serve tab and the original pane's `typed` length stays 0.

4. **`start_work`'s result includes `serve: { url, port }` (or a reason when skipped).** The manage tests assert the field. The port equals `assignPorts` for `maestro`. An existing tab returns `{ url, port }`, not a reason. `test/cli/cli.test.ts` covers the usage line only if a test already snapshots serve usage; there is no snapshot of `serve [--stop]` today, so add a usage assertion rather than a full USAGE snapshot. The `start` JSON path needs no new assertion beyond the manage-level result: `main.ts` prints the object unchanged.

5. **The config switch (default on) disables the tab. With no multiplexer, or no `openTab` support, `start_work` skips the tab without failing.** `test/config/schema.test.ts`: omitted `serve_tab` loads as true; `false` loads. `test/config/merge.test.ts`: a local `serve_tab: false` overrides a committed true, and a local true overrides a committed false (the merge file already overrides `multiplexer` this way). Manage tests: `serve_tab: false` yields `disabled` and no tab; mux `none` yields `no-mux` and a successful controller fallback; a mux with a workspace and no `openTab` yields `no-open-tab`. `lookup-failed`, `open-failed`, and `ports` keep the controller result and write one stderr line.

6. **`remove_worktree` stops the server and closes the tab (closing the workspace).** Manage test: a clean remove `stopServe`s (record gone, owned pid signalled) before `closeWorktree`, and a dirty tree throws with the server still recorded and the workspace still open. `test/feature/start.test.ts`: a foreground record, then `serve()` from the feature-start path, returns `started: false` (one server). Do not change the `startDeps.serve` call.

7. **Tests use the fake herdr; work test first; `npm run test:quiet` is green.** The fake herdr is the mux in the manage, herdr, and queue tests. `test/global-setup.ts` and `test/temp-space.test.ts` learn the foreground argv so teardown reaps it, and the existing negative `serve <root> <port>` assertion stays false. `npm run test:quiet` is the suite gate.

8. **`docs/setup.md` and the `maestro:start` skill document it.** Review the two doc edits against the decisions above: one server, the `serve` result field, `serve_tab`, the skip reasons, reopen not typing into an existing tab, and what the pane shows after a build-stamp stop. No second-server instruction in the skill.
