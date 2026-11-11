# Opt-out baseline cohort and load-failure tag build plan

**Status:** Draft
**Feature:** F8 Opt-out baseline cohort and load-failure tag (#193)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c669c34ae83a437a3d10d6630522b948be7f
**Architecture:** .maestro/docs/features/cpu-lease-broker/F8-opt-out-baseline-cohort-and-load/architecture.md@fe4cb6c
**UX:** .maestro/docs/features/cpu-lease-broker/F8-opt-out-baseline-cohort-and-load/ux.md@2dd4c52 (Approved). **User-visible:** yes — cohort/identity/load-failure fields on dispatch/status/wait reports.
**QA plan:** .maestro/docs/features/cpu-lease-broker/F8-opt-out-baseline-cohort-and-load/qa-plan.md@582015f

## Global constraints

- Work test first. Task 1 writes a failing test for every automated scenario S1–S15, S17, S18 before any production code changes. Later tasks make those tests pass in the files named below. Leave Task 1's `F8 S<n>` assertions as written; later tasks only add production code or, where the architecture explicitly calls for a second migration, a further migration entry.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. Only `src/config/` and `src/runner/` read `process.env`. Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries; never edit, reorder, remove, or reuse an id. The current last id on this branch is `2026-11-10-command-samples`; append `2026-11-11-cohorts` (Task 2) and, later, `2026-11-11-load-failure` (Task 5) after it, in that order. If either string is already taken when a task starts, pick a different unused id and still append it last at that time.
- Tests never call a real model CLI or a real cmux/herdr session, and never touch the developer's real `~/.maestro`. Use `makeProject`, a fake clock, and injected `HostProbe`/host/mux fakes. Run tests with `npm run test:file -- <files>` (never bare `node --test`). A task that changes a stored type or an exported signature also runs `npm run typecheck`. `npm run test:quiet` is the full suite. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`.
- The full suite is red after Task 1 by design: every new `F8 S<n>` test fails until the task that turns it green. Each later task's gate is its own covered scenarios plus the previously green tests in the files it runs, via `npm run test:file`. `npm run test:quiet` is green after Task 6 (the last code task) and before Task 7 (the sign-off harness) starts.
- Coordination with F5 (#190, not yet merged into this branch): F5 changes the two `sizePrefix` call sites in `src/lease/gate.ts` (a type cast) plus `src/lease/size.ts` and `src/lease/db.ts`. F8 must not edit `src/lease/size.ts` or `src/lease/db.ts`. F8's `gate.ts` edits are a localized branch inserted before the existing `sizePrefix`/`admit` calls (an early return for a baseline run), not a rewrite of those calls, so a later rebase onto F5 stays a small, easy conflict. Do not touch `deps().fits`/`hostProbe` wiring beyond what F8 needs.
- Name every new F8 test `F8 S<n> …` so it does not collide with `F1`–`F4`/older `S<n>` titles in the same files. Tier `pool` means omit a tier override. Tasks in one wave are independent and have disjoint Files lists; the controller reviews each diff with the reviewer role before commit.
- No feature flag, CLI option, or config field is added. `BASELINE_MIN_SAMPLES = 5` and `BASELINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000` are constants beside the selector, not config.

## Waves

Wave 1 is Task 1 alone. Wave 2 builds the two independent, file-disjoint primitives the rest of the feature wires together: the checkout-store cohort/cursor/history API (Task 2) and the pure load-trail/verdict logic plus the runner's trail recorder (Task 3) — neither touches the other's files. Wave 3 (Task 4) wires cohort selection into dispatch and the lease gate, and adds the cohort report fields; it depends on Task 2 and touches `src/lease/gate.ts`/`src/dispatch/launch.ts`/`src/dispatch/report.ts`, so it cannot run beside a task that also touches those files. Wave 4 (Task 5) depends on both Task 3 (the trail/verdict logic) and Task 4 (because it edits `src/dispatch/launch.ts` and `src/dispatch/report.ts` again, after Task 4's edits land) to wire the failure-instant capture and the persisted verdict into the concluding path. Wave 5 (Task 6) is the F9-scope exclusion check once everything else is green — folded into Task 5 instead, since it only asserts the report contract Task 5 already finishes. Wave 5 (Task 6 proper) is the sign-off harness, after `npm run test:quiet` is green.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/cohorts.test.ts, test/store/migrations.test.ts, test/lease/gate.test.ts, test/dispatch/prepare.test.ts, test/lease/size.test.ts, test/runner/load-failure.test.ts, test/dispatch/report.test.ts, test/store/cohorts.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S17, S18

Write one failing `test()` per automated scenario, titled `F8 S<n> <short name>`, in the file the QA plan names (`test/lease/cohorts.test.ts` and `test/store/cohorts.test.ts` are new files). Use `makeProject`, a fake clock, and an injected `HostProbe`/fake mux/host where a scenario needs one. Do not spawn a model CLI, cmux, or herdr, and do not open the developer's real home. Do not change production code to make these pass. A missing export or a failing assertion is the expected result.

- **S1–S3, S8 (`test/lease/cohorts.test.ts`):** drive the store cohort API directly (`Store.cohorts.selectAndInsertRun`, the cursor/full-filling state, `Store.cohorts.history`) once Task 2 exists as a type; until then these assert against the not-yet-exported names. Cover: alternating fill until five complete samples per cohort in the trailing, inclusive 14-day window (S1); an expired sample (crossing the window with a fake clock) reopening fill, full-to-filling cursor reset to baseline, and a failed run consuming a turn without advancing the sample count (S2); two concurrent `selectAndInsertRun` calls for the same identity serializing count/cursor/run-insert in one `BEGIN IMMEDIATE` and receiving successive turns (S3); and a mixed/overlapping two-identity prefix picking the first underfilled identity in execution order, with incidental samples on the secondary identity and eventual eligibility (S8).
- **S5 (`test/store/migrations.test.ts`):** assert the migration appended after `2026-11-10-command-samples` adds `runs.cohort`/`runs.cohort_identity` and `command_samples.cohort`, all defaulting existing rows to `'brokered'`, and that the prior last-id assertion still finds `2026-11-10-command-samples` present and earlier. Do not touch the F1/F3/F4 migration assertions.
- **S4, S6, S9 (`test/lease/gate.test.ts`, `test/dispatch/prepare.test.ts`):** S4 asserts a retry, fallback attempt, resume, and waiter recovery all read back the run's persisted `cohort` rather than selecting again. S6 asserts a baseline-cohort attempt never calls `admit`/opens `leases.db`/enters `waiting_lease`, still runs the normal host path, and still writes complete F3 samples. S9 asserts an empty or reused-only prefix never enters the selector (no cohort sample opportunity) and keeps today's no-lease path.
- **S7 (`test/lease/size.test.ts`):** add one `F8 S7` assertion that `sizePrefix`'s newest-ten combined-cohort median and the F1/F3 fallback constants are unaffected by samples now carrying a `cohort` field. This may already pass once Task 2's type lands, since Task 2 does not change `size.ts`; keep it as a named regression guard.
- **S10 (`test/runner/load-failure.test.ts`, new):** test the pure load-verdict function (Task 3) against a fake trail: strict `load1 > threshold` at exactly the failure instant and inside the inclusive 60-second lookback is `true`/`above_threshold`; equal is `false`/`below_threshold`; an empty eligible window is `no_eligible_reading`; an invalid (non-finite/negative) load or threshold reading is excluded and, if nothing else qualifies, `invalid_reading`; a reading outside the window (including a late recovery reading after `failureAt`) is excluded.
- **S11–S13, S18 (`test/dispatch/report.test.ts`):** S11 asserts the three eligible terminal outcomes (`timeout`, `never_started`, an unstarted `host failed:`) get a resolved `load_failure` verdict and every other terminal outcome (`stopped`, a generic `error`, pane closure, a signal, a lease-admission failure) gets `{ attributable: false, reason: "ineligible_outcome", failureAt: null }`. S12 asserts a `done` report has no `load_failure` key at all. S13 asserts the verdict, `failureAt`, and `matchingReading` are identical across a status read, a second status read, and the terminal wait report (idempotent finalization). S14 asserts dispatch/status/wait reports carry `cohort` and `cohort_identity` (string or JSON `null`) once a run has a host prefix, and that a no-prefix run has neither key. S15 asserts a baseline report has `lease_wait_s: 0` and no lease-wait interval. S18 asserts the additive `Report` contract (cohort/cohort_identity/load_failure only) adds no F9 rate, throughput, qualification-count, or aggregate field.
- **S17 (`test/store/cohorts.test.ts`, new):** assert `Store.cohorts.history(identity, asOf)` returns `samples`/`terminalRuns`/`taggedFailures` (not precomputed F9 rates), with a terminal run counted once per identity even across retries, and that it exposes enough (lease-wait totals, final status, verdict) for an F9-style denominator without adding any F9 presentation here.

Run `npm run test:file --` with every file above and record the failure against each scenario id for the controller.

**Execution:** Task 1 stays the only wave-1 plan task. The controller may dispatch file-disjoint sub-briefs in parallel (e.g. the two new cohort files; the gate/prepare pair; load-failure; report.test.ts; migrations.test.ts; size.test.ts) and combine the failure inventory. Sub-briefs do not edit each other's files.

### Task 2. Store cohort selection, cursor, and F9 history query

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts
**Covers:** S1, S2, S3, S5, S7, S8, S17

Append migration `2026-11-11-cohorts` after `2026-11-10-command-samples`. Add:

```sql
ALTER TABLE runs ADD COLUMN cohort TEXT NOT NULL DEFAULT 'brokered' CHECK (cohort IN ('baseline', 'brokered'));
ALTER TABLE runs ADD COLUMN cohort_identity TEXT;
ALTER TABLE command_samples ADD COLUMN cohort TEXT NOT NULL DEFAULT 'brokered' CHECK (cohort IN ('baseline', 'brokered'));
CREATE TABLE cohort_cursors (
  checkout TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('setup', 'prepare', 'test')),
  command TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('filling', 'full')),
  turn INTEGER NOT NULL,
  PRIMARY KEY (checkout, kind, command)
);
```

`command` is normalized the same way `src/lease/size.ts` and `src/store/sqlite.ts`'s existing `command_samples` writer do (`trim().replace(/\s+/g, " ")`); do not lowercase. Every pre-migration run and sample defaults to `'brokered'`, matching the architecture's "default labels pre-F8 history as brokered" decision; never reclassify an existing row.

Add to `Store` (`src/store/store.ts`) and implement in `openStore` (`src/store/sqlite.ts`):

```ts
export type Cohort = "baseline" | "brokered";
export type CohortHistorySample = { endedAt: number; cohort: Cohort };
export type TerminalIdentityRun = { runId: string; cohort: Cohort; createdAt: number; concludedAt: number; status: FinalStatus;
  leaseWaitMs: number; loadAttributable: boolean | null; loadReason: string | null };
export type CohortHistory = { asOf: number; windowStart: number; samples: CohortHistorySample[];
  terminalRuns: TerminalIdentityRun[]; taggedFailures: TerminalIdentityRun[] };

cohorts: {
  /** Picks the decision identity (first underfilled in `commands` order, else none), advances/resets
   * its cursor, and sets `cohort`/`cohortIdentity` on `run` before it is inserted — call inside the
   * same `store.tx` that calls `insertRun`/`insertAttempt`. A `commands` list of length 0 leaves the
   * run's cohort at the type default ('brokered') and selects no identity. */
  selectAndInsertRun(run: Run, commands: { kind: CommandSampleKind; command: string }[], asOf: number): void;
  /** Complete samples and terminal runs for `identity` with `ended_at`/`concluded_at` in
   * `[asOf - BASELINE_WINDOW_MS, asOf]`, per cohort. A run belongs to `identity` when its persisted
   * prefix manifest (see Task 4) includes that command, deduplicated by run id. */
  history(identity: { checkout: string; kind: CommandSampleKind; command: string }, asOf: number): CohortHistory;
};
```

`selectAndInsertRun`'s rule, from the architecture's "Fill a per-identity baseline" and "mixed prefix" decisions: for each command in `commands` (execution order), read that identity's cursor row (absent means `filling`/turn 0) and its complete-sample-and-terminal-run counts per cohort in the trailing 14-day window ending at `asOf` (via the same counting this task's `history` uses); the first identity whose baseline-cohort complete-sample count is below `BASELINE_MIN_SAMPLES` is the decision identity. If none is underfilled, the run is `brokered` with `cohort_identity: null`. For the decision identity: if its cursor is `full` and its baseline count has now dropped below five (age-out), reset to `state: 'filling', turn: 0` and select `baseline`; else while `filling`, alternate by `turn % 2` (`0` → `baseline`, `1` → `brokered`), then increment `turn`, and flip to `state: 'full'` once this selection's resulting baseline count would reach five. Write `run.cohort`, `run.cohort_identity` (the identity rendered as `"<kind>: <command>"`), and the cursor upsert in one transaction. A run with an empty `commands` list (no host prefix) is left at the default `'brokered'`/`null` and the selector does not touch any cursor; Task 4 only calls this when the run has a host prefix. This function does not call `admit` or touch `leases.db`.

`history` counts `command_samples` rows for `(checkout, kind, command)` with `ended_at` in the window, split by `cohort`, for `samples`. For `terminalRuns`, read `runs` whose persisted prefix-identity list (Task 4 stores this on the run; until Task 4 lands, accept it as a constructor-time dependency the sqlite layer reads from a `run_prefix_identities` join table or an inline column — choose whichever keeps `runs` migrations simplest, e.g. a `runs.prefix_identities TEXT` JSON column added in this same migration) includes `identity`, with `concluded_at` in the window; dedupe by run id. `taggedFailures` is the subset of `terminalRuns` with `loadAttributable === true`. Do not compute rates, qualification, or aggregates here (F9's job); `history` exposes raw per-cohort collections only. Store the `loadAttributable`/`loadReason` fields as `null` until Task 5 adds the underlying attempt columns — `history` reads them as `null` for every run until then, which Task 5's own test run re-verifies.

Extend `CommandSampleInput`/`CommandSample` (`src/store/store.ts`) with `cohort: Cohort`, and `append()` writes it. `recent()`/`medianWall()` are unchanged — F3 sizing stays combined-cohort.

`F8 S1`, `S2`, `S3`, `S5`, `S8`, `S17` go green here, and `F8 S7` is confirmed still green. Run `npm run test:file -- test/lease/cohorts.test.ts test/store/cohorts.test.ts test/store/migrations.test.ts test/lease/size.test.ts` and `npm run typecheck`. Other F8 tests stay red.

### Task 3. Load-trail recording and the pure load-verdict function

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/runner/sample.ts, src/lease/load-verdict.ts, src/cli/args.ts, src/cli/main.ts
**Covers:** S10

Add `src/lease/load-verdict.ts`, a pure module with no store/CLI/env imports:

```ts
export type LoadReading = { at: number; load1: number; threshold: number };
export type LoadVerdict = { attributable: boolean; reason: "above_threshold" | "below_threshold" | "no_eligible_reading" | "invalid_reading" | "ineligible_outcome";
  failureAt: number | null; matchingReading?: LoadReading };
export const LOAD_LOOKBACK_MS = 60_000;

/** `eligible` is whether this terminal status/stop_reason is one of the three load-checked outcomes
 * (`timeout`, `never_started`, an unstarted `host failed:`); every other terminal status resolves to
 * `ineligible_outcome` with `failureAt: null` regardless of `trail`/`instant`. */
export function resolveLoadVerdict(eligible: boolean, failureAt: number | null, trail: LoadReading[], instant: LoadReading | null): LoadVerdict;
```

A valid reading has finite nonnegative `load1` and finite positive `threshold`. Build the candidate pool from `trail` plus `instant` (when present), keep only valid readings with `at` in the inclusive `[failureAt - LOAD_LOOKBACK_MS, failureAt]`, and prefer the exceeding one with the highest `load1` when more than one qualifies (`load1 > threshold`, strict). No eligible window (ineligible outcome, or `failureAt === null`, or the pool is empty after filtering) is `no_eligible_reading`; a nonempty window with every reading invalid and none valid is `invalid_reading`; an eligible window with a valid reading but no exceedance is `below_threshold`; any exceedance is `above_threshold` with `matchingReading` set. `matchingReading` is present only when `attributable` is `true`.

Extend `src/runner/sample.ts`'s `sampleCommand` to optionally record a load trail alongside its existing RSS/CPU polling, using an injected probe:

```ts
type HostProbeLike = { load1(): number | null; freeMemBytes?: never };
sampleCommand(input: {
  // ...existing fields...
  loadTrail?: { probe: { load1(): number | null }; threshold: number; onReading: (reading: LoadReading) => void; recordStart?: boolean };
});
```

When `loadTrail` is given: on `recordStart` (first sampled command in a prefix) record one reading immediately; record one reading on each existing poll tick that is at least 1 second (clock time) after the last recorded reading (the 250 ms RSS/CPU poll stays unchanged; load readings are a 1-second-or-slower subsample of it, not a second timer); and record one best-effort instant reading right after the child exits, even when `complete` ends up `false`. A thrown/invalid `probe.load1()` reading is simply not recorded (no synthetic zero). `sampleCommand` does not persist the trail itself; it reports readings through `onReading` so the `_sample` CLI handler can append them.

In `src/cli/main.ts`'s `_sample` case, add a `--load-threshold <n>` flag (wired in `src/cli/args.ts`, required to be a finite positive number when present) carrying the effective threshold the dispatcher already computed (`effectiveThreshold(cfg.leaseCapacity, cores)`), and a `--load-trail <path>` flag naming the attempt-wide trail artifact (`<attempt-log-without-.jsonl>.load.json`, shared across every command in the prefix, not per-command like `--artifact`). Pass `loadTrail: { probe: realHostProbe(), threshold: Number(v.loadThreshold), onReading, recordStart: index === 0 }` into `sampleCommand` when both flags are present; `onReading` appends the reading to the trail file through a same-directory temp-file-plus-rename (read-existing-JSON-array, push, atomic rename), mode `0600`, matching `writeSampleArtifact`'s pattern. Both flags are optional so an older wrapper invocation (or a non-prefix sample) still works with no trail. Wiring the wrapper script (`withPrepare`) and the dispatcher to actually pass `--load-threshold`/`--load-trail` is Task 5's job, once the failure-event capture exists to consume the same artifact; this task only adds the recorder and the pure verdict function.

`F8 S10` goes green here. Run `npm run test:file -- test/runner/load-failure.test.ts test/runner/sample.test.ts` and `npm run typecheck`. Other F8 tests stay red.

### Task 4. Wire cohort selection into dispatch and the lease gate

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/dispatch/launch.ts, src/lease/gate.ts, src/dispatch/report.ts
**Covers:** S4, S6, S9, S14, S15

In `src/dispatch/launch.ts`'s `dispatch()`, inside the existing `store.tx` that calls `buildAttempt`/`checkLease`/`insertRun`/`insertAttempt`: after `buildAttempt` returns `a`, compute the prefix's `commands` the same way `commandsFor` in `gate.ts` does (export `commandsFor` from `gate.ts` for reuse, or recompute from `run.tags`/`role.prepare`/`workflow` inline — prefer exporting `commandsFor`, since F4/F1 already reuse that boundary) and call `store.cohorts.selectAndInsertRun(run, commands, ctx.now())` before `store.insertRun(run)`. An empty `commands` list (no host prefix) leaves the run at its type default and is a no-op call, satisfying S9. Persist the executed prefix's identity list on the run for Task 2's `history()` join (`run.prefixIdentities` or the `runs.prefix_identities` JSON column from Task 2's migration) at the same point `buildAttempt` already writes `<log stem>.prefix.json` — write the same normalized list to the run row so `history()` doesn't depend on a file that a startup failure might not leave behind.

In `src/lease/gate.ts`'s `leaseThenHost`: after computing `commands` and before `sizePrefix`/`openLease`, add `if (run.cohort === "baseline") { try { await hostAttempt(ctx, run, attempt); } catch (error) { await concludeHostFailure(ctx, run); throw error; } return { queued: false }; }`. This mirrors the existing empty-`commands` early return immediately below it and never calls `sizePrefix`, `openLease`, or `admit`. In `ensureWaiter`, a baseline run's attempt never reaches `waiting_lease` (dispatch never sets that status for it), so no change is needed there, but add a defensive early return (`if (run.cohort === "baseline") return;`) so a corrupted/legacy row can't wait on a lease it was never meant to hold. Retries, fallback attempts, and resume (`src/dispatch/wait.ts`'s `rerun`, `src/dispatch/resume.ts`) already read `run.cohort` through `ctx.store.getRun`/the `Run` object passed in; they call `leaseThenHost`/`ensureWaiter` unchanged, so S4's immutability falls out of `Run.cohort` never being reselected after `dispatch()` — verify this with the S4 test rather than adding new code.

In `src/dispatch/report.ts`: add `cohort: Cohort | undefined` and `cohort_identity: string | null | undefined` to `Report` (import `Cohort` from `../store/store.ts`), and have `buildReport` set `cohort: run.cohort` / `cohort_identity: run.cohort_identity ?? null`, but only emit `cohort`/`cohort_identity` keys when the run ever had a host prefix (track this via a `Run` field already set by Task 2 — e.g. `run.cohort_identity !== undefined || <a commands-nonempty marker>`; simplest: emit the two keys whenever `run.cohort` is present on a run that had `commandsFor(...).length > 0`, which `buildReport` can't recompute on its own, so instead have `dispatch()`/the selector mark `run.hadHostPrefix: boolean` — or, simpler still, rely on the migration's default: a no-prefix run's `cohort`/`cohort_identity` are never written by the selector and stay at the SQL defaults `'brokered'`/`NULL`; to distinguish "no prefix, omit the keys" from "brokered with null identity, show the keys", add the fields to `REPORT_KEYS` unconditionally and instead gate emission on `hasHostPrefix(ctx, run)` at report-build call sites — `buildReport` already receives `run`; pass `hadPrefix: boolean` as a new parameter from the one caller in `wait.ts` and the one in `launch.ts`'s `concludeHostFailure`, computed via the existing exported `hasHostPrefix`). Add `cohort`/`cohort_identity` to `REPORT_KEYS` conditionally on `hadPrefix`. `lease_wait_s` needs no change: a baseline run's `lease_wait_ms` is never set away from its `0` default because `leaseThenHost`'s baseline branch never calls `ctx.store.casRun(..., { status: "waiting_lease", ... })`, so S15 falls out of the existing `buildReport` arithmetic.

`F8 S4`, `S6`, `S9`, `S14`, `S15` go green here. Run `npm run test:file -- test/lease/gate.test.ts test/dispatch/prepare.test.ts test/dispatch/report.test.ts --test-name-pattern 'F8 S'` and the rest of those files so existing F1/F3/F4 assertions stay green, then `npm run typecheck`.

### Task 5. Capture the failure-instant reading and persist a stable load verdict

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3, Task 4
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts, src/runner/run.ts, src/dispatch/wait.ts, src/dispatch/launch.ts, src/dispatch/report.ts, src/dispatch/prepare.ts
**Covers:** S11, S12, S13, S18

Append migration `2026-11-11-load-failure` after `2026-11-11-cohorts`:

```sql
ALTER TABLE attempts ADD COLUMN failure_at INTEGER;
ALTER TABLE attempts ADD COLUMN failure_load1 REAL;
ALTER TABLE attempts ADD COLUMN failure_threshold REAL;
ALTER TABLE attempts ADD COLUMN load_attributable INTEGER;
ALTER TABLE attempts ADD COLUMN load_reason TEXT;
ALTER TABLE attempts ADD COLUMN load_matching_reading TEXT;
```

Add the matching optional fields to `Attempt` (`src/store/store.ts`): `failure_at?: number`, `failure_load1?: number`, `failure_threshold?: number`, `load_attributable?: boolean`, `load_reason?: LoadVerdict["reason"]`, `load_matching_reading?: string` (JSON-encoded `LoadReading`). Map them in `sqlite.ts`'s attempt row (de)serialization the way existing nullable attempt columns already are. `casAttempt` needs no new logic — the generic compare-and-set already handles added columns.

Capture the failure instant, once, at the moment each eligible stop is recorded (never recomputed later):
- **Timeout** — in `src/runner/run.ts`'s `requestStop`, when `reason === "timeout"`, take one `realHostProbe().load1()` reading and the configured threshold (pass `effectiveThreshold(ctx.cfg.leaseCapacity, cores)` into `RunOpts` or recompute via `realHostProbe().cores()`/`effectiveThreshold` inline, importing from `../lease/admission.ts`) and set `failure_at`/`failure_load1`/`failure_threshold` in the same `casAttempt` call that writes `stop_requested_at`/`stop_reason`.
- **Never started** — in `src/dispatch/wait.ts`'s `unstarted`, add the same three fields to the `casAttempt` call that writes `stop_reason: NEVER_STARTED`, using `ctx`'s host probe (thread a `hostProbe`/`HostProbe` through `Ctx` or construct `realHostProbe()` inline, matching how `gate.ts` does it) and `ctx.now()`.
- **Unstarted `host failed:`** — in `src/dispatch/launch.ts`'s `recordHostFailure`, add the same fields only when the attempt never started (no `started_at`), using the same probe pattern, at `ended_at` (`at`, the function's existing timestamp).

A failed/invalid probe reading at the event simply leaves `failure_load1`/`failure_threshold` unset; the verdict resolver treats that as no instant reading, not a zero.

Read the load trail at conclude time and resolve the verdict once, before `buildReport`: add `resolveAttemptLoadVerdict(a: Attempt): LoadVerdict` (a small adapter in `src/dispatch/report.ts` or a sibling, calling Task 3's `resolveLoadVerdict`) that (1) decides `eligible` from `outcomeOf`/`a.stop_reason` exactly as the architecture's three-outcome list says, (2) reads the attempt-wide trail artifact (`sampleArtifactPath`'s sibling `.load.json`, via `src/dispatch/prepare.ts`'s new `loadTrailPath(logPath)` helper) if present, tolerating a missing/malformed file as an empty trail, (3) builds the `instant` reading from `failure_load1`/`failure_threshold`/`failure_at` when all three are set, and (4) calls `resolveLoadVerdict`. Call this once per attempt, at the same point `buildReport` is about to run (`src/dispatch/wait.ts`'s `conclude` and `src/dispatch/launch.ts`'s `concludeHostFailure`, both of which already sit inside a `store.tx`), and `casAttempt` the result (`load_attributable`, `load_reason`, `load_matching_reading` as JSON) onto the *last* attempt before calling `buildReport`, so the verdict is read back from the row rather than recomputed — this is what makes S13's repeated status/wait reads identical. Wire `withPrepare`/the dispatcher (`buildAttempt` in `launch.ts`) to pass `--load-threshold`/`--load-trail` (Task 3's new `_sample` flags) using the same `effectiveThreshold`/`cores` the gate already computes, and the shared `loadTrailPath(log_path)` path, on every sampled command of a prefix (`index === 0` sets `recordStart: true`).

In `src/dispatch/report.ts`, add `load_failure?: LoadVerdict` to `Report`, add it to `REPORT_KEYS` only when the run's last attempt is non-`done` and `hadPrefix` is irrelevant here (load failure applies with or without the cohort decision — it is about the *attempt*, not the prefix cohort), and have `buildReport` read the persisted `load_attributable`/`load_reason`/`load_matching_reading`/`failure_at` straight off `last` rather than recomputing. `done` omits the key entirely, matching S12.

`F8 S11`, `S12`, `S13`, `S18` go green here. This is the last code task. Run `npm run test:file -- test/dispatch/report.test.ts test/runner/run.test.ts test/dispatch/wait.test.ts test/dispatch/launch.test.ts --test-name-pattern 'F8 S'`, then the rest of those files, then `npm run typecheck`. After this task lands, run `npm run test:quiet`; the full suite is green before Task 6 starts.

### Task 6. Commit the F8 sign-off harness

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5
**Files:** scripts/f8-signoff.ts
**Covers:** S16

Start only after Task 5 has left `npm run test:quiet` green. No accounts or credentials are needed.

Write `scripts/f8-signoff.ts`, run as `MAESTRO_HOME=/tmp/maestro-f8-qa/home node scripts/f8-signoff.ts <case>` per the QA plan's sign-off table. On start, resolve `MAESTRO_HOME` from the environment and refuse to run (exit nonzero with a clear message, per #218) when it is unset, or when its realpath equals or is an ancestor/descendant of the real `~/.maestro` (`os.homedir()/.maestro`) or of this source checkout — the same unsafe-root refusal shape as `scripts/signoff/f2-lease-setup.sh`, adapted to TypeScript/Node. Create the throwaway checkout at a fixed path under `/tmp/maestro-f8-qa/checkout` (not `$TMPDIR`), `git init` it if absent, and write a minimal valid `config.yml` (version 1, one priced tier, a `workflow.test_command`/`setup_command` the case needs, and any role F8 needs) idempotently — a second invocation with the same case reuses the same checkout and `MAESTRO_HOME` without needing a separate setup step, satisfying "the single idempotent setup command" from the brief; do not require a separate shell script.

Accept exactly one positional case name from the QA plan's list (`baseline-fill`, `brokered-queue-contrast`, `expired-baseline`, `mixed-prefix`, `null-identity`, `load-below`, `load-equal`, `load-above`, `load-empty`, `load-invalid`, `load-late`, `timeout`, `never-started`, `host-failed`, `stopped`, `done`); exit nonzero with usage on an unknown or missing case. Each case builds a fake `Clock`, a fake `HostProbe`, and fake host/mux outcomes in-process (reusing the test harness fakes under `test/helpers/` where they already exist, e.g. the project/mux/clock fakes `makeProject` and the F8 test files built), seeds the exact store rows the case needs (five baseline/five brokered samples ending inside/outside the 14-day window for `baseline-fill`/`expired-baseline`; overlapping identities for `mixed-prefix`; a controllable load sequence for the `load-*` cases; a fake host outcome for `timeout`/`never-started`/`host-failed`/`stopped`/`done`), then drives real `dispatch`, `status`, and `wait` against that seeded `Ctx` and prints all three reports' JSON to stdout, one per line, labeled. It must not start a model CLI or a real cmux/herdr session and must not touch the real `~/.maestro`.

Add a `--reset` behavior (or document that reset is "delete `/tmp/maestro-f8-qa`") so the operator can tear down between cases; running the same case twice must not corrupt or duplicate seeded rows (reuse Task 2/4/5's idempotent store operations rather than re-seeding blindly — detect and skip seeding when the identity/run already exists for that case name). Do not change production code or re-open the suite in this task.

## Scenario coverage map

| Scenario | Task |
|---|---|
| S1 | Task 2 |
| S2 | Task 2 |
| S3 | Task 2 |
| S4 | Task 4 |
| S5 | Task 2 |
| S6 | Task 4 |
| S7 | Task 2 (regression guard; unaffected by this feature) |
| S8 | Task 2 |
| S9 | Task 4 |
| S10 | Task 3 |
| S11 | Task 5 |
| S12 | Task 5 |
| S13 | Task 5 |
| S14 | Task 4 |
| S15 | Task 4 |
| S16 | Task 6 (manual sign-off, harness-driven) |
| S17 | Task 2 |
| S18 | Task 5 |

Task 1 writes the failing test for every row above before any task in the table runs.
