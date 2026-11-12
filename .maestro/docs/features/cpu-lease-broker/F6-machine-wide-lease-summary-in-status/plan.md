# Machine-wide lease summary in `status` build plan

**Status:** Approved
**Feature:** F6 Machine-wide lease summary in `status` (#191)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@15216bf
**Architecture:** .maestro/docs/features/cpu-lease-broker/F6-machine-wide-lease-summary-in-status/architecture.md@c73b52d
**UX:** .maestro/docs/features/cpu-lease-broker/F6-machine-wide-lease-summary-in-status/ux.md@d44975b
**QA plan:** .maestro/docs/features/cpu-lease-broker/F6-machine-wide-lease-summary-in-status/qa-plan.md@51be24e

## Global constraints

- Work test first. Task 1, alone in wave 1, writes failing tests for every automated QA scenario S1–S8 before production or documentation changes. Name each new test `F6 S<n> …`; S8 has separate CLI and MCP assertions. Record the observed failure for each scenario and keep the assertions while implementing. S9 is manual. Task 5 supplies a committed setup script because QA run `20261110T213233-qa-738a5e` found that the QA plan's inline setup creates plain directories without git commits or complete role configuration, so `dispatch docs` cannot run there. Task 6, alone in wave 5, seeds S9's single holder. It must not change admission for any process other than that script.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies, and no new migration. `src/lease/` does not read `process.env`; use injected `env`, clock, `HostProbe`, boot id, and process-start readers. Do not edit `src/store/migrations.ts`, change the lease schema, add a broker daemon, or call a real model CLI or mux in tests. F5 owns the lease database v2 migration and `explicit_receipt` table; F6 reads only active `lease` rows.
- Preserve the approved response contract. Only unfiltered CLI/MCP status returns `{ runs, machine }`; ids and `--active` still return `StatusRow[]`. The machine summary spans checkouts sharing `MAESTRO_HOME`, uses F4 order `priority DESC, enqueued_at ASC, id ASC`, and displays dead database rows as `released` without reclaiming them. Queue positions are contiguous among live queued rows. Probe readings remain `null` when unknown; the threshold uses F2's configured override or `0.9 * cores` with source. Never expose internal row id, `owner_key`, `proof`, `holder_start`, or `boot_id`.
- The new database reader uses `new DatabaseSync(path, { readOnly: true })`, without `immutable=1`. Status never changes lease rows or the main `leases.db` content, never creates `leases.db` or its directory when absent, and never takes a write lock or runs reclaim/promote. SQLite may create or touch `-wal`/`-shm` sidecars when reading an existing WAL database. Do not use the write-capable `connection()`, `run()`, or `classify()` per row on the status path. Reuse shared version support and select only columns present, so v1 without `command_key` is readable; after F5 integration, v2 controller explicit rows can have null `run_id`/`attempt_n` and expose non-null `command_key`. An unreadable or unsupported database adds `machine.error` while preserving `runs` and independently sampled `load`.
- Use `test/helpers` project fixtures, a fake clock, fake `HostProbe` and holder identities, and a temporary lease database. Task 1 creates its own v2-shaped explicit-row fixture, including `kind`, `owner_key`, `command_key`, and nullable run identity; do not require F5's implementation to exist. Keep `user_version` at the version the current `db.ts` supports for this projection fixture, then add/check a true v2 migration case when F5 lands. For an existing DB, compare lease rows and main-file content/mtime before and after the status read; sidecar existence and metadata may change. For an absent DB, assert that its directory, main file, and sidecars stay absent. No test reads the real host probe or real user home.
- Each implementation task runs `npm run test:file -- <files>` for its covered tests and reads the output. A task that edits `src/` also runs `npm run typecheck`. Run `npm run test:quiet` after Task 3, the last code task, and again after integration if sibling branches changed shared files. Before the PR, dispatch QA on the cheapest cloud tier for one full-suite run. Never invoke bare `node --test`.
- F3 #188 also edits `src/dispatch/status.ts` and `src/cli/main.ts`. Keep those edits to the response wrapper and JSON handoff; do not rewrite the row builder. F5 #190 changes lease row shape and version; whichever lands second rebases, uses the integrated version constant, and reruns v1/v2 redaction and read-only tests. Feat/209 has uncommitted changes in `test/cli/cli.test.ts` and `test/mcp/server.test.ts`; append F6 test blocks and preserve its edits during integration. `Tier: pool` means omit a tier override. The controller reviews each diff with `git diff` and the reviewer role before commit. Tasks in the same wave have disjoint Files lists.

## Waves

Wave 1 contains only Task 1. Its new S1–S8 assertions should be red against the current code, while existing tests remain green; report any assertion that already passes rather than forcing a failure. Wave 2 contains Task 2, the read-only lease reader. Wave 3 contains Task 3, which integrates the summary into shared status and the CLI/MCP surfaces, and Task 4, which documents the new contract in a disjoint file. Task 3 depends on Task 2; Task 4 depends on Task 1 and can run beside Task 3. After both tasks finish, the controller reviews their combined diff and performs the full-suite gate. Wave 4 contains Task 5, which replaces the QA plan's unusable inline S9 setup with a committed, idempotent script and validates both throwaway checkouts without starting runs. Wave 5 contains Task 6, which seeds one live holder through the real `admit` API and a stub probe, and proves the script refuses once two real waiters are queued. S9's kill/reclaim sequence remains a manual sign-off step.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/dispatch/status.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Write at least one `F6 S<n>` test for each automated QA scenario. Use the existing `test/helpers` fixtures, an injected fake `HostProbe` and process identity, fake time, and temporary `leases.db`. Keep the current per-run status tests intact. The QA plan names new CLI/MCP test files, but reviewer `20261110T202033-reviewer-872b2c` verified the actual harnesses are `test/cli/cli.test.ts` (`maestro()` near line 267; status tests near line 810) and `test/mcp/server.test.ts` (`Client` near line 25; status tests near line 605). Append F6 blocks to those files, preserving feat/209's uncommitted edits. Do not change production code, docs, or tests outside these three files. For a not-yet-exported `readLeaseSummary`, use a dynamic import inside the new scenario test if needed so existing tests in the file still run.

- S1 checks unfiltered and explicit empty-ids calls return `{ runs, machine }` with holders, queue, and load, including `runs: []` when no project runs exist. S2 checks one id, multiple ids, and `active: true` return arrays and never invoke the machine reader; unknown-id behavior remains unchanged.
- S3 seeds a live holder, a priority waiter, equal-priority timestamp ties, a routine waiter, and a controller explicit row. Assert F4's priority/time/internal-id order, contiguous 1-based live positions, nullable explicit run identity, `kind` and `command_key` projection, and absence of `owner_key`, `proof`, `holder_start`, `boot_id`, and internal row id. The test creates a v2-shaped `lease` table itself if F5 has not landed; use a supported `user_version` for this projection case and do not insert receipts.
- S4 seeds dead granted and queued rows plus live rows. Assert dead rows appear in their original groups as `released`, dead waiters have no position, live positions skip them, lease rows are identical, and main `leases.db` content/mtime is unchanged after status. Existing WAL sidecars may be created or touched. S5 starts with no lease DB or parent directory and asserts empty groups, no error, and no new DB/WAL/SHM files or directory.
- S6 tests known and null/throwing `HostProbe` readings and `override`, `auto`, and `unavailable` threshold sources, including an override with unknown cores. S7 tests unreadable/corrupt and newer-version files: `machine.error` includes the path, groups are empty, and `runs` plus an independent load sample survive. S8 drives the CLI and MCP adapters with the same fixture: unfiltered outputs agree, and both id and active filters remain arrays. Use appended blocks in `test/cli/cli.test.ts` and `test/mcp/server.test.ts`, following their private harnesses rather than spawning real workers.

Run `npm run test:file -- test/dispatch/status.test.ts test/cli/cli.test.ts test/mcp/server.test.ts`. Capture the failure inventory by scenario, including any currently green precondition. Do not alter the expected response to fit the current implementation.

### Task 2. Add a read-only machine lease reader

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/db.ts
**Covers:** S3, S4, S5, S7

Export `readLeaseSummary(path, deps)` from `src/lease/db.ts`. Check for an absent file before opening SQLite with `readOnly: true`; do not use `immutable=1` because it can miss fresh WAL frames. Inspect supported `user_version` through the shared version constant/check and table columns without using the write connection. Select only existing columns, so `command_key` is optional on v1. Read `lease` rows in one short snapshot, sorted with the existing private ordering helper. Reuse the liveness predicate behind `classify()` without invoking its write-capable connection. Project public fields only; group by stored granted/queued state, mark dead rows `released`, and assign positions to live queue rows only. Ignore `explicit_receipt`, do not run reclaim/promotion, and close the read connection in `finally`. Let the caller distinguish a missing file from a read failure.

Make the S3–S5 reader-level projections available without editing Task 1's tests. If those tests reach the reader only through `status`, their envelope assertions remain red until Task 3; report that expected intermediate result. For an existing WAL database, compare lease rows and main-file content/mtime; allow sidecars to appear or change. For a missing DB, confirm the directory and all DB files remain absent. Keep database error text available for Task 3's `machine.error` handling. Run `npm run test:file -- test/dispatch/status.test.ts` and `npm run typecheck`, and read both outputs.

### Task 3. Add the shared status envelope and CLI/MCP wiring

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/dispatch/status.ts, src/cli/main.ts, src/cli/args.ts, src/mcp/tools.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Keep the existing `StatusRow[]` builder intact and wrap its result only for no ids and no active filter. Resolve the shared lease path from injected env and call Task 2's reader only for unfiltered status. Build `machine.load` through F2's `readSnapshot` and `effectiveThreshold`; that helper returns `number | undefined`, so explicitly map `undefined` to JSON `null` and set source `unavailable`, otherwise use source `override` or `auto`. Preserve actual zero readings. On DB failure, retain run rows and probe data, return empty lease groups and `machine.error` including the path. Missing DB is an empty healthy summary. Filtered status keeps its current per-run `lease_error` behavior and does not access the machine summary.

Serialize the shared result through CLI and MCP without separate projections. Update the status line in `src/cli/args.ts` help and the MCP status tool description to explain the unfiltered object and filtered array. Limit `src/cli/main.ts` to the necessary handoff and keep `status.ts` row-building changes small for #188 integration. Run `npm run test:file -- test/dispatch/status.test.ts test/cli/cli.test.ts test/mcp/server.test.ts` and `npm run typecheck`; then `npm run test:quiet` and read the totals and any failures. S1–S8 should be green.

### Task 4. Document the status response and checked-in consumers

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8

Update `docs/setup.md` with a compact unfiltered `{ runs, machine }` example, a filtered-array example, cross-checkout scope, F4 queue ordering and released rows, field units, null probe readings and threshold source, and the `machine.error` recovery text from approved UX. State that `owner_key`, `proof`, `holder_start`, `boot_id`, and the internal row id are not exposed; `command_key` appears only for a non-null value. Retain the existing per-run waiting section. Search checked-in plugin/skill sources for callers that parse unfiltered status as an array; update any such consumer in the same task and add each actual path to its handoff's Files list. Do not edit historical `docs/superpowers/` specifications. The current search found no checked-in parser requiring a change.

Review the documentation against the approved UX and QA plan, then let the controller run the combined wave-3 full-suite gate. Task 5 supplies the S9 setup asset and its safer reset procedure.

### Task 5. Committed S9 sign-off setup script

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3
**Files:** scripts/signoff/f6-lease-setup.sh
**Covers:** S9

Model `scripts/signoff/f2-lease-setup.sh`, with an idempotent normal invocation and `--reset`. Use only `/tmp/maestro-f6-signoff` as the root; refuse a symlink, an unmarked existing root, an unsafe resolved root, or any path outside that exact tree. Create a private shared `home` with mode `0700`, plus `checkout-a` and `checkout-b` as git repositories. QA run `20261110T213233-qa-738a5e` found the inline setup's plain directories were "not git checkouts"; `git init` plus one commit per checkout (f2 also runs `git init`) makes each a normal, distinct git toplevel for status/dispatch rather than a bare directory. Use a script-local git identity for that commit so no global git configuration is required. Give each checkout `.maestro/config.yml` mirroring `scripts/signoff/f2-lease-setup.sh` lines 56–76: `version: 1`, `multiplexer: none`, a cheap `signoff` tier, `workflow.setup_command: sleep 120`, a `docs` role with `description`, `access: docs`, `default_tier: signoff`, and a non-empty `prompt`, and a `merge-queue` role patched with `default_tier: signoff` and `models: [signoff]` — review found that without this patch `merge-queue` defaults to the absent `sonnet` tier and config validation fails. Keep the two checkouts separate but point both at the same `MAESTRO_HOME`. The script prints the root, both checkout paths, and the environment to export (`MAESTRO_HOME=/tmp/maestro-f6-signoff/home` and a consistent `MAESTRO_LEASE_CAPACITY` for the later contention steps). It only prepares fixtures; it never dispatches, starts, or stops a run.

Prove setup is repeatable by running the script twice, then running `--reset` and invoking it again. After setup, from **each** checkout, run `MAESTRO_HOME=/tmp/maestro-f6-signoff/home node <worktree>/src/cli/bin.ts status` and require a successful `{runs, machine}` JSON result. Also run `config check` there if needed to diagnose a failure; do not treat plain directory creation as readiness. Every maestro command the script's validation and S9 run — `status`, `config check`, and the manual `dispatch docs` steps — must set `MAESTRO_HOME=/tmp/maestro-f6-signoff/home`; the script never reads or writes the real `~/.maestro` (#218). Clean up only the marked throwaway root after the check. Update the S9 handoff to use this script for the two checkouts. This task does not grant a lease. Task 6 seeds the single holder; the manual steps then dispatch the two waiters.

### Task 6. Seed one S9 holder without changing admission

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5
**Files:** scripts/signoff/f6-lease-holder.ts, scripts/signoff/f6-lease-setup.sh
**Covers:** S9

User sign-off of S9 failed with real `load1` about 3.7 and `MAESTRO_LEASE_CAPACITY=1`: `admits` computes `max(load1, reservedWidth) + width <= threshold`, so every `dispatch docs --setup` run queued and `holders` stayed empty. Raising capacity grants several rows at once under the same formula. Leave that production rule unchanged. Do not edit `src/`, tests, or `src/store/migrations.ts`, and do not set `PRAGMA user_version`. `openLease` / `admit` already keep the lease major at 1.

Rejected alternatives, checked in this tree:

- Explicit acquire is the wrong sign-off holder. Raising capacity could grant an explicit row. There is no CLI acquire command; MCP `lease_acquire` calls `admitExplicit` with `realHostProbe()`. That holder is the caller process, not a killable `sleep`, and the row is `explicit` rather than `prefix`, so the prefix status and reclaim flow does not apply.
- No host-load override exists. `src/config/home.ts` parses only `MAESTRO_LEASE_CAPACITY`. `realHostProbe()` is built in the runner, the lease gate, the waiter, and the CLI. `src/lease/` must not read `process.env`. A new override would be an F2 admission bypass, outside this read-only status feature, even if an unset variable preserved today's behavior.

Add `scripts/signoff/f6-lease-holder.ts` and run it with `node` from the repo root, following the injection style of `scripts/f5-signoff.ts` but against the existing temp home. Hard-code root `/tmp/maestro-f6-signoff`. Resolve the database with `leaseDbPath({ MAESTRO_HOME: "/tmp/maestro-f6-signoff/home", HOME: "/tmp/maestro-f6-signoff/home" }, () => "/tmp/maestro-f6-signoff/home")`, which is `/tmp/maestro-f6-signoff/home/.maestro/leases.db`. Refuse a symlink, a missing `f6-lease-signoff-v1` marker, a resolved path outside that root, or any path under the real `~/.maestro` (#218). Ignore a foreign `MAESTRO_HOME`; never fall back to `os.homedir()`. This sign-off seed deliberately deviates from `architecture.md`'s host-prefix holder description: the holder is a prefix row created here, not a host-prefix `dispatch` grant. Do not edit `architecture.md`. Production dispatch is unchanged.

Build `LeaseDeps` with `env: { MAESTRO_HOME: "/tmp/maestro-f6-signoff/home", HOME: "/tmp/maestro-f6-signoff/home" }`, `homedir: () => "/tmp/maestro-f6-signoff/home"`, `now: () => Date.now()`, real `procStart`, `bootId`, and `readMounts` from `src/runner/procs.ts`, and the stub `HostProbe` (`load1` returns `0`, `freeMemBytes` returns `8 * 1024 ** 3`, `cores` returns `2`). Pass cap `1`. `AdmitRequest` must set `proof: newProof()` from `src/lease/db.ts`; `admit` throws on an empty proof (`src/lease/db.ts` around line 286). The rest of the request is width `1`, `rssBytes` `0`, priority `0`, `waitUntil` null, checkout `/tmp/maestro-f6-signoff/checkout-a`, commands `[{ kind: "setup", command: "sleep 600" }]`, run id `f6-signoff-holder`, attempt `1`, and holder `{ pid, start, bootId }` taken from the sleep. Do not insert SQL and do not call `admitExplicit`.

Check the throwaway root before any lease read. When `leases.db` exists, classify it with `readLeaseSummary` and those real liveness deps. Run that guard first: if any queue row exists, or a live holder exists whose `run_id` is not `f6-signoff-holder`, exit non-zero and do not spawn. `admit` runs `promote`, and the stub would grant a real waiter that host load would have left queued. The read-then-admit gap is an accepted, narrow TOCTOU race for single-user sign-off. Next, if `f6-signoff-holder` is already a live granted holder, print `already seeded`, rewrite `/tmp/maestro-f6-signoff/holder.pid` with that pid and start token, and exit 0. Only after both checks pass, spawn `sleep 600` with `{ detached: true, stdio: "ignore" }` and `unref()` the child. On any refusal or error after that spawn, kill the child. On success, call `admit` and rewrite `holder.pid`. Print the pid, run id, checkout, and lease path.

Support `--stop`, and make it idempotent. Exit 0 in every completed case. If `holder.pid` is absent, exit 0. If the recorded pid is gone (`procStart` returns null, including after `kill -9`) or its start token does not match, remove `holder.pid` and exit 0 without signaling. Kill only a live pid whose token matches, then remove `holder.pid` and exit 0. In `f6-lease-setup.sh --reset`, call `node "$repo_root/scripts/signoff/f6-lease-holder.ts" --stop` before removing the marked root. `$repo_root` is the absolute repo root that script already computes. `--reset` must still refuse an unmarked or unsafe root. A normal setup run stays fixture-only and still does not dispatch.

Prove the seed and the guard. Run Task 5's setup, run the holder script twice, and require one live `sleep`. The second run exits 0, prints `already seeded`, and rewrites `holder.pid`. From checkout-a, with `MAESTRO_HOME=/tmp/maestro-f6-signoff/home` and `MAESTRO_LEASE_CAPACITY=1`, `node <worktree>/src/cli/bin.ts status` shows exactly one granted holder (`run_id` `f6-signoff-holder`, that pid, checkout-a) and an empty queue. `runs` does not contain `f6-signoff-holder`, because the row is not a project run. Dispatch one real docs setup waiter in each checkout with `node <worktree>/src/cli/bin.ts dispatch docs --setup --detach --brief-text 'lease signoff'` and that same env. Confirm both are queued. Rerun `node <worktree>/scripts/signoff/f6-lease-holder.ts` and require a non-zero exit, with `machine.holders` and `machine.queue` unchanged. Prove `--stop` without disturbing that queue: a missing `holder.pid` exits 0; a mismatched start token exits 0, removes the file, and does not signal. After that guard check, `kill -9` the sleep and require `--stop` to see `procStart` null, exit 0, and remove `holder.pid`. A separate live matching pid is killed and its file removed. Stop both runs with `node <worktree>/src/cli/bin.ts stop <id>`, then `--stop` and `--reset`, and require the temp root gone and the real home untouched.
