# Plan: One shared Maestro MCP daemon per user, with per-caller identity

**Status:** Approved
**Task:** T295 One shared MCP server per project, hosted by the coordinator session, with a caller/session parameter (#295)
**PRD:** none — infrastructure task, no PRD
**Architecture:** .maestro/docs/features/tasks/T295-one-shared-mcp-server-per-project/architecture.md@d340045
**QA plan:** .maestro/docs/features/tasks/T295-one-shared-mcp-server-per-project/qa-plan.md @ b30688b (approved)
**UX:** none — Architecture **User-visible:** no. No sign-off sheet.

## Global constraints

- Work test first. Task 1 writes every automated scenario's failing test before any production code change (S28's own test edit is carved out to Task 12, see Task 1). Later tasks make assertions green; they do not rewrite Task 1's assertions except where explicitly carved out.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only — no `enum`, no `namespace`, no parameter properties. Relative imports end in `.ts`. Runtime dependencies stay `yaml`, `zod`, `@modelcontextprotocol/server`; dev dependencies stay `typescript`, `@types/node`. No native modules, no new package.
- Only `src/config/` and `src/runner/` read `process.env` (plus `src/runtimes/opencode-plugin/` as the existing out-of-process exception). Everything else — `src/mcp/daemon-lifecycle.ts`, `src/mcp/daemon.ts`, `src/mcp/headers-helper.ts`, `src/mcp/hook-routes.ts`, launchers, `src/session/restart.ts` — takes `env` as a parameter, already resolved by the CLI bootstrap. The daemon's port is the fixed default `47990` unless a caller's own `env` already carries `MAESTRO_MCP_URL` (set by a launcher); there is no file-based port override.
- `src/mcp/daemon-lifecycle.ts` holds `ensureMcpDaemon` (spawn, lock, health-record polling) and imports no MCP SDK — `src/cli/bin.ts`'s `maestro _mcp-headers` fast-path arm imports only `daemon-lifecycle.ts` and `headers-helper.ts`, never `src/mcp/daemon.ts` (which pulls in `@modelcontextprotocol/server`) and never `main.ts`'s import graph. `src/mcp/daemon.ts` owns the HTTP routes (`/__maestro`, `/mcp`, `/hooks/*`) and `createServer`/`createWorkerServer` wiring; its `/__maestro` health route needs no MCP SDK either, so it can exist (Task 2) before `/mcp` is added (Task 4) without daemon.ts importing the SDK any earlier than it has to.
- `ensureMcpDaemon` and `maestro _mcp-headers` take an injected `Clock` (`{now(): number; sleep(ms): Promise<void>}`, the shape already used in `src/runner/sample.ts`) so S13's ~15s cold start is advanced synthetically in tests, never a real sleep.
- Migrations in `src/store/migrations.ts` are append-only `{id, sql}` entries: never edit, reorder, remove, or reuse an existing id. Task 3 appends exactly **one** new migration adding `checkout`, `kind` (`NOT NULL DEFAULT 'worker'`), `scope`, `session_id`, and `holder` to `tokens`. `test/store/migrations.test.ts`'s `"S14 gate event schema..."` test currently assumes `"2026-11-16-feature-gate-events"` is the array's last element (`migrations.at(-1)?.id`, `migrations.at(-1)?.sql`, and `migrations.slice(0, -1)` for its predecessor list) — Task 1 retargets **all three** of those to look the migration up by id (`migrations.findIndex(m => m.id === "2026-11-16-feature-gate-events")`) and derive `sql` and the predecessor slice from that index, not from `at(-1)`/`slice(0, -1)`, before Task 3's migration exists.
- A bearer token is hashed in exactly one place: `src/inbox/tokens.ts`'s existing private hashing. Any new function that looks a token up or updates it by identity (`refreshTokenIdentity`) takes the **raw** token string and hashes it internally via that same code path — no second hash implementation anywhere else.
- Tests never call a real model CLI, a real cmux/herdr session, or a real `claude`/`codex`/`gh` binary. Every daemon/HTTP test uses in-process `fetch` against a `listen(0)` (or injected test port) instance, temp `HOME`/`XDG_STATE_HOME`, the injected `Clock`, and `test/helpers/` (`project.ts`, `tmp.ts`, `fake-bin.ts`, `git.ts`). The three manual dogfood scenarios (S17, S24, S29, Task 14) are the only exceptions, run by the controller in a real session, never dispatched as a worker run.
- Run tests with `npm run test:file -- <files>` (never bare `node --test`); the full suite is `npm run test:quiet`, run once by a `qa` run before the PR. `Tier: pool` means omit a tier override. Tasks sharing a wave are independent and file-disjoint; the controller reviews each diff with `git diff` and the reviewer role before committing, and every commit ends with this repo's `Co-Authored-By`/`Claude-Session` trailer.
- No seeding, accounts, flags, or services are needed: every scenario is internal (dispatcher/runtime behavior), none is user-facing, and the QA plan's own fixtures are temp dirs and in-process HTTP, not a running app.
- A hook route's HTTP response body carries only the actual hook result (empty 2xx, or `hookSpecificOutput`/`decision` fields) — `timeout`, `onFailure`, and `allowedEnvVars` are `hooks.json` config fields read by Claude Code to decide how to call the route, not fields the route echoes back.

