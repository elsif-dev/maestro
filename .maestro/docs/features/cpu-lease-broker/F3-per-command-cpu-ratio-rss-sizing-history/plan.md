# Per-command CPU-ratio/RSS sizing history build plan

**Status:** Approved
**Feature:** F3 Per-command CPU-ratio/RSS sizing history (#188)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527
**Architecture:** .maestro/docs/features/cpu-lease-broker/F3-per-command-cpu-ratio-rss-sizing-history/architecture.md@b7af9b5
**UX:** none — the feature folder has no ux.md. Architecture **User-visible:** no. No sign-off sheet, seed data, accounts, flags, or services.
**QA plan:** .maestro/docs/features/cpu-lease-broker/F3-per-command-cpu-ratio-rss-sizing-history/qa-plan.md@1e2ab6c

## Global constraints

- Work test first. Task 1 writes a failing test for every automated scenario S1–S12 before production code changes. Later tasks make those tests pass. Leave the new `F3 S<n>` assertions as Task 1 wrote them. Preserve the approved PRD, architecture, and QA contracts.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. Runtime dependencies stay `yaml`, `zod`, and `@modelcontextprotocol/server`. Dev dependencies stay `typescript` and `@types/node`. No native modules.
- `process.env` is read only in `src/config/` and `src/runner/` (and the existing out-of-process OpenCode entry point). Everything else receives `env`, a clock, a probe, or a `TreeReader` as arguments. The sampler, the store, and `src/lease/` do not read `process.env`. The CLI `_sample` handler uses the `env` already passed into `main`, the same way `_lease` uses `io.env`.
- Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries. Never edit, reorder, remove, or reuse an id. F4 (#189) adds its own migration, so F3's id is appended after whatever entry is last on the branch at implementation time, including an F4 id that landed first. On this branch the current last id is `2026-11-07-run-lease-wait`. Prefer the new id `2026-11-10-command-samples` when that string is unused. If it is taken, pick a different unused id and still append it last. Do not edit F1's `leases.db` schema and do not store samples there.
- Tests never call a real model CLI or a real cmux or herdr session, and they never touch the developer's real `~/.maestro`. Use `makeProject` (its `ctx.env.HOME` is the temp repo), a fake clock, and an injected `TreeReader` or `fits`. The only real process is S12's `sh -c 'sleep 0.1'`. Run tests with `npm run test:file -- <files>` (never bare `node --test`). A task that changes a signature or a stored type also runs `npm run typecheck`. `npm run test:quiet` is the full suite. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`.
- The full suite is red after Task 1 by design: every new `F3 S<n>` test fails until the later task that covers it. Each later task's gate is its own covered scenarios, plus the previously green tests in the files it runs, via `npm run test:file`. Those runs introduce no new failures outside the F3 scenarios a later task still owns. `npm run test:quiet` is green after Wave 3 (Tasks 4 and 5, the last code tasks) and before Task 6 starts.
- Sibling ownership. F2 (#187) owns `src/routing/probe.ts`, `src/lease/admission.ts`, and the `fits` wiring in `gate.ts` `deps()` and `db.ts`. F3 does not edit those. F3 only changes the two `rssBytes` arguments in `leaseThenHost` and `ensureWaiter`. Today's `deps().fits` ignores `rssBytes` and sums widths; leave that predicate for F2. F2 reads `estimatedRssBytes` as the caller-supplied `size.rssBytes` and does not estimate it again. F4 (#189) owns priority and grant ordering. F3 stores the `priority` argument it already receives and does not reorder waiters. F11 (#196) owns the broker location, permissions, and threshold write-up in `docs/setup.md`. Task 6 adds only the F3 measurement note under the existing host-lease section.
- Sampling is not conditional on a lease. A prefix with no `MAESTRO_LEASE_CAPACITY`, and a future F8 opt-out prefix, still samples every command the wrapper actually executes. A reused test log is not executed and gets no sample. `src/runtimes/env.ts` stays an allowlist; do not add sample or lease names to it. Sample variables are placed on the prefix process by `src/runner/` and removed before the command and before worker `exec`.
- No setup assets. Every QA scenario is automated and not user-facing. Tests create and delete their own temporary project, store, and child process. Do not add a sign-off script, a seed file, a throwaway account, or `.maestro/signoff/*.local.json`.
- `Tier: pool` means omit a tier override so routing balances runtimes. Tasks in one wave are independent and have disjoint Files lists. The controller reviews each diff with the reviewer role before commit. Name every new F3 test `F3 S<n> …` so it does not collide with `F1 S<n>` or older `S<n>` titles.

## Waves

Wave 1 is Task 1 alone. Wave 2 builds the checkout store API and the process sampler in parallel: they share no files, and the sampler writes an artifact instead of opening `maestro.db`. Wave 3 sizes leases from that store and instruments the prefix, still file-disjoint: sizing reads `commandSamples` and does not import the sampler, and the wrapper imports artifacts through the store API without editing `src/lease/`. Wave 4 is the operator note, after the code is green. Dependencies, rather than the wave number alone, determine readiness.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/store/command-samples.test.ts, test/runner/sample.test.ts, test/runner/sample-proc.test.ts, test/lease/size.test.ts, test/lease/gate.test.ts, test/runner/sample-import.test.ts, test/dispatch/prepare.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12

Write one failing `test()` per automated scenario, titled `F3 S<n> <short name>`, in the file the QA plan names. S4 and S10 are split into the titles below because later tasks turn the halves green at different times. Use `makeProject`, a fake clock, and an injected reader or `fits`. Do not open the developer's real home, and do not spawn a model CLI, cmux, or herdr. Do not change production code to make the tests pass. A missing export, a failing assertion, or a `complete: false` artifact the importer refuses is the expected result. `test/dispatch/prepare.test.ts` already covers F1 lease brackets and the #165 reuse test; add F3 tests beside them and do not rewrite those assertions.

Assert the architecture's assumption checks inside these tests. Run `npm run test:file --` with every file listed here, record the failure against each scenario id, and give the controller that inventory.

**Execution:** Task 1 stays the only wave-1 plan task. The controller may dispatch these file-disjoint sub-briefs in parallel, then combine the failure inventory. Sub-briefs do not edit each other's files.

- **1a — checkout history:** `test/store/command-samples.test.ts`. Cover `F3 S1 checkout command samples`. Append one complete sample for a setup command and one for a test command whose text is the same after trim-and-collapse (`"  echo   hi "` and `"echo hi"`). `recent` for kind `setup` does not return the test row, and the reverse. The project `maestro.db` holds both. Opening the F1 lease path (`leaseDbPath` under the temp `HOME`) does not create a `command_samples` table and does not store either sample. A second append of the same `(run_id, attempt_n, command_index)` leaves one row and does not replace the first payload.
- **1b — sampler:** `test/runner/sample.test.ts` and `test/runner/sample-proc.test.ts`. Cover `F3 S2 summed live RSS`, `F3 S3 reaped child and PID reuse`, `F3 S3 darwin ps snapshot`, `F3 S4 incomplete reads and failed command`, `F3 S4 darwin ps incomplete`, `F3 S4 killed sampler`, and `F3 S12 proc smoke`. Drive the sampler with a fake `TreeReader` and clock except S12. S2 uses two children alive at the same poll and asserts peak RSS is the max of the summed live-tree RSS, not the larger single process and not the sum of per-process peaks. S3 reaps a child between polls and counts that child's CPU once through the surviving ancestor, then reuses the pid with a different start token and does not join it to the old tree. `F3 S3 darwin ps snapshot` and `F3 S4 darwin ps incomplete` inject `ps` stdout into the Darwin reader and do not run real `ps`. A valid fixture parses pid, ppid, start token, user CPU, system CPU, and RSS, and a later snapshot that omits a previously seen child keeps that child's last-seen CPU. An unparseable fixture and a failed read each leave `complete: false` and do not store zero CPU or zero RSS as a measurement. S4's tree-read test keeps an invalid or failed tree read out of any complete artifact, and a command that exits nonzero still writes `complete: true` with the measured numbers. S4's killed-sampler test stops before the atomic rename and leaves no `.sample.<i>.json`. S12 spawns only `sh -c 'sleep 0.1'` under the Linux reader. When `/proc/self/stat` is missing, skip S12 with that reason. Do not start any other process.
- **1c — sizing and admission RSS:** `test/lease/size.test.ts` and `test/lease/gate.test.ts`. Cover `F3 S5 defaults and last-ten median`, `F3 S6 prefix maxima`, `F3 S7 ceil at the boundary`, and `F3 S8 admission RSS`. S5 feeds 0, 2, 3, 10, and 11 samples: fewer than 3 selects CPU ratio `1.0` and RSS `1073741824`; 3 and 10 use every row; 11 uses only the ten highest ids. An even window averages the two middle values. A reader that throws selects the same defaults. S6 sizes a two-command prefix as the max of the per-command median ratios and, separately, the max of the per-command median RSS values. The same text as `setup` and as `test` reads two histories. Changing only `wall_ms` does not change the sized ratio or RSS, and `medianWall` still returns the wall median. S7 keeps ratios `0.9`, `1.1`, and `1.9` distinct on the sizing result and asserts request widths `1`, `2`, and `2` (`max(1, ceil(ratio))`). A fractional RSS median rounds up to an integer byte. S8 runs `leaseThenHost` and `ensureWaiter` with an injected `leaseDeps.fits` that records the request. Both paths pass a median-derived `rssBytes` when the injected history has at least three samples, and `1073741824` when it has fewer. `ensureWaiter` must be set up with a dead holder so it does not return before admit. Do not assert F2's memory predicate.
- **1d — import and wrapper:** `test/runner/sample-import.test.ts` and `test/dispatch/prepare.test.ts`. Cover `F3 S4 incomplete artifact ignored`, `F3 S4 failed command imports`, `F3 S9 retry and reject`, `F3 S10 no-capacity sampling`, `F3 S10 reused test log appends no sample`, `F3 S11 wrapper compatibility`, and `F3 S11 bare worker has no sample env`. `F3 S4 failed command imports` writes a complete artifact whose command exited nonzero and asserts one `command_samples` row with that exit code and the measured CPU and RSS. `F3 S4 incomplete artifact ignored` asserts a `complete: false` artifact adds no row. S9 writes a complete artifact, imports it, interrupts, and imports again: one row, same payload. A malformed file, a run or attempt mismatch, a path outside the attempt's runs directory, and `complete: false` add no row and do not change an existing row. The executed prefix is an ordered list; an artifact whose kind and command text match a different index, or whose command merely equals some other entry of the same kind, adds no row. S10 sets no lease capacity, runs a prefix, and asserts a sample row for the executed command and no lease file. The reuse test, beside the existing #165 test, copies a completed test log and asserts the test sample count stays unchanged; setup or prepare in that prefix may still sample. S11 runs `SCRIPT` and `TEST_SCRIPT` through `withPrepare` the way the existing prepare tests do. Assert command order, prepare output, the prepare-failure line, the test-exit line, the command's exit status, worker `exec`, and that the command and the worker see none of `MAESTRO_SAMPLE_NODE`, `MAESTRO_SAMPLE_MAIN`, `MAESTRO_SAMPLE_RUN`, `MAESTRO_SAMPLE_ATTEMPT`, or `MAESTRO_SAMPLE_CHECKOUT`. `F3 S11 bare worker has no sample env` uses an attempt with no setup, prepare, or test command, so `withPrepare` returns the worker argv unchanged. Drive `runAttempt` with those five names already on the attempt env and assert the spawned env has none of them.

### Task 2. Store command samples in the checkout database

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts, test/store/migrations.test.ts
**Covers:** S1

Append one migration after the current last entry. Do not edit `2026-11-07-run-lease-wait` or any earlier id. Create `command_samples` with an auto id and only complete samples (the artifact's complete flag is not a column). Normalize `command` on write with trim and collapse of each whitespace run to one space, the same rule as `src/lease/size.ts` and `src/lease/db.ts` (the `trim().replace(/\s+/g, " ")` expression). Do not edit `src/lease/db.ts` to share the helper. Do not lowercase.

```sql
CREATE TABLE command_samples (
  id INTEGER PRIMARY KEY,
  checkout TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('setup', 'prepare', 'test')),
  command TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt_n INTEGER NOT NULL,
  command_index INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  wall_ms INTEGER NOT NULL,
  cpu_ms INTEGER NOT NULL,
  cpu_ratio REAL NOT NULL,
  peak_rss_bytes INTEGER NOT NULL,
  exit_code INTEGER,
  exit_signal TEXT,
  method TEXT NOT NULL,
  UNIQUE (run_id, attempt_n, command_index)
);
CREATE INDEX command_samples_identity ON command_samples (checkout, kind, command, id DESC);
```

`cpu_ratio` stays fractional. `wall_ms`, `cpu_ms`, and `peak_rss_bytes` are integers. `method` is `linux-proc` or `darwin-ps`.

Add `commandSamples` on `Store` and implement it in `openStore`. `append` is idempotent on `(run_id, attempt_n, command_index)`: the second call returns the existing row and does not update its payload. `recent(checkout, kind, normalizedCommand, limit = 10)` returns those rows ordered by `id DESC`. `medianWall(checkout, kind, normalizedCommand)` returns the median of `wall_ms` over that same window, averaging the two middle values when the count is even, and `undefined` when no row matches. This task does not open `leases.db` and does not import artifacts.

In `test/store/migrations.test.ts`, stop treating `migrations.at(-1)` as `2026-11-07-run-lease-wait`. Look that id up by name for the F1 lease-wait rebuild tests. Point the last-id assertion at the id this task appends, and assert `2026-11-07-run-lease-wait` is still present and earlier. Rebase the last-id assertion if F4's migration is already last when this task starts; F3's id remains the new last id.

`F3 S1` goes green here. Run `npm run test:file -- test/store/command-samples.test.ts test/store/migrations.test.ts` and `npm run typecheck`. Other F3 tests stay red.

### Task 3. Sample the process tree and register hidden `_sample`

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/runner/sample.ts, src/runner/sample-linux.ts, src/runner/sample-darwin.ts, src/runner/procs.ts, src/cli/args.ts, src/cli/main.ts
**Covers:** S2, S3, S4, S12

Add the sampler in `src/runner/sample.ts`. It does not read `process.env`, does not open a database, and does not import `src/store/` or `src/lease/`. Tests pass a `TreeReader` and a clock. Production CLI wiring passes the platform reader.

```ts
type ProcessIdentity = { pid: number; start: string };
type TreeNode = {
  identity: ProcessIdentity;
  ppid: number;
  utime: number; stime: number; cutime: number; cstime: number;
  rssBytes: number;
};
type TreeSnapshot = { nodes: TreeNode[] };
type TreeReader = { read(root: ProcessIdentity): TreeSnapshot | { error: string } };
```

`read` returns the root and currently live descendants. CPU counters are cumulative. `rssBytes` is already bytes.

Poll immediately after spawn, then about every 250 ms, then once after the child exits. The interval and the clock are injected. Spawn `sh -c <command>` with `/dev/null` stdin, the given cwd, inherited stdout and stderr, and a child env that has dropped `MAESTRO_RUN_TOKEN`, the four `MAESTRO_LEASE_*` names, and the five `MAESTRO_SAMPLE_*` names. Do not call `setsid` or `detached: true`; the command stays in the prefix process group so F1 stop and timeout still reach it. Return the child's exit status. A signal maps to `128 + signal number`, and the artifact records `exit_signal`. A nonzero exit with the sampler still alive is a complete sample.

On each poll, peak RSS is the maximum, across polls, of the sum of `rssBytes` over nodes live at that poll. CPU ratio is `cpu_ms / wall_ms` with the monotonic spawn-to-exit wall clamped to at least 1 ms. The ratio is finite and nonnegative. A negative CPU delta or an invalid RSS makes the artifact `complete: false`. Do not clamp those values into a usable sample.

Linux (`sample-linux.ts`), method `linux-proc`. Parse `/proc/<pid>/stat` with the same comm-aware split as `procStart` in `src/runner/procs.ts` (fields resume after the last `)`). Keep `procStart` and `bootId` behavior. Field 4 is ppid, 14 utime, 15 stime, 16 cutime, 17 cstime, 22 starttime, 24 rss in pages. Convert pages with an injected page size and ticks with an injected clock-tick rate. Production reads `getconf PAGE_SIZE` and `getconf CLK_TCK` once; if either fails, the read is an error, not a guessed zero. Identify a node by `(pid, starttime)`. A reused pid with a different start token is a different process. At each poll, cumulative CPU is the sum over currently live nodes of `utime + stime + cutime + cstime`. A live parent's `cutime`/`cstime` already includes children it reaped, so do not add those children again. When a node disappears, keep its last inclusive counter only if no surviving ancestor will account for it, and replace that provisional value once an ancestor reports the reaped time. Keep tracking a descendant seen before even if its parent link changes, and stop tracking it after it exits. A failed `/proc` read returns `{ error }` and the sample stays incomplete.

macOS (`sample-darwin.ts`), method `darwin-ps`. Run `ps` with explicit columns for pid, ppid, user CPU, system CPU, RSS, and a start token (put the space-containing start column last). Parse times without a new dependency. The `ps` invocation is injected so tests pass fixture stdout or a failure and never spawn `ps`. There is no reaped-child counter: keep the maximum last-seen CPU of exited descendants plus the current live nodes, so a child that exits between polls is not dropped if it was seen. A child born and reaped entirely between polls can be missed; do not invent its time. A failed or unparseable `ps` marks the sample `complete: false` and does not write zero CPU or zero RSS into the measurement. This undercount is documented in Task 6, not papered over here. `F3 S3 darwin ps snapshot` and `F3 S4 darwin ps incomplete` go green with the other sampler tests.

Write `<attempt-log-without-.jsonl>.sample.<index>.json` via a same-directory `*.tmp` file and `rename`, mode `0600`. The artifact holds version `1`, run id, attempt number, checkout, kind, command, command index, wall start and end, `wall_ms`, `cpu_ms`, `cpu_ratio`, `peak_rss_bytes`, exit code, exit signal, method, and `complete`. The importer ignores the temp name. If the sampler is killed before rename, no final file exists. The sampler does not append to the prepare or test logs.

Register hidden `maestro _sample` in `src/cli/args.ts` and `src/cli/main.ts`, same class as `_lease`, omitted from `USAGE`. Flags: `--kind setup|prepare|test`, `--index <n>`, `--artifact <path>`, `--run <id>`, `--attempt <n>`, `--checkout <path>`, then `--` and the command. The handler picks the platform reader, passes `io.env` through, and exits with the child's status. It does not call `loadConfig`. `F3 S4 incomplete artifact ignored` stays red until Task 5.

`F3 S2`, `F3 S3` including `F3 S3 darwin ps snapshot`, the sampler halves of `F3 S4` including `F3 S4 darwin ps incomplete`, and `F3 S12` go green here. `F3 S4 incomplete artifact ignored` and `F3 S4 failed command imports` stay red until Task 5. Run `npm run test:file -- test/runner/sample.test.ts test/runner/sample-proc.test.ts --test-name-pattern 'F3 S'` and `npm run typecheck`.

### Task 4. Size a prefix from recent medians and pass RSS into both admissions

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/lease/size.ts, src/lease/gate.ts
**Covers:** S5, S6, S7, S8

Replace F1's width placeholder in `src/lease/size.ts`. Remove the `DEFAULT_LEASE_WIDTH` export. Export `DEFAULT_LEASE_CPU_RATIO = 1.0` and change `DEFAULT_LEASE_RSS_BYTES` from `0` to `1_073_741_824`. Those two names are the F2/F3 interface. F2 may import `DEFAULT_LEASE_RSS_BYTES`. No other file imports `DEFAULT_LEASE_WIDTH` today.

```ts
type HistorySample = { id: number; wallMs: number; cpuRatio: number; peakRssBytes: number };
type HistoryReader = (identity: { checkout: string; kind: "setup" | "prepare" | "test"; command: string }) => HistorySample[];
function sizePrefix(
  commands: { kind: "setup" | "prepare" | "test"; command: string }[],
  checkout: string,
  read: HistoryReader,
): { cpuRatio: number; rssBytes: number; commands: { kind: "setup" | "prepare" | "test"; command: string }[] };
```

Normalize each command before the lookup. Sort each identity's rows by `id` descending and keep ten. Fewer than three rows, or a throw from `read`, selects the two default constants. Three or more: median of `cpuRatio` and median of `peakRssBytes` over that window. An even count averages the two middle values. `rssBytes` on the result is that median rounded up to an integer byte. `cpuRatio` on the result stays fractional. A prefix uses the maximum of its commands' ratios and, separately, the maximum of their RSS values. An empty command list returns the defaults and does not call `read`. `medianWall` stays on the store from Task 2; `sizePrefix` does not read wall time. Do not edit `src/lease/db.ts`.

In `src/lease/gate.ts`, build the reader from `ctx.store.commandSamples.recent` for `run.checkout`. Call it before `admit`, and do not hold a lease transaction across the history read. Pass `rssBytes: size.rssBytes` into both `admit` calls (the `leaseThenHost` call and the `ensureWaiter` call). Stop passing `DEFAULT_LEASE_RSS_BYTES` there. Set `width` to `Math.max(1, Math.ceil(size.cpuRatio))` at those two call sites only. Leave `priority` as the argument `leaseThenHost` already accepts, and leave `ensureWaiter`'s `priority: 0`. Leave `deps().fits` and every function in `src/lease/db.ts` unchanged, including the existing `lease wider than capacity` rejection. A history failure uses the defaults and must not throw out of admission and must not add a user-facing stderr line. `commandsFor` stays as it is: a reusable test log omits the test command, so that command is not sized and is not sampled.

`F3 S5`, `F3 S6`, `F3 S7`, and `F3 S8` go green here. Run `npm run test:file -- test/lease/size.test.ts test/lease/gate.test.ts --test-name-pattern 'F3 S'` and `npm run typecheck`.

### Task 5. Sample inside the prefix and import artifacts on the runner tick

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2, Task 3
**Files:** src/dispatch/prepare.ts, src/dispatch/launch.ts, src/runner/run.ts, src/runner/sample-import.ts, src/dispatch/resume.ts, src/dispatch/status.ts, test/dispatch/prepare.test.ts
**Covers:** S4, S9, S10, S11

This task does not edit `src/lease/gate.ts`, `src/lease/size.ts`, `src/cli/main.ts`, or `src/runner/procs.ts`.

In both `SCRIPT` and `TEST_SCRIPT`, when `MAESTRO_SAMPLE_NODE` is set, copy `MAESTRO_SAMPLE_NODE`, `MAESTRO_SAMPLE_MAIN`, `MAESTRO_SAMPLE_RUN`, `MAESTRO_SAMPLE_ATTEMPT`, and `MAESTRO_SAMPLE_CHECKOUT` into shell locals, then invoke Task 3's `_sample` once per setup, prepare, and test command. Use the lease executable shape: `"$sample_node" "$sample_main" _sample …` when the main local is non-empty, otherwise `"$sample_node" _sample …`. Pass `--kind`, `--index`, `--artifact`, `--run`, `--attempt`, `--checkout`, then `--` and the configured command. Redirect the sampler's stdout and stderr to the prepare or test log the way the command is redirected today, so the sampler's inherited descriptors are that log. When `MAESTRO_SAMPLE_NODE` is unset, the scripts keep today's direct `sh -c` behavior and the existing prepare tests stay green.

The command subshell unsets the five sample names together with `MAESTRO_RUN_TOKEN` and the four lease names, then execs the command only when the sampler is not used. The sampler itself applies that same sanitized env to its child. Before worker `exec`, unset the five sample names. Keep the prepare-failure line, the test-exit line, command order, exit status, the single lease bracket, and the final `exec`. A sampler that cannot be started fails that command through the existing failure line and writes no complete sample. A sampler exit status is the command's status, including a nonzero test that still prints `maestro test exit <code>`.

Give `withPrepare` an optional kinds list. Each prepare-string defaults to kind `prepare`. `buildAttempt` in `src/dispatch/launch.ts` passes `setup` for `workflow.setup_command` and `prepare` for each role `prepare` entry. The test command's kind is `test` and its index is the number of setup and prepare commands. The artifact path is `sampleArtifactPath(logPath, index)`, beside the attempt log, using the same `.jsonl` strip as `prepareLogPath`. When `buildAttempt` builds a prefix, it also writes the ordered executed list to `<attempt-log-without-.jsonl>.prefix.json` (mode `0600`). That list is the setup command when `tags.setup === "true"`, then each role `prepare` entry in order, then the test command when `tags.test === "true"` and this attempt did not take the #165 reuse path. A reused test is absent. An attempt with no host command writes no prefix file. Update the existing setup-order argv equality in `test/dispatch/prepare.test.ts` so both sides pass kinds `["setup", "prepare"]`. Do not change its meaning, and do not change the F1 lease assertions or the #165 assertions except where Task 1 added F3 tests. Leave Task 1's `F3 S<n>` assertions as written.

In `src/runner/run.ts`, set the five sample variables on the spawn env only when the attempt argv is a wrapped prefix (`withPrepare` included at least one setup, prepare, or test command). Take the node and main path from `RunOpts.self` when a test passes it, otherwise `process.execPath` and the `main.ts` / `main.js` path computed the way `MAIN_FILE` is computed, without importing `src/cli/context.ts` (that import pulls `src/routing/probe.ts`, which F2 owns). `MAESTRO_SAMPLE_RUN` is the run id, `MAESTRO_SAMPLE_ATTEMPT` is the attempt number, and `MAESTRO_SAMPLE_CHECKOUT` is `run.checkout`. Wrapping does not depend on a lease. When `withPrepare` returned the worker argv unchanged, spawn with the attempt env and strip `MAESTRO_SAMPLE_NODE`, `MAESTRO_SAMPLE_MAIN`, `MAESTRO_SAMPLE_RUN`, `MAESTRO_SAMPLE_ATTEMPT`, and `MAESTRO_SAMPLE_CHECKOUT` if they are already present. `spawn` today passes `attempt.env` alone; apply that merge or strip on the object passed to the child. Do not put the names in `workerEnv`. `F3 S11 bare worker has no sample env` goes green here.

Add `importAttemptSamples(store, run, attempt)` in `src/runner/sample-import.ts`. Call it at the start of `runAttempt`, from the existing monitor tick, and from the child-exit path. Also call it from `resume` and `status` when they load an attempt, so a runner that died after rename and before import retries on the next inspection. Swallow store-busy and validation failures. Do not change the command's exit status, the run status, or the status JSON when import fails. Import only a final `.sample.<index>.json` under that attempt's runs directory. Require version `1`, `complete: true`, finite nonnegative `wall_ms`, `cpu_ms`, `cpu_ratio`, and `peak_rss_bytes`, and method `linux-proc` or `darwin-ps`. Take `checkout` from the persisted run. Reject the file when its checkout, run id, or attempt number disagrees. Reconstruct the ordered executed prefix from `<attempt-log-without-.jsonl>.prefix.json` (the list `buildAttempt` froze, with a reused test already omitted). Accept a sample only when `command_index` selects an entry in that list and both `kind` and the normalized command equal that entry. A same-kind command stored at another index, or a command that merely matches some other entry of that kind, is rejected and does not change an existing row. Do not drop an executed test because `testLogPath` exists at import time; the prefix file is the record of what ran, and a finished test log is expected after a real test. A missing or malformed prefix file imports nothing. A missing sample file is not a sample. A complete artifact for a command that exited nonzero is imported, including its exit code and measured CPU and RSS (`F3 S4 failed command imports`). Write through `store.commandSamples.append`. Never open `leases.db`.

`F3 S4 incomplete artifact ignored`, `F3 S4 failed command imports`, `F3 S9`, `F3 S10`, and both `F3 S11` tests go green here. This task and Task 4 are the last code tasks. Run `npm run test:file -- test/runner/sample-import.test.ts test/dispatch/prepare.test.ts --test-name-pattern 'F3 S'` and the rest of `test/dispatch/prepare.test.ts` so the F1 prepare tests stay green, then `npm run typecheck`. After Task 4 and Task 5 have both landed, run `npm run test:quiet`. The full suite is green before Task 6 starts.

### Task 6. Document the macOS measurement limit

**Role:** tech-writer
**Tier:** pool
**Wave:** 4
**Depends on:** Task 4, Task 5
**Files:** docs/setup.md
**Covers:** none

Docs only. Do not change `src/` or tests, and do not re-run the suite. Start only after Wave 3 has left `npm run test:quiet` green.

Under the existing `### Host-side command leases` section, add a short subsection for per-command sizing. State the verified behavior, in the doc's current voice:

- Samples live in the checkout's `.maestro/maestro.db`, keyed by checkout, command kind (`setup`, `prepare`, or `test`), and the normalized command. They are not in the per-user lease database.
- Fewer than three complete samples size a command as CPU ratio 1.0 (lease width 1) and 1 GiB RSS. Three or more use the median over the last ten samples. A prefix takes the max CPU ratio and the max RSS across its commands because they run one after another. Width is `max(1, ceil(ratio))`. Median wall time is kept for later reporting and is not a size.
- A reused host test log adds no test sample. A command that exits nonzero still counts when its measurement completed.
- Linux reads `/proc` and includes reaped children once. macOS `ps` has no reaped-child counter, so a child that starts and exits between polls can be missed. Both platforms sample about every 250 ms, so a short RSS spike can be missed. Say this as a known limit of macOS leasing, not as a defect to patch around.

Do not document F1's database path, permissions, or format version beyond what that section already says, and do not document F2's admission threshold. Those belong to F11. Do not add a setup script or a sign-off fixture.
