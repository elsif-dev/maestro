# Wrapup/status throughput stats against baseline build plan

**Status:** Draft
**Feature:** F9 Wrapup/status throughput stats against baseline (#194)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66
**Architecture:** .maestro/docs/features/cpu-lease-broker/F9-wrapup-status-throughput-stats-against/architecture.md@e872b8d
**UX:** .maestro/docs/features/cpu-lease-broker/F9-wrapup-status-throughput-stats-against/ux.md@2d92141 (Approved). **User-visible:** yes — unfiltered CLI and MCP `status` gain a `throughput` object, and the session wrapup summary gains a Throughput section.
**QA plan:** .maestro/docs/features/cpu-lease-broker/F9-wrapup-status-throughput-stats-against/qa-plan.md@59bad7e

## Global constraints

- Work test first. Task 1, alone in wave 1, writes a failing test for every automated scenario S1–S18 before production or documentation changes. Name each new test `F9 S<n> …`. Later tasks make those assertions pass and do not weaken them. S19 is manual. It is not an automated scenario and is not part of Task 1. No accounts, credentials, or feature flags are required for any task. Do not write `.maestro/signoff/*.local.json`.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. Only `src/config/` and `src/runner/` read `process.env`. New lease, store, status, wrapup, and script code takes an injected clock and an `env` object and does not read `process.env`, `Date.now`, or the host timezone. `Ctx.now` is that clock on the status and wrapup paths.
- Derive the report on read. Do not add a migration, a stats table, an hourly bucket table, or an index. Do not edit `src/store/migrations.ts`. Do not change `cohorts.history`, `commandSamples.medianWall`, F3 sizing, F8 cohort selection, F10 coverage rules, or the lease schema. The throughput path does not open `leases.db`, does not reclaim, does not admit, and does not finalize a load verdict.
- Tests use `makeProject`, temporary checkout databases, a fake clock, and plain row fixtures. They do not start a model CLI, cmux, herdr, a host probe, or a network call, and they do not open the real `~/.maestro`. Run them with `npm run test:file -- <files>`, never bare `node --test`. A task that edits `src/` also runs `npm run typecheck`. Do not run `npm test`. The controller runs `npm run test:quiet` once after Task 6 and Task 7 have both landed, and that full suite is green before Task 8 starts.
- Use `Tier: pool`. Tasks in one wave are independent and have disjoint Files lists. The controller reviews each diff with `git diff` and the reviewer role. Code, tests, and the sign-off script belong to `dev`. This repo's `docs_paths` is `docs/**`, so `tech-writer` edits only `docs/`.
- Preserve the approved strings. The only throughput unit is `heavy commands completed per hour`. Arm names stay `baseline` and `brokered`. Filtered `status <id>` and `status --active` stay arrays with no `throughput` key. Direction sentences stay out of the JSON and out of the Throughput section.

## Waves

Wave 1 is Task 1 alone. Wave 2 holds three independent, file-disjoint tasks: the read-only store load, the pure aggregator and formatter, and the setup-doc paragraph. Wave 3 is the orchestrator, which needs both the store load and the pure function. Wave 4 wires unfiltered status and the wrapup section in parallel; they share no files and both call the orchestrator. Wave 5 is the sign-off script, after status and wrapup both run. Dependencies, rather than wave numbers alone, determine readiness. S12 stays red until Task 6 and Task 7 have both landed. S13's CLI and MCP assertions stay red until Task 6; its `docs/setup.md` assertion stays red until Task 4.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/throughput.test.ts, test/store/throughput.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts, test/session/wrapup.test.ts, test/docs/throughput-guidance.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18

Write the automated scenarios and do not edit production files or `docs/`. `test/lease/throughput.test.ts`, `test/store/throughput.test.ts`, and `test/docs/throughput-guidance.test.ts` do not exist yet; create them. Append to the existing CLI, MCP, and wrapup files. Dynamic-import `aggregateThroughput`, `formatThroughputSection`, and `reportThroughput` from `src/lease/throughput.ts`, and `BASELINE_MIN_SAMPLES` and `BASELINE_WINDOW_MS` from `src/lease/baseline.ts`, inside the tests that need them. A missing module fails that test; it must not be a static import that takes down the whole file, and it must not be reported as a pass. The pure-test clock is `2026-11-12T00:30:00.000Z` (`1794443400000`). The formatter clock is `2026-11-12T08:30:00.000Z` (`1794472200000`) with marker start `2026-11-12T08:00:00.000Z` (`1794470400000`). Do not read `process.env` except the one S1 case below, which saves and restores `TZ` in `finally`.

Leave the existing F6 and F7 key-set assertions as they are. They still expect `["machine", "runs"]`. Task 6 updates those lists in the same change that adds the key. Do not make `test/dispatch/status.test.ts` red in this task.

- S1 in `test/lease/throughput.test.ts`: two runs of one identity in one UTC hour produce `busyHours === 1` for that cohort. `[2026-11-11T23:30:00.000Z, 2026-11-12T00:10:00.000Z)` produces 2. An interval ending exactly at `2026-11-12T00:00:00.000Z` produces 1. An interval ending at `2026-11-12T00:00:00.001Z` produces 2. A sample and a lease-wait span in the same hour count once. The same hour occupied by both cohorts counts once in each cohort. A zero-length interval (`end === start`) still marks its hour. A non-finite bound and an interval with `end < start` are dropped. Run the same rows with `TZ` unset and with `TZ=Pacific/Kiritimati` and require the same hour set. Also assert the exported baseline constants are `5` and `14 * 24 * 60 * 60 * 1000`.
- S2: an in-flight run (`concludedAt` null) whose `leaseWaitStartedAt` is `asOf - 90 minutes` adds busy hours through `asOf` and adds no completion and no terminal run. A sample already imported for that run still counts toward the sample floor and the median.
- S3: for `[startedAt, asOf]`, every qualifying identity reports session completions, busy hours, and load-attributable failures per cohort. A qualifying identity with no session activity stays listed with zeros. An unqualified identity is absent from `session.identities` and from the session sums. The session aggregate equals the sum of the qualifying arms, not the mean of their rates. Activity before the 14-day window still counts when `startedAt` is older. The session identity list is the same identities in the same order as `identities`.
- S4: `leaseWaitMs` counts a multi-identity prefix run once, includes an unqualified run's wait, includes a no-prefix run with `lease_wait_ms`, and excludes the fallback execution span. The total matches the overlap of the stored wait intervals with the session window.
- S5: a terminal run with `workerStartedAt` null and no sample adds `[createdAt, concludedAt)` hours. A hosted run with `workerStartedAt` set and no sample adds no execution hours. Malformed `prefixIdentities` and a bad timestamp do not throw and do not fail the report.
- S6: median of `[1, 2, 3]` is 2 and median of `[1, 2, 3, 4]` is 2.5. Lease wait on the run is not added to `wallMs`. Each arm reports samples, completions, busy hours, completions per busy hour, terminal runs, tagged failures, and load-failure rate. Zero busy hours yields a null rate. Zero terminal runs yields a null failure rate. A measured zero rate stays `0`.
- S7: a tagged terminal run with no sample still counts in `terminalRuns` and `loadAttributableFailures` when `prefixIdentities` names the identity. A `done` run counts as a completion and not as a failure. One run id counts once per identity across retries and repeated prefix entries, and counts separately for each distinct identity.
- S8: identity A with 2 completions and 1 busy hour plus identity B with 2 completions and 3 busy hours yields aggregate `1` (`4/4`), not the mean of the two rates. The token is `brokered_gte_baseline` when the brokered aggregate is greater or equal, and `brokered_lt_baseline` otherwise. Both aggregates null yields `comparison: "unknown"`.
- S9: 5 complete samples in each cohort qualify the identity. 5 baseline and 4 brokered omit it with reason `omitted: baseline 5/5, brokered 4/5 complete samples in the 14-day window` and those sample counts. A large completion count on the omitted identity changes neither the 14-day aggregate nor the session aggregate. The omitted identity is absent from `identities` and from `session.identities`.
- S10: empty inputs return the exact unit, `hourAlignment: "utc"`, the 14-day `asOf`, `windowStart`, `windowMs`, and `minSamples`, empty `identities` and `omitted`, null aggregate rates, `comparison: "unknown"`, `session: null`, and the four-row coverage gap passed in by the caller. Assert the full key set. The cropped status mockups are not a smaller schema.
- S11: coverage stays in Claude, Codex, OpenCode, Grok order. Claude can be `observed` with zero counts. The other three stay `unobserved` with `counts: null`. A null session passed with Claude `counts: null` keeps that null. A direct `reportThroughput` test, once that export exists, uses an open marker and asserts Claude counts come from `readBypassCoverage` for that session, including an event whose command is not a qualifying identity. The same test with no open marker asserts Claude `counts: null` and that a throwing `bypassEvents.counts` is not called.
- S12 in `test/lease/throughput.test.ts`, `test/cli/cli.test.ts`, and `test/session/wrapup.test.ts`: a thrown store load or a thrown bypass read produces `{ unit, error }` and no other throughput keys. The CLI status test still prints `runs` and `machine` and exits 0. The wrapup test keeps `## Costs` and the rest of the summary, and the Throughput section is only the heading, a blank line, and `Throughput unavailable: <message>`. No partial session or coverage lines remain.
- S13 in `test/cli/cli.test.ts` and `test/mcp/server.test.ts`: unfiltered CLI and MCP status both return `{ runs, machine, throughput }` with equal throughput values and the full successful key set. `status --active` and `status <id>` stay arrays with no `throughput` key. No open session yields `session: null` and Claude `counts: null`. In `test/mcp/server.test.ts`, the `status` tool description contains `throughput`, `Median wall time and load-failure rate: lower is better.`, and `Completions per busy hour: higher is better.` In `test/docs/throughput-guidance.test.ts`, `docs/setup.md` contains the unit, the five-sample 14-day rule, `Hours are UTC.`, the omitted-identity rule, the session window, per-identity session counts, session-wide lease wait and bypass counts, the `unobserved` gap, `Filtered status is unchanged.`, `Median wall time and load-failure rate: lower is better.`, `Completions per busy hour: higher is better.`, and the sentence that the aggregate is the sum of qualified completions divided by the sum of busy hours, separately for each arm.
- S14 in `test/lease/throughput.test.ts` and `test/session/wrapup.test.ts`: `formatThroughputSection` of the approved wrapup illustration equals the architecture markdown from `## Throughput` through the `Coverage:` line, including `heavy commands completed per hour: baseline 1.0, brokered 1.0` and the omitted bullet. A rate of `1.25` stays `1.25`. The section does not contain `per minute`, `lower is better`, or `higher is better`. `buildSummary`, given that report, places the section after `Started:` and before `## Costs`, with the blank line before `## Costs` preserved.
- S15: the no-activity illustration prints `Omitted:` and a blank line, lists the qualifying identity with `completions 0, busy hours 0, load-attributable failures 0` on both arms, prints `baseline n/a, brokered n/a`, `0 ms` lease wait, Claude zero counts, and `unobserved` for Codex, OpenCode, and Grok.
- S16: `error: "bypass coverage read failed"` returns only `## Throughput`, a blank line, and `Throughput unavailable: bypass coverage read failed`.
- S17: a successful report with `session: null` ends with `No open session.` and does not contain `### This session`, `Lease wait`, `Bypass`, `Coverage:`, or `denied`.
- S18 in `test/store/throughput.test.ts`: against a temporary checkout database, a sample ended before the 14-day window is absent from the comparison load and present in the session load when `startedAt` is earlier. An in-flight run is returned. `EXPLAIN QUERY PLAN` for the concluded statement searches `runs_active`. The sample statement may scan; assert its SQL text contains the `ended_at` bounds. Malformed `prefix_identities` does not throw. A no-prefix run whose wait overlaps the session is returned by the lease-wait read. After the load, run rows, attempt verdict columns, and sample rows are unchanged, and no `leases.db` is created.

Run `npm run test:file -- test/lease/throughput.test.ts test/store/throughput.test.ts test/cli/cli.test.ts test/mcp/server.test.ts test/session/wrapup.test.ts test/docs/throughput-guidance.test.ts`. Report the red inventory by scenario and file. Existing tests in the appended files stay green.

### Task 2. Move the baseline constants and add the read-only throughput load

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/baseline.ts, src/store/sqlite.ts, src/store/store.ts
**Covers:** S18

Create `src/lease/baseline.ts` with no imports:

```ts
export const BASELINE_MIN_SAMPLES = 5;
export const BASELINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
```

Delete the private copies in `src/store/sqlite.ts` and import these two. The cohort selector's SQL and decisions stay the same. Do not export a second copy from `throughput.ts`.

Add the row types and one store method. SQL stays in `sqlite.ts`. Export the four statement strings as `throughputSql` so S18 can `EXPLAIN` them without a test-only connection hook. The method takes no write lock and does not run `BEGIN IMMEDIATE`.

```ts
export type ThroughputRun = {
  id: string;
  checkout: string;
  cohort: Cohort;
  createdAt: number;
  concludedAt: number | null;
  status: string;
  leaseWaitMs: number;
  leaseWaitStartedAt: number | null;
  prefixIdentities: string | null;
  loadAttributable: boolean | null;
  workerStartedAt: number | null;
};
export type ThroughputSample = {
  checkout: string;
  kind: CommandSampleKind;
  command: string;
  cohort: Cohort;
  runId: string;
  startedAt: number;
  endedAt: number;
  wallMs: number;
};
export type ThroughputWindow = { runs: ThroughputRun[]; samples: ThroughputSample[]; leaseWaitRuns: ThroughputRun[] };

throughput: {
  /** Read-only rows for the closed window [start, end]. `runs` are prefix members.
   * `leaseWaitRuns` includes no-prefix runs whose wait overlaps that window. */
  load(window: { start: number; end: number }): ThroughputWindow;
};
```

`runs` is the concatenation, deduped by id, of two statements. Do not `OR` them into one statement.

- `concluded_at >= start AND concluded_at <= end`, with `prefix_identities` not null and not `[]`.
- `concluded_at IS NULL`, with the same prefix restriction.

`samples` is one statement: `ended_at >= start AND ended_at <= end`, returning checkout, kind, command, cohort, run id, `started_at`, `ended_at`, and `wall_ms`. The predicate stays in SQL. Do not add an index.

`leaseWaitRuns` is every run, with or without a prefix, whose stored wait overlaps `[start, end]`. Overlap is half-open. Include a row when `lease_wait_ms > 0` and `[created_at, created_at + lease_wait_ms)` overlaps the window, or when `lease_wait_started_at` is set and `[lease_wait_started_at, openEnd)` overlaps it. `openEnd` is `concluded_at` when that value is set and greater than or equal to `lease_wait_started_at`; otherwise it is `end`. A no-prefix run is a normal result, not an error.

Map each run with the latest attempt only: `load_attributable` and `started_at` via `ORDER BY n DESC LIMIT 1`. `workerStartedAt` is that `started_at`, not `launched_at`. A missing attempt yields nulls. A missing `cohort` is `brokered`. `leaseWaitMs` null is `0`. Return `prefix_identities` as the stored string. Do not parse it in SQL, and do not drop a malformed string. `json_each` on invalid JSON is not used on this path.

`F9 S18` goes green here. Run `npm run test:file -- test/store/throughput.test.ts test/lease/cohorts.test.ts test/store/cohorts.test.ts` and `npm run typecheck`. The selector tests stay green. Pure throughput tests stay red until Task 3.

### Task 3. Aggregate and format the report from plain rows

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/throughput.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S14, S15, S16, S17

Create `src/lease/throughput.ts`. It exports `aggregateThroughput` and `formatThroughputSection` and the report types from the architecture Interfaces block. It does not import `node:sqlite`, open a database, call `Date.now`, or read `process.env`. It does not import `src/lease/baseline.ts` in this task; the caller passes `windowMs` and `minSamples`. Task 5 adds the orchestrator import.

`aggregateThroughput` accepts `{ asOf, windowMs, minSamples, runs, samples, session, coverage }` and returns the report. `windowStart = asOf - windowMs`. The caller may pass a superset of rows. Comparison figures use only rows inside the closed 14-day window. Session figures use `[session.startedAt, asOf]`. Dedupe runs by id before either calculation.

An identity is checkout plus kind plus command. Parse `prefixIdentities` as JSON. A string element splits on the first `": "` and the command is `normalizeCommand` from `src/lease/size.ts`. An object element `{ kind, command }` is accepted. Unknown kinds, empty commands, malformed JSON, and duplicate identities on one run contribute nothing further. The checkout is the run's checkout. Pre-F8 null prefixes are not terminal members. Their samples still count. Sort identities by checkout, then kind order `setup`, `prepare`, `test`, then command. `session.identities` repeats that order. Omitted identities use the same order.

A run is terminal only when `concludedAt` is set and `status` is `done`, `error`, `stopped`, `timeout`, or `never_started`. A completion is a terminal `done` run. One run counts once per identity. The aggregate does not dedupe one run across identities. `loadAttributable === true` counts. Null and false do not.

Busy hours are UTC hour indexes, `Math.floor(ms / 3_600_000)`. Intervals are half-open. A zero-length interval becomes `[start, start + 1)`. Drop a non-finite bound or `end < start`. Clip comparison intervals to `[windowStart, asOf + 1)` and session intervals to `[startedAt, asOf + 1)`. Hours run from `floor(left / hour)` through `floor((right - 1) / hour)` inclusive. An interval that ends on an hour boundary does not enter the next hour. One identity and one cohort share one set. Cohorts do not share a set. The denominator is the set size, not summed lengths.

Occupancy for one identity and cohort is the union of three sources. Sample rows for that identity with `endedAt` in `[windowStart, asOf]` contribute `[startedAt, endedAt)` on the sample's cohort. `wallMs` is not the bound. Lease-wait intervals apply to every parsed prefix identity on the run's cohort: `[createdAt, createdAt + leaseWaitMs)` when `leaseWaitMs > 0`, and `[leaseWaitStartedAt, openEnd)` when the start is finite. `openEnd` is `concludedAt` when the run is terminal and `concludedAt >= leaseWaitStartedAt`; otherwise `asOf` when `concludedAt` is null. Union those two spans. Baseline runs with no stored wait add none. Fallback, only when the run is terminal, the identity is on the prefix, and no sample exists for that run and identity: add `[createdAt, concludedAt)` when `workerStartedAt` is null. A non-null `workerStartedAt` adds no execution interval. An in-flight run is not a completion, not a terminal run, and not a tagged failure.

Qualification counts samples with `endedAt` in `[windowStart, asOf]`, per identity and cohort. Both cohorts need at least `minSamples`. An identity that fails is omitted with reason `omitted: baseline <b>/<min>, brokered <r>/<min> complete samples in the 14-day window` and the actual counts. It is absent from both aggregates and from `session.identities`.

For a qualifying arm, median wall time sorts a copy of finite nonnegative `wallMs` values. Odd counts take the middle. Even counts take the mean of the two central values. A bad `wallMs` is skipped for the median and still contributes a usable interval. Completions per busy hour is `completions / busyHours` when `busyHours > 0`, otherwise null. Zero over a positive hour count is `0`. Load-failure rate is tagged terminal runs over terminal runs, null when the terminal count is `0`. The arm aggregate is one division of summed completions by summed busy hours across qualifying identities. Summed busy hours of `0` make that aggregate null. `comparison` is `unknown` when either aggregate is null, `brokered_gte_baseline` when the brokered aggregate is greater than or equal, and `brokered_lt_baseline` otherwise.

Session arms carry only `completions`, `busyHours`, and `loadAttributableFailures` for the session window. A qualifying identity with no session activity is listed with zeros. Session totals sum those arms. `completionsPerBusyHour` is that sum, null only when the summed busy hours are `0`. `leaseWaitMs` is the sum, once per run, of the overlap between that run's wait intervals and `[startedAt, asOf]`. Overlap length is `max(0, min(end, asOf) - max(start, startedAt))`. No-prefix and unqualified runs count. The fallback span does not. Coverage is passed through unchanged. When `session` is null, the report's `session` is null and coverage is the array the caller passed.

`formatThroughputSection` prints the architecture's approved lines. A null rate prints `n/a`. A finite rate within `1e-9` of an integer number of tenths prints with one fractional digit (`1` as `1.0`, `0` as `0.0`, `1.2` as `1.2`). Any other finite rate prints the shortest round-trip decimal (`1.25` stays `1.25`). JSON numbers are not passed through this formatter. Counts and millisecond walls are base-10 integers. The arm line prints `load-failure <tagged>/<terminal>`, including `0/0`. A null median prints `n/a` in the millisecond slot. The comparison token is verbatim inside the parentheses. `Omitted:` is always printed. An empty omitted list is that heading and a blank line. On `report.error`, return only the heading, a blank line, and `Throughput unavailable: <message>`. When `session` is null, end after the omitted block with a blank line and `No open session.` Do not print direction sentences or a per-minute rate.

The qualified and no-activity fixtures are formatter inputs. They are not required to be one possible output of `aggregateThroughput`: the approved qualified session shows one brokered tagged failure while that illustration's 14-day brokered arm shows `0/7`. Print the given report. Do not recompute it.

`F9 S1` through `S11` and `S14` through `S17` go green here, except the `reportThroughput` half of S11, which stays red until Task 5. Run `npm run test:file -- test/lease/throughput.test.ts` and `npm run typecheck`.

### Task 4. Document throughput on unfiltered status

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S13

Edit only `docs/setup.md`. Extend the existing unfiltered status JSON example with a `throughput` sibling. Keep the illustrated `machine` object. Use the empty-report shape: the unit, `hourAlignment: "utc"`, null aggregate rates, `comparison: "unknown"`, empty `identities` and `omitted`, `session: null`, and the four coverage rows with Claude `counts: null` and the other three `unobserved`. Do not present that crop as the schema, and do not invent a second unit.

Add a short paragraph beside that example. It states the unit, qualification at five complete samples in both cohorts over the inclusive 14-day window, that hours are UTC, that an omitted identity is reported with its reason and excluded from both aggregates, that an open session adds per-identity session completions, busy hours, and load-attributable failures, that lease wait and bypass counts are session-wide, that Codex, OpenCode, and Grok stay `unobserved`, and that filtered status is unchanged. Include these sentences exactly: `Median wall time and load-failure rate: lower is better.` and `Completions per busy hour: higher is better.` Also state that each arm's aggregate is the sum of qualified completions divided by the sum of busy hours. Do not say that `status` or wrapup prints those direction sentences inside the JSON or the Throughput section. Do not edit files outside `docs/`.

Run `npm run test:file -- test/docs/throughput-guidance.test.ts`. No source edit, so no typecheck. The CLI and MCP halves of S13 stay red until Task 6.

### Task 5. Load rows and coverage in reportThroughput

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** src/lease/throughput.ts
**Covers:** S10, S11, S12

Add `reportThroughput` to `src/lease/throughput.ts`. It imports `BASELINE_MIN_SAMPLES` and `BASELINE_WINDOW_MS` from `./baseline.ts` and `readBypassCoverage` from `./coverage.ts`. It takes `{ store, now: () => number }` and a session marker or null. `asOf` is `now()`. It does not read `process.env` or open `leases.db`.

The comparison load is `store.throughput.load({ start: asOf - BASELINE_WINDOW_MS, end: asOf })`. When the marker is non-null and `startedAt` is earlier than that window start, load `{ start: startedAt, end: asOf }` as well and use those extra rows only for session identity metrics. Lease-wait rows are always loaded for `[startedAt, asOf]` when a session is in scope, including in-flight and no-prefix runs. Merge by run id. Pass the superset to `aggregateThroughput` with the baseline constants.

When the session is non-null, call `readBypassCoverage(store, { sessionId: marker.id, since: marker.startedAt, until: asOf + 1 })` and pass that array through. When the session is null, do not call `readBypassCoverage`. Pass the static gap: Claude `observed` with `counts: null`, then Codex, OpenCode, and Grok `unobserved` with `counts: null`.

A throw from the store load, the session read, or the bypass read returns `{ unit: "heavy commands completed per hour", error: <message> }` and nothing else. `message` is `error.message` when the throw is an `Error`, otherwise `String(error)`. Do not return partial session or coverage fields. An empty database is a successful report, not an error.

`F9 S10` through the orchestrator and the pure error-object half of `F9 S12` go green here. Run `npm run test:file -- test/lease/throughput.test.ts test/store/throughput.test.ts` and `npm run typecheck`. CLI and wrapup tests stay red until Tasks 6 and 7.

### Task 6. Attach throughput to unfiltered status

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 5
**Files:** src/dispatch/status.ts, src/cli/args.ts, src/mcp/tools.ts, test/dispatch/status.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts
**Covers:** S12, S13

Unfiltered status (`ids` absent or empty, and `active` not true) returns `{ runs, machine, throughput }`. `throughput` is a sibling of `machine`. Build `runs` first, so the existing `importAttemptSamples` loop has already run, then call `reportThroughput`. The open marker is `store.session.latest()` only when that marker's `finishedAt` is unset. A missing or finished marker passes null. Filtered status, including one or more ids and `active: true`, returns the `StatusRow[]` it returns today and does not call `reportThroughput`.

If `reportThroughput` throws despite Task 5's catch, status still catches it, sets `throughput` to `{ unit, error }`, and returns `runs` and `machine`. Status still exits 0. A `machine.error` and a `throughput.error` are independent.

In `src/cli/args.ts`, change the status usage parenthetical to `unfiltered: {runs, machine, throughput}; filtered: run array`. Add no flag. The CLI keeps printing the JSON `status()` returns.

In `src/mcp/tools.ts`, replace the `status` tool description with: `Where runs stand, without waiting. Unfiltered status returns {runs, machine, throughput}. throughput is the checkout-database comparison in heavy commands completed per hour, not a field of machine. Median wall time and load-failure rate: lower is better. Completions per busy hour: higher is better. ids or active filtering returns a StatusRow array with no throughput key.`

Update the existing exact key-set assertions that expect `["machine", "runs"]` so they expect `["machine", "runs", "throughput"]`. Those are `f6Summary` and `F6 S1` in `test/dispatch/status.test.ts`, `F6 S8` and `F7 S12` in `test/cli/cli.test.ts`, and `F6 S8` in `test/mcp/server.test.ts`. Do not weaken their `runs` and `machine` assertions. Do not edit `F9 S*` assertions.

`F9 S12`'s CLI half and `F9 S13`'s CLI and MCP halves go green here. The docs half of S13 is Task 4. The wrapup half of S12 stays red until Task 7. Run `npm run test:file -- test/cli/cli.test.ts test/mcp/server.test.ts test/dispatch/status.test.ts` and `npm run typecheck`.

### Task 7. Insert the Throughput section into the session summary

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 5
**Files:** src/session/summary.ts, src/session/wrapup.ts
**Covers:** S12, S14

`buildSummary` gains a required `throughput` report on its input. It inserts `formatThroughputSection(report)` after the `Started:` line and before `## Costs`. The formatter's first line is `## Throughput` and its last line is content. Keep the blank line that already precedes `## Costs`. On an error report the section is only the heading, a blank line, and `Throughput unavailable: <message>`. The costs section and the rest of the summary still render.

`wrapupSummary` already loads the requested marker. Before `buildSummary`, import samples for the runs in the comparison window and, when `marker.startedAt` is earlier than `asOf - BASELINE_WINDOW_MS`, for the runs in the session window. Use `store.throughput.load` to find those run ids, then `importAttemptSamples` for each of their attempts. Import stays idempotent and writes only `command_samples`. Then call `reportThroughput` with that marker and `ctx.now`. Pass the returned report to `buildSummary`. A throw from import or from `reportThroughput` becomes `{ unit, error }` and does not skip the summary write.

Update the existing direct `buildSummary` calls in `test/session/wrapup.test.ts` so they pass a report. Use `reportThroughput` on that test's store when the test already has a clock and a store; otherwise pass the empty successful report from `aggregateThroughput` with no session. Do not change what those tests assert about costs, outcomes, or tracker notes. Do not weaken the new `F9 S*` assertions.

`F9 S12`'s wrapup half and `F9 S14`'s placement assertion go green here. Run `npm run test:file -- test/session/wrapup.test.ts test/lease/throughput.test.ts` and `npm run typecheck`. After this task and Task 6 have both landed, the controller runs `npm run test:quiet`. That suite is green before Task 8 starts.

### Task 8. Add the idempotent sign-off harness

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6, Task 7
**Files:** scripts/f9-signoff.ts
**Covers:** S19

Start only after `npm run test:quiet` is green. No accounts or credentials are needed. Do not write `.maestro/signoff/*.local.json`.

Write `scripts/f9-signoff.ts`, run as `node scripts/f9-signoff.ts <command>`. It is the only setup command. The tree is `/tmp/maestro-f9-qa`, with `home/` and `checkout/` under it. On startup, resolve that root and refuse, with a non-zero exit, when its realpath equals or overlaps `os.homedir()/.maestro` or this source checkout. Create and reseed only files inside that root. `reset` removes only `/tmp/maestro-f9-qa` and exits 0 when it is already absent. A second `setup` reseeds the same tree. The script hardcodes this root. It does not read `process.env` and it does not follow `MAESTRO_HOME` or `HOME` from the parent process. When it calls `status`, the `env` object it passes sets `HOME` and `MAESTRO_HOME` to `/tmp/maestro-f9-qa/home`. Inject a fake `HostProbe` and a clock. Do not start a model CLI, cmux, herdr, or `session wrapup`.

Commands:

- `setup` creates the home and the checkout, writes a minimal `config.yml` that `loadConfig` accepts, seeds the qualified fixture into `checkout/.maestro/maestro.db`, and prints the status JSON, the qualified wrapup markdown, the database path, the `asOf` it used, and the other commands below.
- `seed <case>` reseeds only that database for `qualified`, `omitted`, `empty`, `no-activity`, or `no-session`, and prints the CLI status command. `unavailable` is not a database seed.
- `markdown <case>` prints `formatThroughputSection` for `qualified`, `no-activity`, `no-session`, or `unavailable` at the fixed wrapup clock. It does not write the live status database.
- `status <case>` prints the in-process status envelope. `unavailable` is `{ runs, machine, throughput: { unit, error: "bypass coverage read failed" } }` from an injected throwing bypass read. The other cases call `status` against the seeded temp checkout.
- `reset` deletes only `/tmp/maestro-f9-qa`.

Status seeds place every interval inside the current UTC hour so a later live `status` still sees them. Markdown uses `2026-11-12T08:30:00.000Z` and does not claim those live rates equal the illustration. `markdown qualified` prints the approved wrapup block, including `Aggregate: baseline 1.2, brokered 1.5 (brokered_gte_baseline)`, the exact session rate line `heavy commands completed per hour: baseline 1.0, brokered 1.0`, and `Load-attributable failures: baseline 0, brokered 1`. Build that block from the illustration report. Do not force `aggregateThroughput` to emit a session tagged count that the same report's 14-day arm does not contain. `markdown no-activity`, `markdown no-session`, and `markdown unavailable` match the approved no-activity, no-open-session, and unavailable copy.

The qualified database fixture has 8 baseline and 7 brokered complete samples for `test: npm run test:quiet`, one omitted `prepare` identity at 4 baseline and 5 brokered samples, one open session marker, `18000` ms of session lease wait, and one Claude `denied` plus two Claude `passed` bypass events. `omitted` seeds only the underfilled identity. `empty` is a fresh database. `no-activity` keeps the qualified identity and an open marker with no session runs and no bypass events. `no-session` keeps the qualified identity and writes no open marker. Checkout strings may be `/work/app` so the printed identity lines match the mockups. The temp checkout path is still `/tmp/maestro-f9-qa/checkout`.

The printed status command is `MAESTRO_HOME=/tmp/maestro-f9-qa/home node <worktree>/src/cli/bin.ts status`, run with cwd `/tmp/maestro-f9-qa/checkout`. Print the absolute worktree bin. Do not print a path inside the throwaway checkout.

Before finishing, run `setup`, `markdown qualified`, `markdown no-activity`, `markdown no-session`, `markdown unavailable`, `seed omitted`, `seed empty`, `status unavailable`, and `reset`. Confirm `reset` leaves the real `~/.maestro` untouched and that a second `setup` reseeds a clean tree. Do not run `maestro session wrapup`.

## Scenario coverage map

| Scenario | Task |
|---|---|
| S1 | Task 3 |
| S2 | Task 3 |
| S3 | Task 3 |
| S4 | Task 3 |
| S5 | Task 3 |
| S6 | Task 3 |
| S7 | Task 3 |
| S8 | Task 3 |
| S9 | Task 3 |
| S10 | Task 3 (pure empty report) and Task 5 (orchestrator on an empty store) |
| S11 | Task 3 (passed-through coverage) and Task 5 (session read versus the static gap) |
| S12 | Task 5 (error object), Task 6 (status keeps `runs` and `machine`), and Task 7 (wrapup keeps costs) |
| S13 | Task 4 (`docs/setup.md`) and Task 6 (CLI, MCP, and the tool description) |
| S14 | Task 3 (formatter) and Task 7 (section placement) |
| S15 | Task 3 |
| S16 | Task 3 |
| S17 | Task 3 |
| S18 | Task 2 |
| S19 | Task 8 (manual sign-off) |

Task 1 writes the failing test for every automated row before any task in the table runs.
