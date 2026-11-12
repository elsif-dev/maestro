# Opt-out baseline cohort and load-failure tag build plan

**Status:** Approved
**Feature:** F8 Opt-out baseline cohort and load-failure tag (#193)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c669c34ae83a437a3d10d6630522b948be7f
**Architecture:** .maestro/docs/features/cpu-lease-broker/F8-opt-out-baseline-cohort-and-load/architecture.md@fe4cb6c
**UX:** .maestro/docs/features/cpu-lease-broker/F8-opt-out-baseline-cohort-and-load/ux.md@2dd4c52 (Approved). **User-visible:** yes — cohort/identity/load-failure fields on dispatch/status/wait reports.
**QA plan:** .maestro/docs/features/cpu-lease-broker/F8-opt-out-baseline-cohort-and-load/qa-plan.md@582015f

## Global constraints

- Work test first. Task 1 writes a failing test for every automated scenario S1–S15, S17, S18 before any production code changes. Later tasks make those tests pass in the files named below. Leave Task 1's `F8 S<n>` assertions as written; later tasks only add production code or, where the architecture explicitly calls for a second migration, a further migration entry.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. Only `src/config/` and `src/runner/` read `process.env`. Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries; never edit, reorder, remove, or reuse an id. The current last id on this branch is `2026-11-10-command-samples`; append `2026-11-11-cohorts` (Task 2) and, later, `2026-11-11-load-failure` (Task 5) after it, in that order. If either string is already taken when a task starts, pick a different unused id and still append it last at that time.
- Tests never call a real model CLI or a real cmux/herdr session, and never touch the developer's real `~/.maestro`. Use `makeProject`, a fake clock, and injected `HostProbe`/host/mux fakes. Run tests with `npm run test:file -- <files>` (never bare `node --test`). A task that changes a stored type or an exported signature also runs `npm run typecheck`. `npm run test:quiet` is the full suite. Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, or `danger-full-access`.
- The full suite is red after Task 1 by design: every new `F8 S<n>` test fails until the task that turns it green. Each later task's gate is its own covered scenarios plus the previously green tests in the files it runs, via `npm run test:file`. `npm run test:quiet` is green after Task 5 (the last code task) and before Task 6 (the sign-off harness) starts.
- Coordination with F5 (#190, not yet merged into this branch): F5 changes the two `sizePrefix` call sites in `src/lease/gate.ts` (a type cast) plus `src/lease/size.ts` and `src/lease/db.ts`. F8 must not edit `src/lease/size.ts` or `src/lease/db.ts`. F8's `gate.ts` edits are a localized branch inserted before the existing `sizePrefix`/`admit` calls (an early return for a baseline run), not a rewrite of those calls, so a later rebase onto F5 stays a small, easy conflict. Do not touch `deps().fits`/`hostProbe` wiring beyond what F8 needs.
- Name every new F8 test `F8 S<n> …` so it does not collide with `F1`–`F4`/older `S<n>` titles in the same files. Tier `pool` means omit a tier override. Tasks in one wave are independent and have disjoint Files lists; the controller reviews each diff with the reviewer role before commit.
- No feature flag, CLI option, or config field is added. `BASELINE_MIN_SAMPLES = 5` and `BASELINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000` are constants beside the selector, not config.
- "Durable" means persisted on the row at the time the fact was true, never recomputed from live `ctx.cfg`/role/workflow at read time: a later config edit (a role's `prepare` list, `workflow.test_command`) must not change what an old report shows for `cohort`, `cohort_identity`, `had_host_prefix`, or `load_failure`.

## Waves

Wave 1 is Task 1 alone, covering every automated scenario with a failing test. Wave 2 builds two independent, file-disjoint primitives in parallel: Task 2 (the checkout-store cohort/cursor/F9-history API, the migration, and the sample importer's cohort source) and Task 3 (the pure load-observation resolver and the runner's trail recorder). Wave 3 is Task 4 alone, depending on Task 2: it restructures `dispatch()`/`resume()` so cohort selection happens before any lease preflight, wires the gate's baseline bypass, and adds the durable `had_host_prefix`/cohort report fields, including the two hand-built detached-dispatch response shapes. Wave 4 is Task 5 alone, depending on Task 3 and Task 4 (it re-touches `src/dispatch/launch.ts` and `src/dispatch/report.ts` after Task 4, so it cannot share a wave with it): it captures the failure-instant observation, finalizes a stable load verdict through one shared, idempotent function called from every `buildReport` call site, and updates `Store.cohorts.history` to read the real verdict instead of Task 2's `null` placeholder. Wave 5 is Task 6, the sign-off harness, once Task 5 has left `npm run test:quiet` green.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/cohorts.test.ts, test/store/migrations.test.ts, test/lease/gate.test.ts, test/dispatch/prepare.test.ts, test/lease/size.test.ts, test/runner/sample-import.test.ts, test/runner/sample.test.ts, test/runner/run.test.ts, test/runner/load-failure.test.ts, test/dispatch/report.test.ts, test/dispatch/launch.test.ts, test/store/cohorts.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S17, S18

Write one failing `test()` per automated scenario, titled `F8 S<n> <short name>`, in the file the QA plan names (`test/lease/cohorts.test.ts` and `test/store/cohorts.test.ts` are new files). Use `makeProject`, a fake clock, and an injected `HostProbe`/fake mux/host where a scenario needs one. Do not spawn a model CLI, cmux, or herdr, and do not open the developer's real home. Do not change production code to make these pass. A missing export or a failing assertion is the expected result.

Run only `npm run test:file`, not `npm run typecheck`, in this task: `npm run test:file` runs on erasable, type-stripped TypeScript, so a test calling a not-yet-existing export such as `store.cohorts.selectAndInsertRun` fails at runtime (a `TypeError` on `undefined`), not at compile time — that failure is the expected red. `npm run typecheck` would also fail at this point, correctly, because the new types don't exist yet; it stays red until Task 2/Task 3 add them, and the first task that should run it is Task 2. Most of these tests are expected red until a specific later task; call that out per bullet below rather than leaving it implicit. The one named exception is **S7** in `test/lease/size.test.ts`: that assertion is a regression guard against an existing, unchanged function (`sizePrefix`) and is expected to pass immediately, even in this task, once it type-checks — note this in the controller's failure inventory as "already green" rather than reporting it as a bug. For **S17** in `test/store/cohorts.test.ts`, write it as two separately titled tests rather than one gated assertion: `F8 S17 cohort history shape` (samples/terminalRuns/taggedFailures shape and the `loadAttributable`/`loadReason: null` placeholder — turns green at Task 2) and `F8 S17 cohort history tagged failure` (a run the finalizer tagged `load_attributable: true` appears in `taggedFailures` with its real reason — stays red until Task 5, the same as any other not-yet-implemented scenario; no skip/`test.todo` mechanism is needed, it is simply red until its task).

- **S1–S3, S8 (`test/lease/cohorts.test.ts`):** drive the store cohort API directly (`Store.cohorts.selectAndInsertRun`, the cursor/full-filling state, `Store.cohorts.history`) once Task 2 exists as a type; until then these assert against the not-yet-exported names. Cover: alternating fill until five complete samples per cohort in the trailing, inclusive 14-day window (S1); an expired sample (crossing the window with a fake clock) reopening fill, full-to-filling cursor reset to baseline, and a failed run consuming a turn without advancing the sample count (S2); two concurrent `selectAndInsertRun` calls for the same identity serializing count/cursor/run-insert in one `BEGIN IMMEDIATE` and receiving successive turns (S3); and a mixed/overlapping two-identity prefix picking the first underfilled identity in execution order, with incidental samples on the secondary identity and eventual eligibility (S8). **S2 must also assert that the cursor never flips to `'full'` on the turn that merely *selects* a would-be fifth baseline dispatch**: after that selection, with no sample yet imported for it, a fresh `history`/cursor read still reports the identity `filling` with four persisted complete baseline samples; only a later call that observes a fifth persisted complete sample (via `commandSamples.append`, not via `selectAndInsertRun`'s own bookkeeping) flips the stored cursor to `'full'`. Assert a run whose attempt never produced a sample (a failed dispatch) still advanced the turn counter on its cursor row but left the persisted baseline sample count unchanged.
- **S5 (`test/store/migrations.test.ts`):** assert the migration appended after `2026-11-10-command-samples` adds `runs.cohort`, `runs.cohort_identity`, `runs.had_host_prefix`, `runs.prefix_identities`, and `command_samples.cohort`, all defaulting existing rows to `'brokered'`/`0`/`NULL`, and that the prior last-id assertion still finds `2026-11-10-command-samples` present and earlier. Do not touch the F1/F3/F4 migration assertions.
- **S4, S6, S9 (`test/lease/gate.test.ts`, `test/dispatch/prepare.test.ts`, `test/dispatch/launch.test.ts`):** S4 asserts a retry, fallback attempt, resume, and waiter recovery all read back the run's persisted `cohort` rather than selecting again, and that `resume()` of a run whose parent was `baseline` inherits that cohort without calling the selector or consuming a cursor turn. S6 asserts a baseline-cohort dispatch (a) never opens `leases.db` at all — not even for the preflight-busy check `checkLease` performs — (b) the run's *first persisted* status (read back immediately after `store.insertRun`, before `leaseThenHost` runs) is `pending`, never `waiting_lease`, with no `lease_wait_started_at`/`lease_wait_until` set, and (c) the run still runs the normal host path and writes complete F3 samples. S9 asserts an empty or reused-only prefix never enters the selector (no cohort sample opportunity) and keeps today's no-lease path.
- **S7 (`test/lease/size.test.ts`):** add one `F8 S7` assertion that `sizePrefix`'s newest-ten combined-cohort median and the F1/F3 fallback constants are unaffected by samples now carrying a `cohort` field. This may already pass once Task 2's type lands, since Task 2 does not change `size.ts`; keep it as a named regression guard.
- **S1/S6 cohort-import regression (`test/runner/sample-import.test.ts`):** assert `importAttemptSamples` writes `command_samples.cohort` from the persisted `run.cohort` it is called with, never from any field the artifact itself carries (a baseline run's sample row is `cohort: 'baseline'` even when the artifact JSON is forged with `cohort: 'brokered'` or omits the field), and that a `brokered` run's samples are `cohort: 'brokered'`.
- **S10 (`test/runner/load-failure.test.ts`, new):** test the pure load-verdict resolver (Task 3) against a fake observation list: strict `load1 > threshold` at exactly the failure instant and inside the inclusive 60-second lookback is `true`/`above_threshold`; equal is `false`/`below_threshold`; a window with no observations at all (valid or invalid) is `no_eligible_reading`; a window containing only invalid observations (recorded probe attempts that failed or returned a non-finite/negative value) is `invalid_reading`, distinct from the empty case; a reading outside the window (including a late recovery reading after `failureAt`) is excluded from consideration entirely (neither valid nor invalid for that window). **Also assert the recorder itself never silently drops a failed probe read**: given a fake `HostProbe` whose `load1()` throws or returns `NaN`/a negative number on one poll, the recorded trail contains an explicit invalid-observation entry for that poll (not a gap), and a fake epoch clock distinct from the sampler's monotonic duration clock supplies that entry's `at`, in the same units/epoch `failure_at` uses elsewhere in this feature (assert this with two different injected clocks: one monotonic-only `now()` used for `wallMs`, one epoch-`now()` used for every recorded `at`, and show they diverge in the test fixture so an accidental reuse of the monotonic clock would fail).
- **S10 recorder integration (`test/runner/sample.test.ts`):** a focused integration test that two sequential `_sample`-style invocations against the same `--load-trail <path>` argument (simulating two prefix commands) append to one shared trail artifact rather than overwriting it, each recording its own boundary observation at its own invocation start (the first invocation's start observation also serves as the prefix-start reading), and that both entries are present and ordered by `at` in the final file — assert this holds for a three-command prefix too, so "every command boundary" is actually tested, not just the first and second.
- **RunOpts/HostProbe injection (`test/runner/run.test.ts`):** assert that the timeout failure-instant capture in `src/runner/run.ts` reads its probe from an injectable `RunOpts.hostProbe` (a fake with a controllable `load1()`), not a probe it constructs from `ctx.cfg` — `runAttempt`'s `RunOpts` has no `cfg` and the hidden `_run` CLI case deliberately never calls `loadConfig` (see the comment at its call site), so nothing in this path may read live config. Assert the captured threshold at the failure instant is read from `attempt.load_threshold`, a value persisted by the dispatcher at build time (Task 5), not recomputed from `cores()`/`effectiveThreshold` inside the runner. Assert a thrown/invalid fake `load1()` still writes `failure_at`/`failure_reading_valid: false` rather than nothing.
- **`load_threshold` computation guards a throwing `cores()` (`test/dispatch/launch.test.ts`):** assert `buildAttempt` still computes `attempt.load_threshold` as the configured override when a fake `realHostProbe().cores()` throws (or returns `0`/`NaN`/negative) — a bad core read must never shadow a good override and must never make dispatch itself throw. Separately, assert that with no override configured *and* a throwing/invalid `cores()`, `attempt.load_threshold` is `undefined`, and that a later finalized verdict for that attempt (via the Task 5 finalizer, once it exists) is `invalid_reading`/untagged rather than silently treating the missing threshold as a pass.
- **S11–S13, S18 (`test/dispatch/report.test.ts`):** S11 asserts the three eligible terminal outcomes (`timeout`, `never_started`, an unstarted `host failed:`) get a resolved `load_failure` verdict and every other terminal outcome (`stopped`, a generic `error`, pane closure, a signal, a lease-admission failure) gets `{ attributable: false, reason: "ineligible_outcome", failureAt: null }`. **S11 must also cover a run whose attempt never launched and whose lease wait then expired its deadline budget**: `src/lease/wait.ts`'s `leaseWait` calls `terminal(ctx, runId, "timeout")` (around `src/lease/wait.ts:98`) when the per-grant deadline budget runs out while the attempt is still waiting on a lease — it writes `stop_reason: "timeout"` but never sets `attempt.launched_at` or `attempt.stop_requested_at`, because the runner never started. This is a lease-admission outcome, not the runner's own deadline timeout, and must resolve to `ineligible_outcome` even though its `stop_reason` string is also `"timeout"`; assert the eligibility check distinguishes the two by `attempt.launched_at !== undefined` (set only once the host path actually starts the runner), not by `stop_reason` string alone, and that this waiter-timeout attempt never gets `failure_at`/a resolved threshold written at all. S12 asserts a `done` report has no `load_failure` key at all. S13 asserts the verdict, `failureAt`, and `matchingReading` are byte-identical across a live `status` read taken while the attempt has just ended but the run has not yet concluded, a second `status` read, the terminal `wait` report, and — separately — a report built via `stop()` and via the lease waiter's own conclusion path (`src/lease/wait.ts`), proving one finalizer ran once regardless of which call site concluded the run. S14 asserts dispatch/status/wait reports carry `cohort` and `cohort_identity` (string or JSON `null`) once a run has a host prefix, that a no-prefix run has neither key, **and that both hand-built detached-dispatch response shapes — the `{ run_id, status: "waiting_lease", lease_position }` queued shape and the `{ run_id }` not-yet-concluded shape — carry `cohort`/`cohort_identity` only when `run.had_host_prefix` is true, and omit both keys for a no-prefix run that detaches through either shape** (a no-prefix dispatch cannot reach the queued shape at all, so this half of the assertion targets the not-yet-concluded fallback shape with a role that has no `prepare`/setup/test command). S15 asserts a baseline report has `lease_wait_s: 0` and no lease-wait interval. S18 asserts the additive `Report` contract (cohort/cohort_identity/load_failure only) adds no F9 rate, throughput, qualification-count, or aggregate field.
- **S17 (`test/store/cohorts.test.ts`, new):** assert `Store.cohorts.history(identity, asOf)` returns `samples`/`terminalRuns`/`taggedFailures` (not precomputed F9 rates), with a terminal run counted once per identity even across retries, and that it exposes enough (lease-wait totals, final status, verdict) for an F9-style denominator without adding any F9 presentation here. Write this as the two separately titled tests described above (`F8 S17 cohort history shape`, green at Task 2; `F8 S17 cohort history tagged failure`, red until Task 5).

Run `npm run test:file --` with every file above and record the failure against each scenario id for the controller.

**Execution:** Task 1 stays the only wave-1 plan task. The controller may dispatch file-disjoint sub-briefs in parallel (e.g. the two new cohort files; the gate/prepare/launch trio; sample-import/sample/load-failure; report.test.ts; migrations.test.ts; size.test.ts) and combine the failure inventory. Sub-briefs do not edit each other's files.

### Task 2. Store cohort selection, cursor, F9 history, and the sample importer's cohort source

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts, src/runner/sample-import.ts
**Covers:** S1, S2, S3, S5, S7, S8, S17

Append migration `2026-11-11-cohorts` after `2026-11-10-command-samples`. Add:

```sql
ALTER TABLE runs ADD COLUMN cohort TEXT NOT NULL DEFAULT 'brokered' CHECK (cohort IN ('baseline', 'brokered'));
ALTER TABLE runs ADD COLUMN cohort_identity TEXT;
ALTER TABLE runs ADD COLUMN had_host_prefix INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN prefix_identities TEXT;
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

`command` is normalized the same way `src/lease/size.ts` and `src/store/sqlite.ts`'s existing `command_samples` writer do (`trim().replace(/\s+/g, " ")`); do not lowercase. Every pre-migration run and sample defaults to `'brokered'`/`0`/`NULL`, matching the architecture's "default labels pre-F8 history as brokered" decision; never reclassify an existing row. `had_host_prefix` and `prefix_identities` (a normalized `["<kind>: <command>", ...]` JSON array) are set once, at run creation, by Task 4's dispatch/resume wiring — this task only adds the columns and the `Run` type fields; it does not decide when they are written.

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
   * its cursor from a freshly-counted state, and sets `cohort`/`cohortIdentity` on `run` before it is
   * inserted — call inside the same `store.tx` that calls `insertRun`/`insertAttempt`. A `commands`
   * list of length 0 leaves the run's cohort at the type default ('brokered') and selects no identity. */
  selectAndInsertRun(run: Run, commands: { kind: CommandSampleKind; command: string }[], asOf: number): void;
  /** Complete samples and terminal runs for `identity` with `ended_at`/`concluded_at` in
   * `[asOf - BASELINE_WINDOW_MS, asOf]`, per cohort. A run belongs to `identity` when its persisted
   * `prefix_identities` column includes that identity string, deduplicated by run id. */
  history(identity: { checkout: string; kind: CommandSampleKind; command: string }, asOf: number): CohortHistory;
};
```

`selectAndInsertRun`'s rule, from the architecture's "Fill a per-identity baseline" and "mixed prefix" decisions, is evaluated fresh on every call rather than assuming this call's own selection will later succeed:

1. For each command in `commands` (execution order): read the identity's `cohort_cursors` row (absent means `state: 'filling', turn: 0`), and independently count that identity's **persisted, complete** baseline-cohort `command_samples` rows with `ended_at` in the trailing 14-day window ending at `asOf` (the same count `history` computes).
2. If the stored cursor is `'filling'` and the fresh count has reached `BASELINE_MIN_SAMPLES` (samples arrived — e.g. via import — since the cursor was last written, with no dispatch in between to notice), flip it to `'full'` now, before deciding this dispatch's cohort; this is a correction to stale cursor state, not a prediction.
3. If the stored (now possibly corrected) state is `'full'` and the fresh count has dropped below five (age-out), reset to `{ state: 'filling', turn: 0 }`.
4. The first identity whose resulting state is `'filling'` is the decision identity (first-underfilled rule); if every identity is `'full'`, the run is `brokered` with `cohort_identity: null` and no cursor is written.
5. For the decision identity, select `cohort = turn % 2 === 0 ? 'baseline' : 'brokered'`, then persist `turn + 1` on its cursor row (still `'filling'`) in the same write. **Never set `state: 'full'` as part of this selection step** — `'full'` is only ever written in step 2, in response to an already-persisted fifth complete sample observed at the start of a later call (or, for Task 5's history reads, simply read as `'filling'` until that happens). A failed dispatch (no sample ever lands) still persisted this `turn + 1` increment, so it still "consumed a turn" per S2, while the baseline sample count that step 2 reads is untouched because it comes from `command_samples`, not from the cursor.

Write `run.cohort`, `run.cohort_identity` (the identity rendered as `"<kind>: <command>"`), and the cursor upsert in one transaction. A run with an empty `commands` list (no host prefix) is left at the default `'brokered'`/`null` and the selector does not touch any cursor; Task 4 only calls this when the run has a host prefix. This function does not call `admit` or touch `leases.db`.

`history` counts `command_samples` rows for `(checkout, kind, command)` with `ended_at` in the window, split by `cohort`, for `samples`. For `terminalRuns`, read `runs` whose `prefix_identities` JSON array includes `identity`'s rendered string, with `concluded_at` in the window; dedupe by run id. `taggedFailures` is the subset of `terminalRuns` with `loadAttributable === true`. Do not compute rates, qualification, or aggregates here (F9's job); `history` exposes raw per-cohort collections only. **`loadAttributable`/`loadReason` read as `null` for every row in this task** — the underlying attempt columns do not exist yet. Task 5 adds them, updates this read to pull the last attempt's persisted verdict, and adds a regression test (already written in Task 1) asserting a tagged terminal run appears correctly in `taggedFailures`.

Extend `CommandSampleInput`/`CommandSample` (`src/store/store.ts`) with `cohort: Cohort`, and `append()` writes it. `recent()`/`medianWall()` are unchanged — F3 sizing stays combined-cohort.

In `src/runner/sample-import.ts`'s `importAttemptSamples(store, run, attempt)`, set `cohort: run.cohort` on the `store.commandSamples.append(...)` call; the function already receives `run` as a parameter, so this needs no new argument. Do not read a `cohort` key from the artifact JSON even if one is present — the artifact is untrusted and the run row is authoritative.

`F8 S1`, `S2`, `S3`, `S5`, `S8`, `S17` go green here, and `F8 S7` is confirmed still green. Run `npm run test:file -- test/lease/cohorts.test.ts test/store/cohorts.test.ts test/store/migrations.test.ts test/lease/size.test.ts test/runner/sample-import.test.ts` and `npm run typecheck`. Other F8 tests stay red.

### Task 3. Load-observation resolver and the runner's trail recorder

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/runner/sample.ts, src/lease/load-verdict.ts, src/cli/args.ts, src/cli/main.ts
**Covers:** S10

Add `src/lease/load-verdict.ts`, a pure module with no store/CLI/env imports:

```ts
/** `valid` is false for a probe read that threw or returned a non-finite/negative value; such an
 * observation is still recorded (never silently dropped) so the resolver can tell "we tried and
 * got nothing usable" (`invalid_reading`) apart from "there is no observation at all here"
 * (`no_eligible_reading`). `load1`/`threshold` are present only when `valid` is true. */
export type LoadObservation = { at: number; valid: boolean; load1?: number; threshold?: number };
export type LoadVerdict = { attributable: boolean; reason: "above_threshold" | "below_threshold" | "no_eligible_reading" | "invalid_reading" | "ineligible_outcome";
  failureAt: number | null; matchingReading?: { at: number; load1: number; threshold: number } };
export const LOAD_LOOKBACK_MS = 60_000;

/** `eligible` is whether this terminal status/stop_reason is one of the three load-checked outcomes
 * (`timeout`, `never_started`, an unstarted `host failed:`); every other terminal status resolves to
 * `ineligible_outcome` with `failureAt: null` regardless of `trail`/`instant`. `at` on every
 * observation (`trail` and `instant`) is epoch milliseconds, the same clock/units `failure_at` uses —
 * never a monotonic/`performance.now()` value. */
export function resolveLoadVerdict(eligible: boolean, failureAt: number | null, trail: LoadObservation[], instant: LoadObservation | null): LoadVerdict;
```

Build the candidate pool from `trail` plus `instant` (when not null), keep only observations with `at` in the inclusive `[failureAt - LOAD_LOOKBACK_MS, failureAt]` (nothing qualifies when `eligible` is false or `failureAt` is null). Among the valid ones in that window, prefer the one with the highest `load1` when more than one exceeds `threshold` (`load1 > threshold`, strict). No observations at all in the window is `no_eligible_reading`; observations present but every one invalid is `invalid_reading`; a valid observation present but none exceeding is `below_threshold`; any exceedance is `above_threshold` with `matchingReading` set from that observation's `at`/`load1`/`threshold`. `matchingReading` is present only when `attributable` is `true`.

Extend `src/runner/sample.ts`'s `sampleCommand` to optionally record a load trail alongside its existing RSS/CPU polling, using an injected probe and an **epoch** clock kept separate from the existing monotonic duration clock:

```ts
sampleCommand(input: {
  // ...existing fields, including the current `clock: { now(): number; sleep(ms): Promise<void> }` used for wallMs/polling...
  loadTrail?: {
    probe: { load1(): number | null };
    threshold: number;
    epochNow: () => number; // Date.now() in production; injected separately from `clock` in tests
    onObservation: (observation: LoadObservation) => void;
  };
});
```

When `loadTrail` is given: record one observation immediately at the start of **every** invocation (this is unconditional, not gated on which command of the prefix it is — for the first sampled command this immediate observation is also the prefix-start reading, and for every later command it is that command's boundary reading, satisfying "a reading at every command boundary" without a separate flag); record one observation on each existing poll tick that is at least 1 second of **epoch** time after the last recorded observation's `at` (the 250 ms RSS/CPU poll stays unchanged; load observations are a 1-second-or-slower subsample of it, not a second timer); and record one best-effort observation right after the child exits, even when `complete` ends up `false`. Every attempted `probe.load1()` call produces exactly one `LoadObservation` through `onObservation` — a throw, `NaN`, `Infinity`, or a negative value is recorded as `{ at: epochNow(), valid: false }`, never skipped. A valid, finite, nonnegative reading is `{ at: epochNow(), valid: true, load1, threshold }`. `sampleCommand` does not persist the trail itself; it only reports observations through `onObservation` so the `_sample` CLI handler can append them.

In `src/cli/main.ts`'s `_sample` case, add a `--load-threshold <n>` flag (wired in `src/cli/args.ts`, required to be a finite positive number when present) carrying the effective threshold the dispatcher already computed and persisted (Task 5's `attempt.load_threshold`), and a `--load-trail <path>` flag naming the attempt-wide trail artifact (`<attempt-log-without-.jsonl>.load.json`, shared across every command in the prefix, not per-command like `--artifact`). Pass `loadTrail: { probe: realHostProbe(), threshold: Number(v.loadThreshold), epochNow: () => Date.now(), onObservation }` into `sampleCommand` when both flags are present; keep the existing `clock: { now: () => performance.now(), ... }` untouched for `wallMs`/`cpuRatio` timing — the two clocks must never be conflated. `onObservation` appends the observation to the trail file by reading the existing JSON array (treating a missing/malformed file as `[]`), pushing, and writing through a same-directory temp-file-plus-rename, mode `0600`, matching `writeSampleArtifact`'s pattern, so two (or three) sequential `_sample` invocations against the same `--load-trail` path append rather than overwrite (this is what the Task 1 recorder-integration test exercises). Both flags are optional so an older wrapper invocation (or a non-prefix sample) still works with no trail. Wiring the wrapper script (`withPrepare`) and the dispatcher to actually pass `--load-threshold`/`--load-trail`, and computing/persisting `attempt.load_threshold` itself, is Task 5's job, once the failure-event capture exists to consume the same artifact and value; this task only adds the recorder, the shared-artifact append behavior, and the pure verdict function.

`F8 S10` (the pure-resolver and recorder-level assertions, including the invalid-observation and clock-separation checks and the recorder integration test) goes green here. Run `npm run test:file -- test/runner/load-failure.test.ts test/runner/sample.test.ts` and `npm run typecheck`. S10's end-to-end "through recording and finalization" assertion stays red until Task 5 wires the finalizer; other F8 tests stay red.

### Task 4. Select the cohort before any lease preflight; wire the gate, dispatch, resume, and report fields

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/dispatch/launch.ts, src/dispatch/resume.ts, src/lease/gate.ts, src/dispatch/report.ts
**Covers:** S4, S6, S9, S14, S15

**Ordering fix (blocking):** today, `dispatch()` (and `resume()`, which repeats the same shape) computes `needsLease = hasHostPrefix(ctx, { role, tags })` and builds the whole `Run` object — including `status: needsLease ? "waiting_lease" : "pending"`, `deadline_at`, and the `lease_wait_*` fields — *before* entering `store.tx`; then, inside `store.tx`, it calls `buildAttempt(ctx, run, 1, ...)` first (which decides the #165 test-log-reuse and writes the real prefix manifest), and only after that calls `checkLease(ctx, run, a)` (which opens `leases.db` to test for a busy preflight), then `store.insertRun`/`store.insertAttempt`. `hasHostPrefix`'s tag-based check cannot see test-log reuse — only `commandsFor(ctx, run, attempt)`, called with the *built* attempt, can, because reuse depends on `buildAttempt`'s tree/head comparison against earlier attempts. Selecting the cohort from `hasHostPrefix`'s pre-reuse view (or before `buildAttempt` runs at all) risks counting a reused-only test as a sample opportunity for `S9`, since the selector would see a `test` command that `commandsFor` would otherwise have dropped. Restructure both functions so, inside `store.tx`, the order is: build the attempt, derive `commands` from that attempt, select the cohort (or skip when `commands` is empty), set the initial status/deadline/lease-wait fields from the selection, run `checkLease` only for a brokered run, then insert the run and the attempt:

1. Construct `run` before `store.tx` as today, but leave `cohort`, `cohort_identity`, `had_host_prefix`, `prefix_identities`, `status`, `deadline_at`, `lease_wait_ms`, `lease_wait_started_at`, and `lease_wait_until` to be set inside the transaction (use placeholders/defaults that step 5 below always overwrites — `buildAttempt` does not read any of these fields, so their temporary absence is safe).
2. Inside `store.tx`, call `buildAttempt(ctx, run, 1, place, role, brief, ...)` exactly where it is called today, producing attempt `a`. This is unchanged from current code.
3. Derive `const commands = commandsFor(ctx, run, a)` (export `commandsFor` from `gate.ts` for this reuse — `buildAttempt` already computes the equivalent reuse-aware ordered list internally for `<log stem>.prefix.json`, but does not return it, so `gate.ts`'s own helper, called with the now-built `a`, is the single source of truth both places use).
4. Select the cohort, or skip when there is no executable prefix: if `commands.length === 0`, leave `run.cohort`/`run.cohort_identity` at the type default (`'brokered'`/`null`) and do not call the selector at all — this is S9's "never enters the selector" requirement. Otherwise, for `dispatch()`, call `store.cohorts.selectAndInsertRun(run, commands, ctx.now())`, which sets `run.cohort`/`run.cohort_identity` in place; for `resume()`, instead set `run.cohort = parent.cohort`/`run.cohort_identity = parent.cohort_identity` directly (resume inherits the parent run's already-made decision — it never calls the selector and never consumes a cursor turn, per S4). Either way, also set `run.had_host_prefix = commands.length > 0` and `run.prefix_identities = JSON.stringify(commands.map(renderIdentity))` (the same `"<kind>: <command>"` rendering `selectAndInsertRun` uses), both derived from the reuse-aware `commands`, so later report-building never needs to recompute "did this run ever have a host prefix" from live config and never over-counts a reused test.
5. Set the initial status/deadline from the selection just made: `const baseline = run.cohort === "baseline"`; `run.status = commands.length > 0 && !baseline ? "waiting_lease" : "pending"`; `run.deadline_at = commands.length === 0 || baseline ? now + timeout_s * 1000 : undefined`; and only when `commands.length > 0 && !baseline`, set `lease_wait_ms: 0, lease_wait_started_at: now, lease_wait_until: null`. This replaces every use of the old pre-tx `needsLease` for these fields; `hasHostPrefix` is no longer consulted for them.
6. `leasePreflightBusy = baseline ? false : checkLease(ctx, run, a)` — a baseline run never calls `checkLease` at all, so it never opens `leases.db`; a brokered run calls it exactly as today (and `checkLease` itself still short-circuits to `false` without opening the database when `commands.length === 0`, unchanged).
7. `store.insertRun(run)` / `store.insertAttempt(a)` as today. `leaseThenHost(ctx, run, first, leasePreflightBusy)` is still called unconditionally after the transaction; its own baseline branch (below) is what actually skips admission.

This makes S6's two new assertions hold by construction: no lease DB open, and the run's first persisted status is never `waiting_lease` for a baseline run. It also fixes a pre-existing gap where a reused-only test prefix's initial status came from the tag-based `hasHostPrefix` rather than the real, reuse-aware `commands` list.

In `src/lease/gate.ts`'s `leaseThenHost`: after computing `commands` and before `sizePrefix`/`openLease`, add `if (run.cohort === "baseline") { try { await hostAttempt(ctx, run, attempt); } catch (error) { await concludeHostFailure(ctx, run); throw error; } return { queued: false }; }`. This mirrors the existing empty-`commands` early return immediately below it and never calls `sizePrefix`, `openLease`, or `admit`. In `ensureWaiter`, add a defensive early return (`if (run.cohort === "baseline") return;`) so a corrupted/legacy row can't wait on a lease it was never meant to hold; a correctly-dispatched baseline run never reaches `waiting_lease` to begin with (per the ordering fix above), so this is belt-and-suspenders, not the primary mechanism.

In `src/dispatch/report.ts`: add `cohort: Cohort | undefined`, `cohort_identity: string | null | undefined` to `Report` (import `Cohort` from `../store/store.ts`). `buildReport` already takes `run` as a parameter; read `run.had_host_prefix` (the durable column from step 4 above — **never** `hasHostPrefix(ctx, run)`, which reads live `ctx.cfg` and would make an old report's fields track a role/workflow edit made long after the run concluded) to decide whether to add `cohort`/`cohort_identity` to `REPORT_KEYS`'s emitted set for this report; when `run.had_host_prefix` is true, emit `cohort: run.cohort` and `cohort_identity: run.cohort_identity ?? null`; when false, omit both keys entirely. `lease_wait_s` needs no change: a baseline run's `lease_wait_ms` is never set away from its `0` default (step 5 above never sets `lease_wait_*` for a baseline run, and `leaseThenHost`'s baseline branch never calls `casRun(..., { status: "waiting_lease", ... })`), so S15 falls out of the existing `buildReport` arithmetic.

In `src/dispatch/launch.ts`'s `dispatch()`, add `cohort`/`cohort_identity` to the two hand-built detached-dispatch shapes that do not go through `buildReport` (per S14's new requirement), **gated on the same durable `run.had_host_prefix` flag `buildReport` uses, not unconditionally**: the queued shape becomes `{ run_id: id, status: "waiting_lease", lease_position: admission.position, ...(run.had_host_prefix ? { cohort: run.cohort, cohort_identity: run.cohort_identity ?? null } : {}), ...(warning ? { warning } : {}) }`, and the not-yet-concluded fallback shape at the end of `dispatch()` becomes `{ run_id: id, ...(run.had_host_prefix ? { cohort: run.cohort, cohort_identity: run.cohort_identity ?? null } : {}), ...(warning ? { warning } : {}) }`. A baseline run never takes the queued branch, so that shape's `cohort`/`cohort_identity` are always `brokered`/whatever identity was selected, which is correct — only a brokered, queued run reaches that return. A no-prefix run (`had_host_prefix: false`) reaches only the not-yet-concluded fallback shape (it can never queue) and must omit both keys there, matching S14's new no-prefix assertion.

`F8 S4`, `S6`, `S9`, `S14`, `S15` go green here. Run `npm run test:file -- test/lease/gate.test.ts test/dispatch/prepare.test.ts test/dispatch/launch.test.ts test/dispatch/report.test.ts --test-name-pattern 'F8 S'` and the rest of those files so existing F1/F3/F4 assertions stay green, then `npm run typecheck`.

### Task 5. Capture the failure-instant observation and finalize one stable load verdict everywhere a report concludes

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3, Task 4
**Files:** src/store/migrations.ts, src/store/sqlite.ts, src/store/store.ts, src/runner/run.ts, src/dispatch/load-finalize.ts, src/dispatch/wait.ts, src/dispatch/launch.ts, src/dispatch/report.ts, src/dispatch/prepare.ts, src/dispatch/stop.ts, src/lease/wait.ts, src/dispatch/status.ts
**Covers:** S10 (end-to-end), S11, S12, S13, S18

Append migration `2026-11-11-load-failure` after `2026-11-11-cohorts`:

```sql
ALTER TABLE attempts ADD COLUMN load_threshold REAL;
ALTER TABLE attempts ADD COLUMN failure_at INTEGER;
ALTER TABLE attempts ADD COLUMN failure_load1 REAL;
ALTER TABLE attempts ADD COLUMN failure_threshold REAL;
ALTER TABLE attempts ADD COLUMN failure_reading_valid INTEGER;
ALTER TABLE attempts ADD COLUMN load_attributable INTEGER;
ALTER TABLE attempts ADD COLUMN load_reason TEXT;
ALTER TABLE attempts ADD COLUMN load_matching_reading TEXT;
```

Add the matching optional fields to `Attempt` (`src/store/store.ts`): `load_threshold?: number` (see below), `failure_at?: number`, `failure_load1?: number`, `failure_threshold?: number`, `failure_reading_valid?: boolean` (present whenever a probe read was attempted at the failure instant, `true`/`false` for whether it was usable — this is the instant observation's own validity marker, matching Task 3's `LoadObservation.valid`, so the instant reading participates in `invalid_reading` exactly like a trail entry rather than silently vanishing when the probe fails), `load_attributable?: boolean`, `load_reason?: LoadVerdict["reason"]`, `load_matching_reading?: string` (JSON-encoded `{ at, load1, threshold }`). Map them in `sqlite.ts`'s attempt row (de)serialization the way existing nullable attempt columns already are.

**`attempt.load_threshold`, computed once by the dispatcher, is how the stripped-down runner learns the effective threshold without config.** `src/runner/run.ts`'s `runAttempt` only receives `RunOpts { store, runId, n, now, view?, env?, self? }`, and the hidden `maestro _run` CLI case that constructs it deliberately opens just the store, never `loadConfig()` (see that case's own comment: calling `loadConfig()` there would fail a run over a config/dist-agents skew that has nothing to do with it) — so nothing in `runAttempt`'s path may read `ctx.cfg.leaseCapacity`, and nothing in it may call `probe.cores()` fresh either, since F2's rule is that the *override* always wins and only needs `cores()` as a fallback the dispatcher already has access to. Instead, `buildAttempt` (`src/dispatch/launch.ts`, already touched by this task below) computes this threshold once, at dispatch time, for every attempt whose `commands.length > 0` (regardless of cohort — a baseline attempt can still time out and needs load attribution too), and persists it as `attempt.load_threshold`. `realHostProbe().cores()` can itself throw (F2's own `HostProbe.cores()` contract allows a throw on a failed read); **read it defensively before applying `effectiveThreshold`, exactly the way `effectiveThreshold`'s own callers elsewhere already must, so a failed core probe never shadows a configured override**: `let cores: number | null; try { const c = realHostProbe().cores(); cores = Number.isFinite(c) && c > 0 ? c : null; } catch { cores = null; }`, then `attempt.load_threshold = effectiveThreshold(ctx.cfg.leaseCapacity, cores)`. `effectiveThreshold` itself already returns the override unconditionally when one is configured, so this guard only matters for the no-override case — without it, a thrown `cores()` would propagate out of `buildAttempt` and fail dispatch entirely, even with a perfectly good override configured. The result is `undefined` only when there is no override *and* `cores` is `null` (unusable or thrown), in which case the runner records no valid instant threshold (see below). This mirrors Task 3's `_sample --load-threshold` flag, which carries the same precomputed value.

Add `RunOpts.hostProbe?: { load1(): number | null }` to `RunOpts` (`src/runner/run.ts`), defaulting to the same `realHostProbe()` instance `runAttempt` already constructs for `leaseDeps.hostProbe` (reuse that one variable rather than constructing a second probe) when the caller does not inject one; this is the test seam the Task 1 `test/runner/run.test.ts` assertions use, and the only way a load1 reading reaches this file — `runAttempt` must not construct `realHostProbe()` a second time just for this purpose, and must not read `process.env`/`ctx.cfg` to get a threshold.

Capture the failure instant, once, at the moment each eligible stop is recorded (never recomputed later), always writing `failure_at` and `failure_reading_valid` together with whichever of `failure_load1`/`failure_threshold` the probe actually produced:
- **Timeout** — in `src/runner/run.ts`'s `requestStop`, when `reason === "timeout"`, read `o.hostProbe.load1()` (the injected/defaulted probe above) and the persisted `attempt.load_threshold`; when `load_threshold` is `undefined` (no override and no usable cores at dispatch time), record `failure_reading_valid: false` with no `failure_load1`/`failure_threshold`; otherwise record the probe reading (valid or not) against that threshold. Set `failure_at` (epoch `now()`) and `failure_reading_valid` in the same `casAttempt` call that writes `stop_requested_at`/`stop_reason`.
- **Never started** — in `src/dispatch/wait.ts`'s `unstarted`, add the same fields to the `casAttempt` call that writes `stop_reason: NEVER_STARTED`, reading the attempt's own persisted `load_threshold` and a `HostProbe` (construct `realHostProbe()` inline here, matching how `gate.ts`/`status.ts` already do, with an injectable override on `ctx` for tests) and `ctx.now()`.
- **Unstarted `host failed:`** — in `src/dispatch/launch.ts`'s `recordHostFailure`, add the same fields only when the attempt never started (no `started_at`), using the attempt's `load_threshold` and the same probe pattern, at `ended_at` (the function's existing timestamp).

A probe read that throws or returns an invalid value still sets `failure_at` and `failure_reading_valid: false` — it is recorded as an invalid observation, not omitted, so the finalizer can distinguish "we tried at the failure instant and got nothing usable" from "no reading exists at all."

Add `resolveAttemptLoadVerdict(ctx, run, attempt): Attempt` in the new `src/dispatch/load-finalize.ts`, as one shared, idempotent finalizer importing Task 3's `resolveLoadVerdict`/`LoadObservation`. It:

1. Returns `attempt` unchanged if `attempt.load_reason !== undefined` (already finalized — this is what makes repeated reads identical).
2. Decides `eligible`/`failureAt` from `outcomeOf(attempt, parse(attempt))`/`attempt.stop_reason`, exactly the architecture's three-outcome list, **with one refinement for `timeout`**: `outcomeOf` reports `"timeout"` both for the runner's own deadline stop (`src/runner/run.ts`'s `requestStop`, after the attempt actually launched) and for `src/lease/wait.ts`'s `terminal(ctx, runId, "timeout")` (the lease-grant deadline budget expiring while the attempt is still waiting on a lease, before the runner ever started) — the latter is a lease-admission outcome, not a command timeout, and must resolve to `ineligible_outcome`. Treat `timeout` as eligible only when `attempt.launched_at !== undefined` (set only once the host path actually launches the runner); `never_started` and an unstarted `host failed:` are eligible as before (neither ever has `launched_at` set, but `never_started`'s own stop reason is unambiguous and `host failed:` is already gated on "unstarted" per the architecture). Read `failureAt` from `attempt.stop_requested_at` (timeout, never-started) or `attempt.ended_at` (host-failed); `src/lease/wait.ts`'s `terminal()` never sets `stop_requested_at` or any `failure_*` column, so an ineligible lease-wait timeout never gets a resolved threshold or reading written at all.
3. Reads the attempt-wide trail artifact via `loadTrailPath(logPath)` (a new helper in `src/dispatch/prepare.ts`, the `.load.json` sibling of `sampleArtifactPath`), tolerating a missing/malformed file as `[]`, and maps it to `LoadObservation[]`.
4. Builds the `instant` observation from `attempt.failure_at`/`failure_reading_valid`/`failure_load1`/`failure_threshold` when `failure_at` is set, else `null`.
5. Calls `resolveLoadVerdict(eligible, failureAt, trail, instant)` and persists the result via one `casAttempt(run.id, attempt.n, { load_reason: undefined }, { load_attributable, load_reason, load_matching_reading: matchingReading ? JSON.stringify(matchingReading) : undefined })`, returning the freshly-read attempt.

Call `resolveAttemptLoadVerdict` at **every** place a terminal report is about to be built, before the `buildReport` call, so `buildReport` itself only ever reads already-persisted `load_*` columns (it does not call the resolver or touch the trail file):

- `src/dispatch/wait.ts`'s `conclude` (dispatch/wait's own conclusion path).
- `src/dispatch/launch.ts`'s `concludeHostFailure`.
- `src/dispatch/stop.ts`, before its `buildReport` call.
- `src/lease/wait.ts`, before **both** of its `buildReport` calls (the early-conclusion path and the later one).
- `src/dispatch/status.ts`, when the last attempt has already ended but the run has not yet concluded (the existing `ending` branch) — a live, non-ended report never calls the finalizer and never shows `load_failure`, since there is no terminal outcome yet.

Add `load_failure?: LoadVerdict` to `Report` (`src/dispatch/report.ts`) and to `REPORT_KEYS`'s emitted set only when `statusOf(outcome) !== "done"`; `buildReport` builds it straight from `attempt.load_attributable`/`load_reason`/`load_matching_reading`/`failure_at` (parsing the JSON column) rather than recomputing anything. A `done` report omits the key entirely (S12). Because every caller above runs the finalizer first, and the finalizer is a no-op on an already-finalized attempt, S13's repeated status/wait/stop/lease-wait reads are byte-identical.

Wire `withPrepare`/the dispatcher (`buildAttempt` in `src/dispatch/launch.ts`) to pass `--load-threshold` (the `attempt.load_threshold` computed and persisted above) and `--load-trail` (the shared `loadTrailPath(log_path)` path) on every sampled command of a prefix, regardless of index — Task 3's recorder already records a boundary observation unconditionally at the start of every invocation, so no per-command flag distinguishes the first command from the rest.

Finally, update `Store.cohorts.history` (`src/store/sqlite.ts`, from Task 2) to read `loadAttributable`/`loadReason` from the identity's terminal runs' last attempt's now-real `load_attributable`/`load_reason` columns instead of Task 2's `null` placeholder, turning Task 1's gated S17 assertion green.

`F8 S10` (end-to-end), `S11`, `S12`, `S13`, `S18` go green here. This is the last code task. Run `npm run test:file -- test/dispatch/report.test.ts test/runner/run.test.ts test/dispatch/wait.test.ts test/dispatch/launch.test.ts test/dispatch/stop.test.ts test/runner/lease.test.ts test/store/cohorts.test.ts --test-name-pattern 'F8 S'`, then the rest of those files, then `npm run typecheck`. After this task lands, run `npm run test:quiet`; the full suite is green before Task 6 starts.

### Task 6. Commit the F8 sign-off harness

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5
**Files:** scripts/f8-signoff.ts
**Covers:** S16

Start only after Task 5 has left `npm run test:quiet` green. No accounts or credentials are needed.

Write `scripts/f8-signoff.ts`, run as `MAESTRO_HOME=/tmp/maestro-f8-qa/home node scripts/f8-signoff.ts <case>` per the QA plan's sign-off table. On start, resolve `MAESTRO_HOME` from the environment and refuse to run (exit nonzero with a clear message, per #218) when it is unset, or when its realpath equals or is an ancestor/descendant of the real `~/.maestro` (`os.homedir()/.maestro`) or of this source checkout — the same unsafe-root refusal shape as `scripts/signoff/f2-lease-setup.sh`, adapted to TypeScript/Node. Create the throwaway checkout at a fixed path under `/tmp/maestro-f8-qa/checkout` (not `$TMPDIR`), `git init` it if absent, and write a minimal valid `config.yml` (version 1, one priced tier, a `workflow.test_command`/`setup_command` the case needs, and any role F8 needs) idempotently — a second invocation with the same case reuses the same checkout and `MAESTRO_HOME` without needing a separate setup step, satisfying "the single idempotent setup command" from the brief; do not require a separate shell script.

Accept exactly one positional case name from the QA plan's list (`baseline-fill`, `brokered-queue-contrast`, `expired-baseline`, `mixed-prefix`, `null-identity`, `load-below`, `load-equal`, `load-above`, `load-empty`, `load-invalid`, `load-late`, `timeout`, `never-started`, `host-failed`, `stopped`, `done`); exit nonzero with usage on an unknown or missing case. Each case builds a fake `Clock`, a fake `HostProbe`, and fake host/mux outcomes in-process (reusing the test harness fakes under `test/helpers/` where they already exist, e.g. the project/mux/clock fakes `makeProject` and the F8 test files built), seeds the exact store rows the case needs (five baseline/five brokered samples ending inside/outside the 14-day window for `baseline-fill`/`expired-baseline`; overlapping identities for `mixed-prefix`; a controllable load sequence for the `load-*` cases, including at least one invalid-observation reading so the harness can demonstrate `load-invalid` distinctly from `load-empty`; a fake host outcome for `timeout`/`never-started`/`host-failed`/`stopped`/`done`), then drives real `dispatch`, `status`, and `wait` against that seeded `Ctx` and prints all three reports' JSON to stdout, one per line, labeled. It must not start a model CLI or a real cmux/herdr session and must not touch the real `~/.maestro`.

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
| S10 | Task 3 (pure resolver, recorder, recorder-integration) and Task 5 (end-to-end through finalization) |
| S11 | Task 5 |
| S12 | Task 5 |
| S13 | Task 5 |
| S14 | Task 4 |
| S15 | Task 4 |
| S16 | Task 6 (manual sign-off, harness-driven) |
| S17 | Task 2 (placeholder) and Task 5 (real verdict) |
| S18 | Task 5 |

Task 1 writes the failing test for every row above before any task in the table runs.
