# One shared Maestro MCP daemon per user, with per-caller identity

**Status:** Draft
**Task:** T295 One shared MCP server per project, hosted by the coordinator session, with a caller/session parameter (#295)
**PRD:** none — infrastructure task, no PRD
**User-visible:** no — internal dispatcher/runtime change; same tools and behavior, different transport and process count

One daemon per user (not per project — see Decision 1) serves every project's MCP tools over HTTP, still satisfying #295's goals: collapse one-process-per-session/run, stop a node spawn per hook call, and identify the caller instead of trusting process isolation.

## Scope

- **Slice A — the daemon.** One per-user `maestro` process, started on demand, serving every project's controller and worker MCP tools.
- **Slice B — caller identity.** Bearer tokens (`src/inbox/tokens.ts`) bind a connection to `{checkout, kind: controller|worker, scope, session/run id}`, resolved against the right project's own store (Decision 3).
- **Slice C — hooks.** `_lease-hook`/`_inbox-pending` become HTTP routes on the daemon instead of a spawned process per call.
- **Slice D — claude workers.** `src/runtimes/claude.ts`'s `--mcp-config` points at the daemon with the worker's existing `MAESTRO_RUN_TOKEN`, instead of spawning its own `mcp --worker`.
- **Follow-up (separate issue, not this task):** *"Route codex/grok/opencode worker MCP through the shared daemon"* — those three runtimes keep spawning stdio `mcp --worker` until each one's HTTP-with-header support is verified.
- **Out of scope:** removing `maestro mcp` (stdio) — kept as a documented manual escape hatch and as what codex/grok/opencode workers still use.

## Decisions

### 1. Topology: one per-user daemon, lazy per-project state

**Decision:** one process, one port, for the whole user. Per-project state (`Ctx`: config + store, built the same way `buildCtx` in `src/cli/context.ts` already does) loads lazily into an in-memory `Map<realpath(mainCheckout), Ctx>` on first use, kept alive instead of discarded at process exit. Each project's `config.yml` mtime is re-`stat`ed per call and reloaded only on change — no filesystem watcher.

Port **47990** by default (arbitrary, private range), overridable by `MAESTRO_MCP_URL` (single session) or a user config file (machine-wide). Per `AGENTS.md` ("only `src/config` and `src/runner` read `process.env`"), nothing new reads `process.env` directly: the CLI bootstrap (`bin.ts`/`main.ts`, which already builds the `env` object passed everywhere) resolves `XDG_STATE_HOME`/the port override the same way it already resolves everything else, and passes the resolved state-dir/port into `ensureMcpDaemon` as parameters — `src/config` grows the one new piece of env-driven logic (reading a user config file path), not a new scattered env read.

Discovery/lifecycle moves to a **per-user** state dir: `$XDG_STATE_HOME/maestro/mcp-daemon.json` (fallback `~/.local/state/maestro/`), reusing `src/serve/lifecycle.ts`'s `startDetached`/lock/`stopStale` *shape*. That reuse needs one real change, not just a new call site: `stopStale`/`ownsProcess`/`matchesPsServe` (`lifecycle.ts:113-149`) hardcode an argv match for `_serve`/`_proxy`/`serve --foreground`. They take a `matches(argv): boolean` parameter instead, with `serve()`/`serveProxy()` passing their existing checks and the new `ensureMcpDaemon` passing a match for its own invocation (`_mcp-daemon <state-dir>`). The `/__maestro` health-check identity probe `checkHealth` already does for `serve` (comparing `{root, pid}` in the response body) does not exist for a daemon that serves many projects by design — this doc is **proposing it as new work** (a `GET /__maestro` route returning `{pid, kind: "maestro-mcp-daemon"}`, checked before trusting the port is really this daemon), not citing it as something already built.

**Rejected: one daemon per project** (this doc's prior draft). Needs per-project ports/health records and a second discovery hop for sessions with no env set. A single process answers "which project" for free once Decision 3 is solved, at no isolation cost (`Ctx`s stay fully separate in the map).

Rejected: a Unix domain socket instead of TCP — no new port-collision surface, but the SDK's streamable-HTTP transport and the `curl`/`fetch`-based hook contract (Decision 5) both assume HTTP over a socket address, so a Unix socket would need its own framing layer for no corresponding benefit on a single-user, loopback-only daemon.

Rejected: hosting the daemon inside one coordinator session's process (the issue's literal "hosted by the coordinator session" framing, and an earlier draft of this doc) — ties every other session's and worker run's MCP access to that one coordinator's crash/lifetime; an independent daemon removes that coupling.

### 2. Transport, discovery, and `.mcp.json`

**Decision:** `plugin/.mcp.json`'s single `maestro` entry (never renamed — skills reference `mcp__plugin_maestro_maestro__*`) becomes:

```json
{"mcpServers": {"maestro": {"type": "http", "url": "${MAESTRO_MCP_URL:-http://127.0.0.1:47990/mcp}",
  "headersHelper": "maestro _mcp-headers"}}}
```

`maestro _mcp-headers` runs before **every** connection, launched or plain (10 s budget): it always resolves the project root (`$CLAUDE_PROJECT_DIR`/cwd) and always records/refreshes `claudeSessionIdFor(configDir, process.ppid, env)` (or the `{pid, start, bootId}` holder when no session id exists, via `procStart`) onto the relevant token row — **including when the token itself was minted by a launcher**, since the helper, not the launcher, is the process that is actually Claude's direct child (Decision 3). It then either echoes `MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_CHECKOUT` (launched session, token already minted) or mints a fresh one (plain session), either way as `Authorization`/`X-Maestro-Checkout` headers.

Starting the daemon is **not** the helper's job to wait out in full: `ensureMcpDaemon` itself spawns the daemon detached and owns the full ~20 s `STARTUP_WAIT_MS` startup deadline under its own single-instance lock (`lifecycle.ts:29`, `211-225` — the same split `startDetached` already has between "spawn and own the deadline" and "a caller polling health"), independent of any one helper invocation's lifetime. The helper's own role is only to **poll** `/__maestro` for up to ~8 s (safely under its 10 s limit) without spawning or cancelling anything: if the daemon it (or a concurrent caller) already triggered is healthy by then, return the token; if not, exit non-zero/empty and let Claude Code's documented connection retry (3 attempts) try the helper again — the daemon keeps starting in the background regardless of whether this particular helper call waited for it.

`maestro mcp` (stdio) stays as a documented manual opt-out in a user's own `.claude/settings.json`, and is what codex/grok/opencode workers still use.

**Rejected: a second always-present `maestro-stdio` entry as a fallback.** The helper already self-heals a missing/stale daemon on every connection attempt; a second entry would cover a gap that doesn't exist.

Rejected: a per-user front door proxying to separate per-project daemons by token-hash routing (an earlier draft's resolution for discovery before Decision 1 dropped per-project daemons entirely) — once there is only one daemon, there is nothing left to route to, so the front door, its routing file, and the extra network hop all disappear along with the per-project-daemon topology itself.

### 3. Caller identity, token bootstrap, and trust

Tokens live in each project's own `<main>/.maestro/maestro.db` (`src/store/sqlite.ts`'s `insertToken`/`findToken`, `src/cli/context.ts`'s `buildCtx`) — `resolveToken(store, token)` needs the right store *first*, and a bearer token is opaque hex with nothing in it to say which project it belongs to (`src/inbox/tokens.ts:33-37`). The daemon serves many projects, so **this has to be solved explicitly**, not assumed away:

**Decision:** every request also carries `X-Maestro-Checkout: <realpath(mainCheckout)>`, set wherever the token is set — launchers add `MAESTRO_MCP_CHECKOUT` alongside `MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_URL`; `maestro _mcp-headers` computes and returns it for plain sessions (it already resolved the project to mint the token). The daemon uses this header to pick (or lazily load) the right `Ctx`/store from its map — **not** to establish trust by itself — then calls `resolveToken(thatStore, bearer)` and requires `row.checkout === header value` (and the row not revoked). A token minted in project A's store cannot be presented against project B's header: either the hash isn't found in B's store at all (near-certain, since tokens are independent 32-byte random values per store), or — in the vanishingly unlikely event of a hash collision across stores — `row.checkout` still fails to match. This is the "header carrying the checkout, verified against `TokenRow.checkout`" option, picked over a daemon-level hash→checkout index because it needs no new durable file and no new write at mint time beyond the header the minting code already has the information for; picked over a structured `<checkout-id>.<secret>` token because that still needs *something* to reverse `checkout-id` back into a real path, which only a lookup table (the thing being avoided) can do.

`TokenRow` gains `checkout: string`, `kind: "controller" | "worker"`, and (controller only) `scope: "worktree" | "project"` — an **append-only migration** (new id after `migrations.ts`'s existing `tokens` table creation at line ~175, e.g. `2026-11-xx-tokens-checkout-kind-scope`: `ALTER TABLE tokens ADD COLUMN checkout TEXT; ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'worker'; ALTER TABLE tokens ADD COLUMN scope TEXT;`), with an upgrade test against an existing on-disk DB. Worker tokens keep today's minting call site (`dispatch`) and shape, just populate the new columns. An explicit `cwd`/`controllerCwd` argument a tool already accepts is checked against the resolved identity's scope before the handler runs: `worktree` → only its own checkout; `project` → any worktree of the same main checkout; `worker` → only its own run's checkout. A request to `/mcp` with no token, a revoked one, or a checkout mismatch gets **HTTP 401** before MCP parsing.

**Controller session id**, for the lease-owner key (`controllerOwnerKey`, `src/lease/controller-owner.ts:32-37`, built from `src/mcp/tools.ts:117-131` today): `claudeSessionIdFor` reads `sessions/<pid>.json` where `<pid>` must be the real Claude process (`src/session/claude-session.ts:29-40`); today that works because `maestro mcp` is Claude's direct child (`main.ts:365-366`). Under the daemon, `maestro mcp` no longer exists as that child — but **`maestro _mcp-headers` does**, run by Claude Code as a subprocess of the same Claude process on **every** connection attempt, launched session or plain (Decision 2). So the helper reads `claudeSessionIdFor(configDir, process.ppid, env)` exactly as `main.ts` does today, from its own `process.ppid`, and **writes/refreshes it onto the token row on every connection** rather than once at mint time — a launcher-minted token's row only gets a correct `sessionId`/`{pid, start, bootId}` holder once the helper has run at least once for it, so the lease-owner key is only trustworthy after that, and must be re-checked (not cached from an earlier value) across a Claude session restart/reconnect, since the reconnecting process may have a new pid. This assumption (that `headersHelper` runs as a direct child of the Claude process) is not independently confirmed against Claude Code's docs in this pass and should be checked alongside the `http`-hooks-in-plugins question (Decision 5) before relying on it.

**Rejected: explicit `caller` argument trusted at face value** — forgeable by anything shaping a tool call in the same session. **Rejected: mTLS** — adds a CA/cert lifecycle for a same-host, same-user daemon that a DB-backed bearer token (now checkout-scoped) already covers.

Rejected: a daemon-level hash→checkout index file as the bootstrap mechanism, and a structured `<checkout-id>.<secret>` token — both need a durable lookup table the `X-Maestro-Checkout` header avoids (see the paragraph above); also rejected a per-caller trusted argument and mTLS for the reasons just given.

**Worker/controller token never in argv.** The existing rule stays exactly as it is today and extends to the new HTTP header form: `src/runtimes/claude.ts:123-131` interpolates `${MAESTRO_RUN_TOKEN}` inside the `--mcp-config` JSON's `env`, not argv; `launch.ts:452-454` strips `MAESTRO_RUN_TOKEN` from `hostEnv` before the runner's own argv/logs/reports; `prepare.ts`'s wrapper scripts never see it either. The intent carries over unchanged to the HTTP form, but `${VAR}` expansion inside the `--mcp-config` JSON argument's `headers` field specifically (as opposed to the plugin's static `.mcp.json`, which **is** documented to expand there) is **not confirmed** against Claude Code's docs in this pass — flagged verify-at-implementation, with a fallback that still keeps the token out of argv either way: a 0600 per-run config file under the run's own dir holding the resolved `headers` object (written server-side, read by `--mcp-config <path>` instead of an inline JSON string), or a `headersHelper` for the worker's own `--mcp-config` entry that reads `MAESTRO_RUN_TOKEN` from its env and returns it, mirroring Decision 2's controller helper. Same env-only rule for controller tokens: `MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_CHECKOUT` travel from launcher to Claude process to `headersHelper` and nowhere else.

### 4. Per-call cwd semantics and per-connection server construction

Today, `createServer` (controller tools, `tools.ts:114`) and `createWorkerServer(d)` (worker tools, `worker.ts:215`) are each constructed **once per process**, closed over a fixed `cwd`/store/token. Under the daemon, construction moves to **once per connection** — but the daemon caches only `Ctx`/store in its map (Decision 1), never a resolved identity: `whoFor`'s existing pattern in `worker.ts:186` (`resolveToken` called fresh inside every handler, "so a revocation in the store takes effect immediately") extends unchanged to controller tokens, so a connection's identity is re-resolved from the store on **every call**, not cached at connection-construction time — a revoked token stops working on its very next call, mid-connection, without waiting for a reconnect.

| Site | Resolution under the daemon |
|---|---|
| `createServer`'s closed-over `cwd`, and the ~45 tools reading it | `identity.checkout`, validated against scope (Decision 3) |
| Tools with an explicit `cwd` override already (`pr_*`, `dispatch`'s worker `cwd`, `open_page`) | `a.cwd ?? identity.checkout`, `a.cwd` now validated against scope instead of trusted outright |
| `getCtx()` | One `Ctx` per project, held in the daemon's map (Decision 1) |
| `createWorkerServer(d)`'s `d.store`/`d.token` | Resolved per connection (Decision 3), not bound once at process start |
| `lease?.parentPid`, `claudeSessionIdFor` | Refreshed on every connection from the headers-helper's own `process.ppid` (Decision 2/3), not cached from mint time |
| `controllerCheckout(cwd)` (`inbox/controller.ts`) | Shelled once per token mint, cached on the row |

Rejected: caching the resolved identity on the connection at construction time (the natural "once per connection" reading of moving `createServer`/`createWorkerServer` off per-process construction) — would make a revocation wait for a reconnect instead of taking effect on the very next call, regressing the guarantee `whoFor` already gives workers today.

### 5. Hooks

**Decision:** `"type": "http"` hooks on the fixed URL, `allowedEnvVars: ["MAESTRO_MCP_TOKEN", "MAESTRO_MCP_CHECKOUT"]` — the checkout header travels with the token here too, for the same reason Decision 3 requires it on `/mcp`: a bearer alone can't say which project's store to check it against.

```json
{"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "http", "url": "http://127.0.0.1:47990/hooks/lease",
  "headers": {"Authorization": "Bearer $MAESTRO_MCP_TOKEN", "X-Maestro-Checkout": "$MAESTRO_MCP_CHECKOUT"},
  "allowedEnvVars": ["MAESTRO_MCP_TOKEN", "MAESTRO_MCP_CHECKOUT"], "timeout": 5, "onFailure": "non-blocking"}]}],
  "PostToolUse": [{"hooks": [{"type": "http", "url": "http://127.0.0.1:47990/hooks/inbox-pending?event=PostToolUse",
  "headers": {"Authorization": "Bearer $MAESTRO_MCP_TOKEN", "X-Maestro-Checkout": "$MAESTRO_MCP_CHECKOUT"},
  "allowedEnvVars": ["MAESTRO_MCP_TOKEN", "MAESTRO_MCP_CHECKOUT"], "timeout": 10, "onFailure": "non-blocking"}]}]}}
```

A **launched** session's hooks carry both and are fully authenticated and scoped as Decision 3. A **plain** session has neither for its hook calls: `headersHelper`'s output is handed only to the MCP connection, never to hooks (Claude Code does not route one into the other), so a plain session's hooks are unauthenticated by construction, not just at first call — every one of them, for the life of the session. For that case the daemon identifies the project from the hook POST body's own `cwd` (Claude Code's documented payload, which also carries `session_id`) under one precise invariant: **an unauthenticated hook request never reaches an `/mcp` tool handler or token minting; it is routed only to that project's lease-admission/inbox-pending logic, scoped strictly to the `cwd` the payload itself names** — the same local, same-user, unauthenticated capability `_lease-hook`/`_inbox-pending` already have today, centralized into one process rather than expanded. Worth a two-project test specifically: an unauthenticated hook call naming project A's `cwd` must not be able to read or affect project B's lease/inbox state even though both are loaded in the same daemon's map.

**Contingency:** if plugin `hooks.json` doesn't support `"type": "http"` (unconfirmed for the plugin-specific schema), fall back to `curl`-based `"type": "command"` against the same two routes. Verify by a config-schema test before building both.

Rejected: a `curl`-based `"type": "command"` hook as the primary plan (kept only as the contingency above) — functionally identical but spends one spawned process per hook call, which is exactly the cost this slice exists to remove; used only if `"type": "http"` turns out unsupported in plugin hooks.

### 6. Rebuild, drain, and crash

**Decision:** a build-stamp mismatch triggers a single replace, picked up by the next `headersHelper` call, `session_restart`, or `maestro mcp --restart`. Before the old process exits, it **drains**: stop accepting new connections/tool calls, let in-flight mutating calls (`dispatch`, `create_worktree`, `remove_worktree`, `pr_merge`, and others that write to the store or filesystem) finish up to a bound (reusing the same deadline shape `startDetached` already has for `serve`'s stale-stop), then exit; a call that arrives after draining starts gets rejected and retried against the new instance rather than racing the old one's shutdown. The daemon's state is not "nothing" after a restart (the earlier draft's "stateless" claim overstated this) — it is **reconstructible**: the `Map<checkout, Ctx>` and per-token identity resolutions are caches rebuilt from each project's durable store on demand, not data that must survive in daemon memory, so a fresh process has nothing it needs to recover, only things it re-derives lazily on first use. A client holding an old streamable-HTTP session id gets 404 from the new process (unrecognized session, per the MCP spec), prompting reinitialize. A `wait` call in flight when the daemon restarts fails client-side; the run it watched is untouched (state lives in the store, not the daemon), so the caller reconnects and calls `wait` again.

Rejected: killing the old process the instant a replacement starts, with no drain — simpler, but a mutating call like `dispatch`/`pr_merge` caught mid-write would be left in an unknown state instead of finishing cleanly before the handoff.

## Reuse

- `src/serve/lifecycle.ts`'s `startDetached`/lock/`stopStale` *shape*, with `ownsProcess`/`matchesPsServe` parameterized by an argv matcher (Decision 1) rather than reused unmodified.
- `src/inbox/tokens.ts` — `mintToken`/`resolveToken`, extended with `checkout`/`kind`/`scope` via an append-only migration.
- `src/lease/controller-owner.ts`'s `ControllerIdentity` shape; `src/session/claude-session.ts`'s `claudeSessionIdFor`, called from the headers helper's own `process.ppid` instead of `maestro mcp`'s.
- `src/build-stamp.ts` — the restart trigger.
- `src/lease/hook.ts`/`src/inbox/nudge-cli.ts` — called directly from the daemon's hook routes, scoped per Decision 5's invariant.
- `createServer` (`tools.ts`) and `createWorkerServer` (`worker.ts`) — called per connection instead of per process (Decision 4), not rewritten.
- No new runtime dependency.

## Interfaces

- New `src/mcp/daemon.ts`: `ensureMcpDaemon(env, opts): Promise<{url, port, pid, started}>`, state-dir/port resolved from `env` (passed in, not read directly — Decision 1).
- New CLI: `maestro _mcp-headers`, `maestro mcp --restart`.
- `TokenRow` gains `checkout`, `kind`, `scope` (migration, Decision 3); `resolveToken`'s return (`src/inbox/tokens.ts:33-37`, today `{runId, scopes}`) extends to `{runId, scopes, checkout, kind, scope?}` so callers get the full identity from one call, resolved fresh every time (Decision 4).
- New daemon routes: `POST /mcp`, `POST /hooks/lease`, `POST /hooks/inbox-pending`, `GET /__maestro` (new work — Decision 1).
- `plugin/.mcp.json` / `plugin/hooks/hooks.json` stay static, checked-in files.

## Data flow

1. **Launched session** (controller or claude worker): the launcher (`start_work`/`create_worktree`/`feature_start`/`kickoff`/`dispatch`) calls `ensureMcpDaemon()`, then sets `MAESTRO_MCP_URL`/`MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_CHECKOUT` in the launched process's env.
2. Claude Code starts, reads `plugin/.mcp.json`, runs `maestro _mcp-headers` for the first connection; the helper, running as a child of the Claude process, sees the env already set, records/refreshes the session id onto that token's row, and echoes the headers.
3. **Plain session:** the helper finds no `MAESTRO_MCP_*` env, resolves the project from `$CLAUDE_PROJECT_DIR`/cwd, polls/starts the daemon, mints a token with `checkout`/`kind`/`scope`, and returns it.
4. Every `/mcp` call: the daemon reads `X-Maestro-Checkout`, loads (or reuses) that project's `Ctx`/store from its map, resolves the bearer token fresh against that store, and dispatches to `createServer` or `createWorkerServer` with the resolved identity.
5. Hooks: a launched session's hook POST carries the same two headers and is checked the same way; a plain session's hook POST carries neither and is routed, unauthenticated, to that payload's own `cwd`'s lease/inbox-pending state only (Decision 5).
6. Rebuild: the next `headersHelper`/`maestro mcp --restart` call sees the build-stamp mismatch, drains the old daemon, starts a fresh one; clients holding the old streamable-HTTP session id get 404 and reinitialize.

## Failure handling

- **`/mcp`, no/revoked/mismatched-checkout token:** 401 before parsing. **Hook, no token:** limited local-trust path (Decision 5), not a rejection.
- **Daemon unreachable when the helper runs:** it starts one within its own bounded wait (Decision 2); a launcher's own `ensureMcpDaemon` call failing fails the launch loudly.
- **Daemon crash:** connections fail; any next helper call anywhere restarts it.
- **Port 47990 held by a non-Maestro process:** the (new) `/__maestro` identity check fails, startup refuses to proceed and names the conflict rather than silently rebinding.
- **Rebuild with in-flight mutating calls:** drained before replace (Decision 6).

## Risks

- One process serves every project: a daemon-level bug affects all projects, where per-project processes would isolate the blast radius. Isolation stays intact at the `Ctx`/data level, not the process level.
- `headersHelper` running as a Claude child (needed for the session-id derivation, Decision 3) and plugin `hooks.json` accepting `"type": "http"` (Decision 5) are both unconfirmed against Claude Code's current docs in this pass — flagged together as the two facts to verify before relying on either.
- Codex/grok/opencode worker collapse deferred (Scope); this task's process-count win is partial until that follow-up lands.
- Centralizing unauthenticated hook handling in one process makes a scoping mistake there reachable from any plain session's hook calls across every loaded project, not just one — worth the explicit two-project test named in Decision 5.

## Memory/CPU

One long-lived process instead of one per session/run: fewer processes and open SQLite handles overall (one per *loaded* project, not per connection). Baseline RSS is a single Node process's plus a small increment per loaded project `Ctx`. No idle shutdown: one process per user regardless of project count has nothing worth reclaiming by exiting; per-project `Ctx` eviction from the map (not process exit) is the future lever if memory from many simultaneously-loaded projects ever matters — not needed for this task's slice.

## Acceptance criteria

1. First `ensureMcpDaemon()` call starts the daemon; health record appears in the per-user state dir with the new `GET /__maestro` identity response.
2. A concurrent/sequential second call reuses the healthy daemon; no second process starts.
3. Two distinct projects each get their own `Ctx` in the daemon's map; a call scoped to project A never reads/writes project B's store.
4. A token minted for project A's store, presented with `X-Maestro-Checkout` naming project B, is rejected — either the store lookup fails or `row.checkout` mismatches.
5. A controller token with `scope: "worktree"` for checkout A is rejected on a call naming `cwd`/`controllerCwd` = checkout B; one with `scope: "project"` succeeds for any worktree of the same project and fails outside it.
6. A worker token resolves only to `createWorkerServer`'s tool set, scoped to its own run's checkout.
7. `/mcp` with a missing, revoked, or checkout-mismatched token returns 401; a token that passed one call and is revoked before the next call fails on that very next call (no caching) — same connection, no reconnect needed.
8. A daemon whose cold start takes ~15 s is still healthy by the time a client retries, because the spawning side owns the full ~20 s `STARTUP_WAIT_MS` deadline independently of any single `headersHelper` call, which only polls for ≤8s and never signals the child to stop.
9. `maestro _mcp-headers`, given `MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_CHECKOUT` in its env, echoes them *and* still records/refreshes the session id onto that token's row; without them, it calls `ensureMcpDaemon()` and mints a token. A launched controller's lease-owner key is correct immediately after its first connection and remains correct after a Claude session restart/reconnect (new pid, same or refreshed session id).
10. A hook POST carrying `MAESTRO_MCP_TOKEN`/`MAESTRO_MCP_CHECKOUT` that name different projects (token minted for A, checkout header naming B) is rejected the same way a mismatched `/mcp` request is (Decision 3/5) — not treated as the unauthenticated path.
11. Each `cwd`-resolution pattern in the Decision 4 table has at least one test against the daemon directly.
12. `POST /hooks/lease`/`POST /hooks/inbox-pending`, given fixture payloads, produce output equivalent to today's `_lease-hook`/`_inbox-pending`, mapped into the `http`-hook JSON response shape.
13. An unauthenticated hook POST (no `MAESTRO_MCP_*` headers at all, the plain-session path) succeeds for its own `cwd`'s lease/inbox-pending state only, and — tested with two projects loaded — cannot read or affect the other project's state.
14. A claude worker run's `--mcp-config` HTTP entry resolves `${MAESTRO_RUN_TOKEN}` into `headers` without it ever appearing in the spawned process's argv or any written log/report (whichever expansion mechanism Decision 3's verify-at-implementation check settles on).
15. A build-stamp change triggers one replace; a mutating call (e.g. `dispatch`) in flight when the rebuild starts completes before the old process exits, and a call arriving after draining starts is rejected and succeeds on retry against the new instance.
16. After a restart, a request with the old process's streamable-HTTP session id gets 404; reinitializing after that 404 succeeds.
17. `plugin/.mcp.json`/`plugin/hooks/hooks.json` parse against Claude Code's documented schema shapes — a shape smoke test only, not behavioral.
18. `stopStale`/`ownsProcess`, given the daemon's own argv matcher, confirm a stale daemon pid is gone before the new record is written and the new daemon binds.

## Open questions for the controller

None blocking. Facts staying verify-at-implementation: whether `headersHelper` truly runs as a Claude child process (Decision 3's session-id mechanism), whether plugin `hooks.json` accepts `"type": "http"` (Decision 5's fallback covers it either way), and whether `--mcp-config`'s inline `headers` expand `${VAR}` the way the plugin's static `.mcp.json` does (Decision 3's fallback covers it either way). The codex/grok/opencode follow-up stays named in Scope but unfiled — say if you want it filed now.