## Waves

**Wave 1** — Task 1 alone (`feature check` requires exactly one task in wave 1): every automated scenario's failing test, plus the new-module stubs needed only so imports resolve. This task is large by design; the controller may dispatch several parallel `dev` workers against disjoint files within it before marking Task 1 done.

**Wave 2** — Task 2 (lifecycle generalization, `daemon-lifecycle.ts`, minimal `daemon.ts` with `/__maestro` only) and Task 3 (token persistence), in parallel, both depending only on Task 1.

**Wave 3** — Task 4 (daemon auth + multi-project `Ctx` map, no per-call cwd/scope checks yet), Task 5 (pure plumbing: optional resolver-hook parameters in `tools.ts`/`worker.ts`, removing the memoized owner cache and the `process.cwd()` fallback — no scenario goes green from this task alone), and Task 6 (`_mcp-headers` helper + `startWork` env injection), in parallel. All three depend on Task 2 and Task 3; all three are file-disjoint.

**Wave 4** — Task 7 (wires Task 5's resolver hooks into `daemon.ts`'s `/mcp` route — this is where the per-call cwd/scope scenarios actually turn green), Task 8 (claude worker `--mcp-config`), and Task 9 (`maestro mcp --restart` + `session_restart`'s replacement-pane env), in parallel, file-disjoint, each depending on the wave-2/3 tasks it actually needs.

**Wave 5** — Task 10 (drain + stale-session 404), alone — it extends `daemon.ts` again after Task 7, sequentially.

**Wave 6** — Task 11 (hook routes), alone — extends `daemon.ts` once more, after Task 10.

**Wave 7** — Task 12 (flip `plugin/.mcp.json`/`plugin/hooks/hooks.json`, carved-out `test/plugin-hooks.test.ts` edit) and Task 13 (document the stdio escape hatch and the restart behavior in `docs/setup.md`), in parallel, file-disjoint, both depending on every implementation task (7, 8, 9, 10, 11). The flip is deliberately last.

**Wave 8** — Task 14 alone: the three manual dogfood checks (S17, S24, S29), run after the flip is live.

### Task 1. Write every automated scenario's failing test

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/mcp/daemon.test.ts, test/mcp/daemon-auth.test.ts, test/mcp/headers-helper.test.ts, test/mcp/daemon-cwd.test.ts, test/mcp/daemon-hooks.test.ts, test/store/migrations.test.ts, test/runtimes/claude.test.ts, test/serve/lifecycle.test.ts, test/config/load.test.ts, test/session/restart.test.ts, src/mcp/daemon-lifecycle.ts, src/mcp/daemon.ts, src/mcp/headers-helper.ts, src/mcp/hook-routes.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S18, S19, S20, S21, S22, S23, S25, S26, S27, S28, S30, S31, S32, S33

Write the failing test for every automated scenario except the three manual ones:

- New `test/mcp/daemon.test.ts`: S1–S5 (cold start + `/__maestro` identity, port conflict, sequential reuse, concurrent-lock single-start, two-project `Ctx` isolation and mtime-reload-closes-old-store), S25–S27 (drain on SIGTERM lets an in-flight mutating call finish, a post-drain call is rejected and succeeds on retry against the replacement, a stale streamable-HTTP session id gets 404), and S33's `maestro mcp --restart` half (SIGTERM the recorded daemon, wait until that pid is gone, then `ensureMcpDaemon` — exactly one replacement is running by the time the command returns).
- New `test/mcp/daemon-auth.test.ts`: S6, S8–S12 (checkout mismatch 401, worktree/project scope, worker-tool-set-only, missing/revoked/mismatched 401, per-call fresh revocation on an open connection).
- New `test/mcp/headers-helper.test.ts`: S13–S16, S32 (bounded poll vs. the spawner's full deadline under the injected `Clock`; env-token echo + session-id refresh; plain-session mint; lease-owner key survives a new parent pid; helper-parent session id written/refreshed on every connection including a launcher-minted token).
- New `test/mcp/daemon-cwd.test.ts`: S19, S20 (the Decision 4 cwd table, controller and worker rows, exercised against the daemon).
- New `test/mcp/daemon-hooks.test.ts`: S18, S21, S22 (hook checkout mismatch rejected not downgraded, `/hooks/*` byte-equivalence to `_lease-hook`/`_inbox-pending`, two-project unauthenticated-hook isolation).
- Edit `test/store/migrations.test.ts`: S7, plus the by-id retarget of the gate-events test described in Global constraints (not itself an S-id — a prerequisite fix so Task 3 does not break an unrelated regression lock).
- Edit `test/runtimes/claude.test.ts`: S23 (HTTP `--mcp-config` entry for claude workers only; codex/grok/opencode fixtures in this same file must keep asserting stdio, unchanged).
- Edit `test/serve/lifecycle.test.ts`: S30 (a daemon-specific argv matcher, passed only into `ownsProcess`/`stopStale`, confirms a stale daemon pid is gone before the new record is written; `matchesPsServe(line, root)`'s own signature and existing `serve`/`_proxy` assertions stay exactly as they are).
- Edit `test/config/load.test.ts`: S31 (a source scan finds no new direct `process.env` read outside `src/config/`/`src/runner/`/`src/runtimes/opencode-plugin/`).
- Edit `test/session/restart.test.ts`: S33's `session_restart` half (the restarted controller's replacement pane receives fresh `MAESTRO_MCP_URL`/`MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_CHECKOUT`, asserted from the recorded `replaceController` call's `env`).

**S28 is carved out:** do not touch `test/plugin-hooks.test.ts` in this task. Task 12 both writes S28's new assertions and removes the now-superseded stdio-shape assertions in the same diff, since asserting the new `http`-type shape and the old stdio-type assertions would otherwise contradict each other. S28 still appears in this task's `Covers` because the plan schema tracks it as satisfied once *some* task writes and greens it; Task 12 is that task.

Add the four new source files as pure stubs — just enough for the imports above to resolve, no behavior (Tasks 2, 4, 6, and 11 replace these bodies in later waves; do not treat the stub signatures as load-bearing):

```ts
// src/mcp/daemon-lifecycle.ts
export function ensureMcpDaemon(/* ... */): never { throw new Error("not implemented"); }
// src/mcp/daemon.ts
export function createDaemon(/* ... */): never { throw new Error("not implemented"); }
// src/mcp/headers-helper.ts
export function runMcpHeaders(/* ... */): never { throw new Error("not implemented"); }
// src/mcp/hook-routes.ts
export function handleHookRequest(/* ... */): never { throw new Error("not implemented"); }
```

Do not edit `src/store/store.ts`, `src/store/sqlite.ts`, `src/inbox/tokens.ts`, `src/serve/lifecycle.ts`, `src/mcp/tools.ts`, `src/mcp/worker.ts`, `src/runtimes/claude.ts`, `src/dispatch/launch.ts`, `src/worktree/manage.ts`, `src/session/restart.ts`, `plugin/.mcp.json`, or `plugin/hooks/hooks.json` — tests against their *current* exports fail for the right reason against today's behavior, no stub needed since those exports already exist.

Run `npm run test:file -- test/mcp/daemon.test.ts test/mcp/daemon-auth.test.ts test/mcp/headers-helper.test.ts test/mcp/daemon-cwd.test.ts test/mcp/daemon-hooks.test.ts test/store/migrations.test.ts test/runtimes/claude.test.ts test/serve/lifecycle.test.ts test/config/load.test.ts test/session/restart.test.ts` and record the full red inventory. Expected still-green: every pre-existing assertion in the five edited files, including today's stdio `--mcp-config` fixtures for codex/grok/opencode, today's `matchesPsServe` behavior, today's `session_restart` `portEnv` assertions, and the retargeted (not removed) gate-events lookup.

### Task 2. Lifecycle generalization and daemon process/health/identity

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/serve/lifecycle.ts, src/mcp/daemon-lifecycle.ts, src/mcp/daemon.ts, src/cli/main.ts
**Covers:** S1, S2, S3, S4, S30, S31

In `src/serve/lifecycle.ts`, give `ownsProcess`/`stopStale` an **optional** `matches(argv): boolean` parameter; when omitted they keep calling `matchesPsServe` exactly as today (its own exported signature is unchanged; `serve()`/`serveProxy()` pass nothing and behave identically).

Build `src/mcp/daemon-lifecycle.ts`'s real `ensureMcpDaemon(env, clock, opts)`: a per-user state dir (`$XDG_STATE_HOME/maestro/mcp-daemon.json`, falling back to `~/.local/state/maestro/`) reusing `lifecycle.ts`'s health-record/lock shape and the split startup deadline (the spawning side owns the full `STARTUP_WAIT_MS`, ~20s, under the lock — Task 6's helper later polls with a shorter, non-cancelling bound). This module imports no MCP SDK. `ensureMcpDaemon`'s spawn uses `[...ctx.self, "_mcp-daemon", stateDir, String(port)]`, mirroring `serve()`'s `spawnArgs`, and passes a daemon-specific `matches` callback (checking for `_mcp-daemon <state-dir>` in argv) into `ownsProcess`/`stopStale`.

In `src/mcp/daemon.ts`, add just enough to make the spawned `_mcp-daemon` process answer health checks: `createDaemon(opts)` starts a bare HTTP listener with `GET /__maestro` returning `{pid, kind: "maestro-mcp-daemon"}` — no MCP SDK import yet, since `/__maestro` needs none (Task 4 adds `/mcp` and only then does this file start importing the SDK). `src/cli/main.ts` gains a `_mcp-daemon <state-dir> <port>` case, structured like the existing `_serve <root> <port>` case, calling `createDaemon`. Loud failure (never a silent rebind) when the port already answers from something that isn't this daemon. The port is the fixed default `47990`; no file-based override is read anywhere in this task.

Do not add `/mcp`, `/hooks/*`, the `Ctx` map, token checks, `maestro _mcp-headers`, or the `--restart` CLI flag (Tasks 4, 6, 9, 11) — this task is the daemon's own process lifecycle, health, and identity only.

Run `npm run test:file -- test/mcp/daemon.test.ts test/serve/lifecycle.test.ts test/config/load.test.ts`. Expected green: S1, S2, S3, S4, S30, S31. Still red: S5–S27, S33 (need Tasks 3–11).

### Task 3. Token persistence: schema, store, migration

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/store.ts, src/store/sqlite.ts, src/store/migrations.ts, src/inbox/tokens.ts, src/dispatch/launch.ts
**Covers:** S7

Append exactly one new migration (new id after the existing `tokens` table creation, e.g. `2026-11-18-tokens-checkout-kind-scope-session`): `ALTER TABLE tokens ADD COLUMN checkout TEXT; ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'worker'; ALTER TABLE tokens ADD COLUMN scope TEXT; ALTER TABLE tokens ADD COLUMN session_id TEXT; ALTER TABLE tokens ADD COLUMN holder TEXT;` (`holder` stored as JSON text). Extend `TokenRow` in `src/store/store.ts` with these five fields **all optional**, so every existing caller of `insertToken`/`findToken` still compiles unchanged. `src/store/sqlite.ts`'s `insertToken`/`findToken` read/write the new columns. Extend `mintToken`/`resolveToken` in `src/inbox/tokens.ts`: `mintToken` takes optional `checkout`, `kind`, `scope`; `resolveToken`'s return extends from `{runId, scopes}` to `{runId, scopes, checkout?, kind?, scope?, sessionId?, holder?}`, read fresh from the row on every call. Add `refreshTokenIdentity(store, rawToken, patch: {sessionId: string} | {holder: {pid: number; start: string; bootId: string}})` to `src/inbox/tokens.ts` (not `store.ts`) — it hashes `rawToken` internally with the same private hashing `mintToken`/`resolveToken` already use and writes the patch by hash, so Task 6 (the only caller) never implements its own hashing. Update `src/dispatch/launch.ts:307`'s worker `mintToken` call site to pass the run's `checkout` and `kind: "worker"`.

Do not add the `X-Maestro-Checkout` HTTP check, scope-vs-`cwd` validation, or any daemon use of this data (Tasks 4 and 7) — this task is the store/token layer only, and makes no HTTP-level scenario assertion green by itself; S6, S9, S10, and S12 are covered entirely by Tasks 4 and 7, not claimed here.

Run `npm run test:file -- test/store/migrations.test.ts`. Expected green: S7. (`daemon-auth.test.ts`'s assertions all stay red until Task 4/7 — this task does not change their state.)

### Task 4. Daemon auth and multi-project Ctx map

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** src/mcp/daemon.ts
**Covers:** S5, S6, S10, S11

Extend `src/mcp/daemon.ts` (Task 2's minimal health-only version) with the `Map<realpath(mainCheckout), Ctx>`, lazily loaded. Each project's `config.yml` mtime is re-`stat`ed per call; on a change, **close the previous `Ctx`'s store handle** before replacing the map entry with a freshly loaded one. Add the `POST /mcp` route (this is where `@modelcontextprotocol/server` first gets imported into this file): read `X-Maestro-Checkout`, load (or reuse) that project's `Ctx`/store from the map, call `resolveToken` (Task 3) against that store, return 401 before any MCP parsing on a missing token, a revoked token, or `row.checkout !== header value`. Dispatch to the controller or worker tool set based on the resolved `kind` — this is a selection by `kind`, not yet a per-call cwd/scope check (that's Task 7).

Do not add scope-vs-`cwd` validation, the per-call identity resolver, drain, or the stale-session 404 (Tasks 7, 10) — this task is the `/mcp` entry boundary (project selection, 401, tool-set-by-kind) only.

Run `npm run test:file -- test/mcp/daemon.test.ts test/mcp/daemon-auth.test.ts`. Expected green: S5, S6, S10, S11. Still red: S8, S9, S12, S19, S20 (need Task 7).

### Task 5. Resolver-hook plumbing in tools.ts and worker.ts

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** src/mcp/tools.ts, src/mcp/worker.ts, src/lease/controller-owner.ts
**Covers:** none

Pure plumbing, no scenario goes green from this task alone — Task 7 wires it in. `createServer` (`tools.ts`) currently memoizes the controller's lease-owner identity in a closure (`if (!owner) {...}; if (!owner.adopted) {...}`, around lines 117–131) — correct for the old one-process-per-session model, wrong once an identity must be re-checked on every call. Remove that memoization and give `createServer` an **optional** per-call identity-resolver parameter that, when present, is called fresh on every tool invocation instead. Fix `dispatch`'s `cwd ?? process.cwd()` fallback (around line 410): give it an **optional** identity-aware fallback parameter too, since under the daemon `process.cwd()` is the daemon's own cwd, not any caller's — wiring an actual `identity.checkout` into that parameter is Task 7's job, not this one. Give `createWorkerServer` (`worker.ts`) the same shape of optional per-call resolver for its store/token resolution. `src/lease/controller-owner.ts`'s owner-key inputs may need adjusting for the new resolver shape, still without being wired to a real identity source yet.

When this task's diff lands, every test that exercises these optional parameters still exercises them with no resolver supplied (today's stdio behavior, unchanged); do not run any of S8, S9, S12, S19, or S20 expecting green here.

### Task 6. `_mcp-headers` helper and `startWork` env injection

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** src/mcp/headers-helper.ts, src/cli/bin.ts, src/worktree/manage.ts
**Covers:** S13, S14, S15, S16, S32

Replace `src/mcp/headers-helper.ts`'s stub with the real helper, importing `ensureMcpDaemon` from `src/mcp/daemon-lifecycle.ts` (never from `src/mcp/daemon.ts`). On **every** connection attempt — launched or plain, token already present in env or not — it calls `ensureMcpDaemon` so a rebuild is picked up on every connection; it never holds a handle that can kill the daemon it finds or starts, and polls `/__maestro` for ≤8s under the injected `Clock` while `ensureMcpDaemon`'s own spawner owns the full ~20s deadline. It resolves `claudeSessionIdFor(configDir, process.ppid, env)` (or the `{pid, start, bootId}` holder) and calls Task 3's `refreshTokenIdentity(store, rawToken, patch)` on the relevant token — including when `MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_CHECKOUT` are already set (echo them as headers, still refresh the identity). When absent, resolve the project from `$CLAUDE_PROJECT_DIR`/cwd and mint a token (`checkout`/`kind`/`scope`, Task 3). Export a small, shared `mintControllerEnv(ctx, checkout, scope): {MAESTRO_MCP_URL, MAESTRO_MCP_TOKEN, MAESTRO_MCP_CHECKOUT}` from this same module, so Task 9's `session_restart` reuses the identical minting path instead of duplicating it.

Wire `maestro _mcp-headers` as a **`src/cli/bin.ts` fast-path arm**, alongside `_tool-guard`/`_inbox-pending`/`_lease-hook` — importing only `daemon-lifecycle.ts` and this module, never `main.ts` or `daemon.ts`.

In `src/worktree/manage.ts`'s `startWork`, call `mintControllerEnv` once and merge its three variables into the `env` object already built there — a `main`-checkout launch mints `scope: "project"`; a worktree launch mints `scope: "worktree"`. Do not add separate minting logic to `createWorktree`, `src/feature/start.ts`, or `src/session/kickoff.ts` — both already call `startWork`, so they inherit this for free. `createWorktree` itself needs no token.

Run `npm run test:file -- test/mcp/headers-helper.test.ts`. Expected green: S13, S14, S15, S16, S32.

### Task 7. Wire the per-call resolver into daemon.ts

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 4, Task 5
**Files:** src/mcp/daemon.ts
**Covers:** S8, S9, S12, S19, S20

Extend `src/mcp/daemon.ts`'s `/mcp` route (Task 4) to pass a real per-call identity resolver into `createServer`/`createWorkerServer` (Task 5's new optional parameters), and into `dispatch`'s cwd fallback. On every tool call, the resolver re-reads the connection's token from the project's store (no caching) and validates any explicit `cwd`/`controllerCwd` against the resolved `scope`: `worktree` → only its own checkout; `project` → any sibling worktree of the same main checkout; `worker` → only its own run's checkout. This is what makes a revoked token fail on its very next call rather than waiting for a reconnect, and what makes every row of the Decision 4 cwd table (controller and worker) resolve correctly under the daemon.

Run `npm run test:file -- test/mcp/daemon-auth.test.ts test/mcp/daemon-cwd.test.ts`. Expected green: S8, S9, S12, S19, S20.

### Task 8. Claude worker `--mcp-config`

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3, Task 4
**Files:** src/runtimes/claude.ts, src/dispatch/launch.ts
**Covers:** S23

In `src/dispatch/launch.ts`'s `dispatch()`, call `ensureMcpDaemon` only when the resolved runtime is `claude` — codex/grok/opencode workers stay on stdio `mcp --worker`, untouched, in this task and the follow-up issue named in Scope. In `src/runtimes/claude.ts`'s `command()`, change the claude worker's `--mcp-config` entry from `{command: node, args: [main, "mcp", "--worker"]}` to the daemon's HTTP URL, with `headers: {"Authorization": "Bearer ${MAESTRO_RUN_TOKEN}", "X-Maestro-Checkout": "<literal run checkout path>"}` — the checkout is the run's own `cwd`, known and literal at dispatch time (not a secret); only the bearer token is templated, exactly as the existing stdio form already templates it (`claude.ts:123-131`). Verify, as part of implementing this task, whether `${VAR}` expansion actually works inside `--mcp-config`'s inline `headers`; if it does not, fall back to a 0600 per-run config file under the run's own dir (written by `launch.ts`, read via `--mcp-config <path>`) — either way the token must never appear in the spawned process's argv, stdout, stderr, or any written log/report (`launch.ts:452-454`'s existing `hostEnv` stripping stays in place).

Run `npm run test:file -- test/runtimes/claude.test.ts`. Expected green: S23, for whichever header mechanism is implemented, and the untouched codex/grok/opencode fixtures in the same file. (S24's live confirmation stays manual, Task 14.)

### Task 9. `maestro mcp --restart` and `session_restart`'s replacement-pane env

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3, Task 6
**Files:** src/cli/args.ts, src/cli/main.ts, src/session/restart.ts, plugin/skills/restart/SKILL.md
**Covers:** S33

Two pieces:

1. `maestro mcp --restart` — `src/cli/args.ts` parses `--restart` on the `mcp` command; `src/cli/main.ts`'s handler sends `SIGTERM` to the currently recorded daemon's pid, waits (polling, under the injected `Clock`) until that pid is actually gone, then calls `ensureMcpDaemon`. This task does not implement what the daemon does in response to that `SIGTERM` — that is Task 10's drain, landing in a later wave — this task only sends the signal, confirms the old process exited, and starts the replacement, so that by the time the command returns exactly one replacement daemon is running. This task's own green assertion for S33 is that single-replacement-plus-fresh-env outcome, not the drain behavior itself.
2. `session_restart` (`src/session/restart.ts`) resumes an idle Herdr controller in a **replacement pane** — a *new* process that needs its own fresh identity. Where `restart.ts` already builds `portEnv` (around line 108) and passes it to `mux.replaceController(ref, {cwd, sessionId, env: portEnv})`, call Task 6's exported `mintControllerEnv(ctx, target.path, scope)` and merge its three variables into that same `env` object — do not duplicate Task 6's minting logic here. Pick `scope` the same way `startWork` does: `"project"` when `target.path` is the main checkout, `"worktree"` otherwise.

Update `plugin/skills/restart/SKILL.md` (this file lives under `plugin/skills/`, not `docs/**`, so it is `dev`'s file) to mention that a restart also refreshes the controller's MCP identity, not just its port env. `docs/setup.md`'s restart-section update is Task 13's (tech-writer), not this task's — this task does not touch `docs/setup.md`.

Run `npm run test:file -- test/session/restart.test.ts test/mcp/daemon.test.ts`. Expected green: S33's replacement-pane-env and exactly-one-replacement assertions (written by Task 1). S33's drain-half assertion, if the qa-plan's fixture exercises one, stays red until Task 10 — this task sends the stop signal and confirms exit, it does not implement what happens inside the daemon while it drains.

### Task 10. Drain and stale-session 404

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 7, Task 9
**Files:** src/mcp/daemon.ts
**Covers:** S25, S26, S27, S33

Extend `src/mcp/daemon.ts` (Task 7's fully auth/scope-checked `/mcp` route) with the drain itself, triggered by the `SIGTERM` Task 9's `maestro mcp --restart` (and, separately, a build-stamp-mismatch detection) already sends: on receiving it, stop accepting new connections/calls, let in-flight mutating calls (`dispatch`, `create_worktree`, `remove_worktree`, `pr_merge`) finish up to a bound, then exit — this is what makes Task 9's "wait until the pid is gone" actually wait for something meaningful instead of an instant kill. A call arriving after draining starts is rejected and must be retried against the replacement. A client holding the old process's streamable-HTTP session id gets 404 from the new process.

Run `npm run test:file -- test/mcp/daemon.test.ts`. Expected green: S25, S26, S27, and S33's drain-half assertion (an in-flight mutating call held open across a `maestro mcp --restart` finishes before the old process exits).

### Task 11. Hook routes

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 4, Task 10
**Files:** src/mcp/hook-routes.ts, src/mcp/daemon.ts
**Covers:** S18, S21, S22

Replace `src/mcp/hook-routes.ts`'s stub with thin adapters over the existing `runLeaseHook` (`src/lease/hook.ts`) and `runInboxPending` (`src/inbox/nudge-cli.ts`), wired into `src/mcp/daemon.ts` as `POST /hooks/lease` and `POST /hooks/inbox-pending`. A request carrying both `MAESTRO_MCP_TOKEN`/`X-Maestro-Checkout` is checked the same way `/mcp` is (Task 4/7's checkout/token validation, reused not re-implemented) — a mismatch is a rejection, never falls through to the unauthenticated path. A request with neither header is routed to that payload's own `cwd`'s lease/inbox-pending state only; test with two projects loaded to prove no cross-project leakage. The route's HTTP response body contains only the hook result itself (see Global constraints).

Run `npm run test:file -- test/mcp/daemon-hooks.test.ts`. Expected green: S18, S21, S22.

### Task 12. Flip plugin/.mcp.json and plugin/hooks/hooks.json

**Role:** dev
**Tier:** pool
**Wave:** 7
**Depends on:** Task 7, Task 8, Task 9, Task 10, Task 11
**Files:** plugin/.mcp.json, plugin/hooks/hooks.json, test/plugin-hooks.test.ts
**Covers:** S28

Change `plugin/.mcp.json`'s single `maestro` entry (never renamed) to `{"type": "http", "url": "${MAESTRO_MCP_URL:-http://127.0.0.1:47990/mcp}", "headersHelper": "maestro _mcp-headers"}`. In `plugin/hooks/hooks.json`: `SessionStart` stays exactly as it is today (`maestro configure check --hook`, a command hook, unrelated to this task); `PreToolUse`/`PostToolUse`/`UserPromptSubmit` become `"type": "http"` against the daemon's fixed URL, each with its own `/hooks/lease` or `/hooks/inbox-pending?event=<Name>` path, `headers: {"Authorization": "Bearer $MAESTRO_MCP_TOKEN", "X-Maestro-Checkout": "$MAESTRO_MCP_CHECKOUT"}`, `allowedEnvVars: ["MAESTRO_MCP_TOKEN", "MAESTRO_MCP_CHECKOUT"]`, and today's existing `timeout`/non-blocking-on-failure values carried over.

This is the only task that changes what every live session sees on its next connection; everything it depends on must already be green before this lands. This task also owns the S28 carve-out in `test/plugin-hooks.test.ts` (see Task 1): add the new `http`-shape assertions and remove the now-superseded stdio-shape assertions in the same diff. If Claude Code's plugin `hooks.json` schema turns out not to accept `"type": "http"`, ship the `curl`-based `"type": "command"` fallback against the same two routes instead, and write `test/plugin-hooks.test.ts`'s S28 assertions against whichever shape actually ships.

Run `npm run test:file -- test/plugin-hooks.test.ts`. Expected green: S28, for whichever shape was confirmed to work.

### Task 13. Document the stdio escape hatch and the restart behavior

**Role:** tech-writer
**Tier:** pool
**Wave:** 7
**Depends on:** Task 7, Task 8, Task 9, Task 10, Task 11
**Files:** docs/setup.md
**Covers:** none

`docs_paths` is `docs/**`; `tech-writer`'s access is `docs`, so this role writes only `docs/setup.md`, not `src/`, `test/`, or `plugin/`. Two paragraphs, in whichever existing sections of `docs/setup.md` fit them: (1) `maestro mcp` (stdio) remains available as a manual, documented opt-out a user can add to their own `.claude/settings.json`, and `codex`/`grok`/`opencode` workers still use it until their own follow-up issue lands; (2) the restart section now also explains that a restart refreshes the controller's MCP identity (fresh `MAESTRO_MCP_URL`/`TOKEN`/`CHECKOUT` on the replacement pane, Task 9), not just its port env. No scenario in the QA plan covers prose-only documentation; this task has no `Covers` entries but is required for the feature to be complete and discoverable.

No test to run for this task.

### Task 14. Manual dogfood: S17, S24, S29

**Role:** dev
**Tier:** pool
**Wave:** 8
**Depends on:** Task 12, Task 13
**Files:** none
**Covers:** S17, S24, S29

Run by the controller in a real Claude Code session with the flipped plugin installed — not dispatched as a worker run, since the point is to observe real Claude Code behavior `node:test` cannot simulate. Three checks, each with its documented fallback if it fails:

- **S17** — confirm `maestro _mcp-headers` runs as a direct child of the Claude process (inspect the process tree / `ps` while a connection is being established). If it does not: fall back to deriving/refreshing the session id from the hook POST body's own `session_id` field instead of `process.ppid`, correlating it onto the token at the next hook call for that project's checkout.
- **S24** — confirm the chosen `--mcp-config` mechanism from Task 8 actually delivers the token into HTTP headers without it leaking into argv, logs, or process listings. If inline `${VAR}` expansion in `--mcp-config` turns out unsupported: confirm the 0600 per-run header-file fallback instead, and record which one shipped.
- **S29** — confirm Claude Code's plugin `hooks.json` schema actually accepts `"type": "http"`. If it does not: confirm Task 12 shipped the `curl`-based `"type": "command"` fallback against the same two `/hooks/*` routes, and that `test/plugin-hooks.test.ts` was written against that shape.

Record each check's result (confirmed, or which fallback shipped) in this task's note when marking it done. Mark Unverified, not failed, for any check that cannot be run because no real Claude Code session is available in this environment.
