# Wrapup/status throughput stats against baseline build plan

**Status:** Approved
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
- Implementation refinement of the architecture's one read method. `Store.throughput.load({ start, end })` returns `{ runs, samples, leaseWaitRuns }`. `runs` are the prefix-member reads. `samples` are the windowed `command_samples` rows. `leaseWaitRuns` are the wait rows for that same window, including runs with no prefix. `aggregateThroughput` takes `leaseWaitRuns` as its own argument. Session `leaseWaitMs` is computed from those rows, not from the prefix `runs` array. That is how a no-prefix wait reaches the report. The architecture's `{ runs, samples }` return is this method; `leaseWaitRuns` is the third collection the session total needs, still one read API and still no migration.
- Implementation refinement of the architecture's optional `error?` field. `ThroughputReport` is the union `ThroughputSuccess | ThroughputError`. `ThroughputError` is `{ unit: "heavy commands completed per hour"; error: string }` and has no other keys. `ThroughputSuccess` has every success field in the architecture Interfaces block and has no `error` key. `formatThroughputSection`, unfiltered `status`, and `buildSummary` narrow with `"error" in report` before reading success fields. A failed read is that variant, not a success object with an extra `error` property.
- Session `leaseWaitMs` unions the closed span `[createdAt, createdAt + leaseWaitMs)` and the open span `[leaseWaitStartedAt, openEnd)` before intersecting that union with `[startedAt, asOf]`. `src/dispatch/stop.ts` (the unhosted stop path around lines 67–71) adds the open remainder onto `lease_wait_ms` and leaves `lease_wait_started_at` set, so both columns describe overlapping time. The overlapped region counts once. The same union is used for busy-hour occupancy.

## Waves

Wave 1 is Task 1 alone. Wave 2 holds the store load and the setup-doc paragraph. They are file-disjoint and depend only on Task 1. Row types live in `src/lease/throughput-types.ts`, owned by Task 2. Wave 3 is the pure aggregator, which imports those types, so it depends on Task 2 and does not share wave 2. Wave 4 is the orchestrator, which needs the store load and the pure function. Wave 5 wires unfiltered status and the wrapup section in parallel. They share no files and both call the orchestrator. Wave 6 is the sign-off script, after status and wrapup both run. Dependencies, rather than wave numbers alone, determine readiness. S12 stays red until Task 6 and Task 7 have both landed. S13's CLI and MCP assertions stay red until Task 6; its `docs/setup.md` assertion stays red until Task 4.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/throughput.test.ts, test/store/throughput.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts, test/session/wrapup.test.ts, test/docs/throughput-guidance.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18

Write the automated scenarios and do not edit production files or `docs/`. `test/lease/throughput.test.ts`, `test/store/throughput.test.ts`, and `test/docs/throughput-guidance.test.ts` do not exist yet; create them. Append to the existing CLI, MCP, and wrapup files. Dynamic-import `aggregateThroughput`, `formatThroughputSection`, and `reportThroughput` from `src/lease/throughput.ts`, the row types from `src/lease/throughput-types.ts`, and `BASELINE_MIN_SAMPLES` and `BASELINE_WINDOW_MS` from `src/lease/baseline.ts`, inside the tests that need them. A missing module fails that test. It must not be a static import that takes down the whole file, and it must not be reported as a pass. The pure-test clock is `2026-11-12T00:30:00.000Z` (`1794443400000`). The formatter clock is `2026-11-12T08:30:00.000Z` (`1794472200000`) with marker start `2026-11-12T08:00:00.000Z` (`1794470400000`). Do not read `process.env` except the one S1 case below, which saves and restores `TZ` in `finally`.

Leave the six existing key-set assertions as they are. They still expect `["machine", "runs"]`. Task 6 updates them in the same change that adds the key. Do not make `test/dispatch/status.test.ts` red in this task. The six lines are `test/dispatch/status.test.ts:154`, `test/dispatch/status.test.ts:378`, `test/cli/cli.test.ts:787`, `test/cli/cli.test.ts:850`, `test/mcp/server.test.ts:656`, and `test/mcp/server.test.ts:726`.

- S1 in `test/lease/throughput.test.ts`: two runs of one identity in one UTC hour produce `busyHours === 1` for that cohort. `[2026-11-11T23:30:00.000Z, 2026-11-12T00:10:00.000Z)` produces 2. An interval ending exactly at `2026-11-12T00:00:00.000Z` produces 1. An interval ending at `2026-11-12T00:00:00.001Z` produces 2. A sample and a lease-wait span in the same hour count once. The same hour occupied by both cohorts counts once in each cohort. A zero-length interval (`end === start`) still marks its hour. A non-finite bound and an interval with `end < start` are dropped. Run the same rows with `TZ` unset and with `TZ=Pacific/Kiritimati` and require the same hour set. Also assert the exported baseline constants are `5` and `14 * 24 * 60 * 60 * 1000`.
- S2: an in-flight run (`concludedAt` null) whose `leaseWaitStartedAt` is `asOf - 90 minutes` adds busy hours through `asOf` and adds no completion and no terminal run. A sample already imported for that run still counts toward the sample floor and the median.
- S3: for `[startedAt, asOf]`, every qualifying identity reports session completions, busy hours, and load-attributable failures per cohort. A qualifying identity with no session activity stays listed with zeros. An unqualified identity is absent from `session.identities` and from the session sums. The session aggregate equals the sum of the qualifying arms, not the mean of their rates. Activity before the 14-day window still counts when `startedAt` is older. The session identity list is the same identities in the same order as `identities`.
- S4: `leaseWaitMs` is computed from the `leaseWaitRuns` argument, not from prefix `runs`. It counts a multi-identity prefix run once, includes an unqualified run's wait, includes a no-prefix run that appears only in `leaseWaitRuns`, and excludes the fallback execution span. A stopped run with both columns set counts the union once. Use `createdAt = 1_700_000_000_000`, `leaseWaitMs = 10_000`, `leaseWaitStartedAt = createdAt + 6_000`, `concludedAt = createdAt + 10_000`, `status: "stopped"`, session `[createdAt, createdAt + 20_000]`. The closed span is `[createdAt, createdAt + 10_000)` and the open span is `[createdAt + 6_000, createdAt + 10_000)`. The session total is `10_000`, not `14_000`. A second S4 test seeds a temporary checkout database with one no-prefix run (`prefixIdentities` null, `leaseWaitMs: 18000`, both timestamps inside the session) and calls `reportThroughput`. The report's `session.leaseWaitMs` is `18000`, and that run creates no identity. That half stays red until Task 5.
- S5: a terminal run with `workerStartedAt` null and no sample adds `[createdAt, concludedAt)` hours. A hosted run with `workerStartedAt` set and no sample adds no execution hours. Malformed `prefixIdentities` and a bad timestamp do not throw and do not fail the report.
- S6: median of `[1, 2, 3]` is 2 and median of `[1, 2, 3, 4]` is 2.5. Lease wait on the run is not added to `wallMs`. Each arm reports samples, completions, busy hours, completions per busy hour, terminal runs, tagged failures, and load-failure rate. Zero busy hours yields a null rate. Zero terminal runs yields a null failure rate. A measured zero rate stays `0`.
- S7: a tagged terminal run with no sample still counts in `terminalRuns` and `loadAttributableFailures` when `prefixIdentities` names the identity. A `done` run counts as a completion and not as a failure. One run id counts once per identity across retries and repeated prefix entries, and counts separately for each distinct identity.
- S8: identity A with 2 completions and 1 busy hour plus identity B with 2 completions and 3 busy hours yields aggregate `1` (`4/4`), not the mean of the two rates. The token is `brokered_gte_baseline` when the brokered aggregate is greater or equal, and `brokered_lt_baseline` otherwise. Both aggregates null yields `comparison: "unknown"`.
- S9: 5 complete samples in each cohort qualify the identity. 5 baseline and 4 brokered omit it with reason `omitted: baseline 5/5, brokered 4/5 complete samples in the 14-day window` and those sample counts. A large completion count on the omitted identity changes neither the 14-day aggregate nor the session aggregate. The omitted identity is absent from `identities` and from `session.identities`.
- S10: empty inputs return the success variant: the exact unit, `hourAlignment: "utc"`, the 14-day `asOf`, `windowStart`, `windowMs`, and `minSamples`, empty `identities` and `omitted`, null aggregate rates, `comparison: "unknown"`, `session: null`, and the four-row coverage gap passed in by the caller. Assert `"error" in report` is false and the full success key set is present. The cropped status mockups are not a smaller schema. An error result is the error variant, not this object with an extra key.
- S11: coverage stays in Claude, Codex, OpenCode, Grok order. Claude can be `observed` with zero counts. The other three stay `unobserved` with `counts: null`. A null session passed with Claude `counts: null` keeps that null. A direct `reportThroughput` test, once that export exists, uses an open marker and asserts Claude counts come from `readBypassCoverage` for that session, including an event whose command is not a qualifying identity. The same test with no open marker asserts Claude `counts: null` and that a throwing `bypassEvents.counts` is not called.
- S12 in `test/lease/throughput.test.ts`, `test/cli/cli.test.ts`, and `test/session/wrapup.test.ts`: a thrown store load or a thrown bypass read returns the error variant `{ unit, error }` and no success keys. The CLI status test still prints `runs` and `machine` and exits 0. The wrapup load-throw case uses the `fixture()` store with `throughput.load` throwing `new Error("load failed")`. The summary still contains `## Costs`, and the Throughput section is only the heading, a blank line, and `Throughput unavailable: load failed`. A separate wrapup case whose sample import throws still writes a success section. Import is not the unavailable path. No partial session or coverage lines remain beside an error.
- S13 in `test/cli/cli.test.ts` and `test/mcp/server.test.ts`: unfiltered CLI and MCP status both return `{ runs, machine, throughput }` with equal throughput values and the full successful key set. `status --active` and `status <id>` stay arrays with no `throughput` key. No open session yields `session: null` and Claude `counts: null`. In `test/mcp/server.test.ts`, the `status` tool description contains `throughput`, `Median wall time and load-failure rate: lower is better.`, and `Completions per busy hour: higher is better.` In `test/docs/throughput-guidance.test.ts`, `docs/setup.md` contains these exact strings: `heavy commands completed per hour`, `Hours are UTC.`, `Filtered status is unchanged.`, `Median wall time and load-failure rate: lower is better.`, and `Completions per busy hour: higher is better.` It also contains the five-sample 14-day rule, the omitted-identity rule, the session window, per-identity session counts, session-wide lease wait and bypass counts, the `unobserved` gap, and the sentence that the aggregate is the sum of qualified completions divided by the sum of busy hours, separately for each arm.
- S14 in `test/lease/throughput.test.ts` and `test/session/wrapup.test.ts`: `formatThroughputSection` of the approved wrapup illustration equals the architecture markdown from `## Throughput` through the `Coverage:` line, including `heavy commands completed per hour: baseline 1.0, brokered 1.0` and the omitted bullet. A rate of `1.25` stays `1.25`. The section does not contain `per minute`, `lower is better`, or `higher is better`. `buildSummary`, given that success report, places the section after `Started:` and before `## Costs`, with the blank line before `## Costs` preserved.
- S15: the no-activity illustration prints `Omitted:` and a blank line, lists the qualifying identity with `completions 0, busy hours 0, load-attributable failures 0` on both arms, prints `baseline n/a, brokered n/a`, `0 ms` lease wait, Claude zero counts, and `unobserved` for Codex, OpenCode, and Grok.
- S16: the error variant `{ unit: "heavy commands completed per hour", error: "bypass coverage read failed" }` returns only `## Throughput`, a blank line, and `Throughput unavailable: bypass coverage read failed`. Narrow on `"error" in report`. Do not read `session` or `identities` on that variant.
- S17: a success report with `session: null` ends with `No open session.` and does not contain `### This session`, `Lease wait`, `Bypass`, `Coverage:`, or `denied`.
- S18 in `test/store/throughput.test.ts`: against a temporary checkout database, a sample ended before the 14-day window is absent from the comparison load and present in the session load when `startedAt` is earlier. An in-flight run is returned. `EXPLAIN QUERY PLAN` for the concluded statement searches `runs_active`. The sample statement may scan; assert its SQL text contains the `ended_at` bounds. Malformed `prefix_identities` does not throw. A no-prefix run whose wait overlaps the session is returned on `leaseWaitRuns` and is absent from `runs`. After the load, run rows, attempt verdict columns, and sample rows are unchanged, and no `leases.db` is created.

Run `npm run test:file -- test/lease/throughput.test.ts test/store/throughput.test.ts test/cli/cli.test.ts test/mcp/server.test.ts test/session/wrapup.test.ts test/docs/throughput-guidance.test.ts`. Report the red inventory by scenario and file. Existing tests in the appended files stay green.

### Task 2. Move the baseline constants and add the read-only throughput load

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/baseline.ts, src/lease/throughput-types.ts, src/store/sqlite.ts, src/store/store.ts
**Covers:** S18

Create `src/lease/baseline.ts` with no imports:

```ts
export const BASELINE_MIN_SAMPLES = 5;
export const BASELINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
```

Delete the private copies in `src/store/sqlite.ts` and import these two. The cohort selector's SQL and decisions stay the same. Do not export a second copy from `throughput.ts`.

Create `src/lease/throughput-types.ts` and put the row types there. `src/store/store.ts` imports them. `src/lease/throughput.ts` will import them in Task 3. Do not define them in both files.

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
```

`Cohort` and `CommandSampleKind` are imported from `src/store/store.ts` only if that import does not cycle. If it would, define the two string unions in `throughput-types.ts` and have `store.ts` import them. SQL stays in `sqlite.ts`. Export the four statement strings as `throughputSql` so S18 can `EXPLAIN` them without a test-only connection hook. The method takes no write lock and does not run `BEGIN IMMEDIATE`.

```ts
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

`leaseWaitRuns` is every run, with or without a prefix, whose stored wait overlaps `[start, end]`. Overlap is half-open. Include a row when `lease_wait_ms > 0` and `[created_at, created_at + lease_wait_ms)` overlaps the window, or when `lease_wait_started_at` is set and `[lease_wait_started_at, openEnd)` overlaps it. `openEnd` is `concluded_at` when that value is set and greater than or equal to `lease_wait_started_at`; otherwise it is `end`. A no-prefix run is a normal result, not an error. It is not copied into `runs`.

Map each run with the latest attempt only: `load_attributable` and `started_at` via `ORDER BY n DESC LIMIT 1`. `workerStartedAt` is that `started_at`, not `launched_at`. A missing attempt yields nulls. A missing `cohort` is `brokered`. `leaseWaitMs` null is `0`. Return `prefix_identities` as the stored string. Do not parse it in SQL, and do not drop a malformed string. `json_each` on invalid JSON is not used on this path.

`F9 S18` goes green here. Run `npm run test:file -- test/store/throughput.test.ts test/lease/cohorts.test.ts test/store/cohorts.test.ts` and `npm run typecheck`. The selector tests stay green. Pure throughput tests stay red until Task 3. The store-to-report half of S4 stays red until Task 5.

### Task 3. Aggregate and format the report from plain rows

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/lease/throughput.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S14, S15, S16, S17

Create `src/lease/throughput.ts`. Import `ThroughputRun` and `ThroughputSample` from `./throughput-types.ts`. Do not redefine them. Export `aggregateThroughput`, `formatThroughputSection`, and the report union. It does not import `node:sqlite`, open a database, call `Date.now`, or read `process.env`. It does not import `src/lease/baseline.ts` in this task. The caller passes `windowMs` and `minSamples`. Task 5 adds the orchestrator import.

```ts
export type ThroughputError = { unit: "heavy commands completed per hour"; error: string };
export type ThroughputSuccess = {
  unit: "heavy commands completed per hour";
  hourAlignment: "utc";
  asOf: number;
  windowStart: number;
  windowMs: number;
  minSamples: number;
  aggregate: { baseline: number | null; brokered: number | null; comparison: "brokered_gte_baseline" | "brokered_lt_baseline" | "unknown" };
  identities: ThroughputComparison[];
  omitted: Array<{ identity: ThroughputIdentity; reason: string; baselineSamples: number; brokeredSamples: number }>;
  session: null | { id: number; startedAt: number; asOf: number; completions: { baseline: number; brokered: number }; busyHours: { baseline: number; brokered: number }; completionsPerBusyHour: { baseline: number | null; brokered: number | null }; loadAttributableFailures: { baseline: number; brokered: number }; leaseWaitMs: number; identities: SessionIdentity[] };
  coverage: Array<{ runtime: "claude" | "codex" | "opencode" | "grok"; coverage: "observed" | "unobserved"; counts: { denied: number; granted: number; passed: number; refused: number } | null }>;
};
export type ThroughputReport = ThroughputSuccess | ThroughputError;
```

The other success shapes are the architecture Interfaces types. `ThroughputSuccess` has no `error` field.

`aggregateThroughput` accepts `{ asOf, windowMs, minSamples, runs, samples, leaseWaitRuns, session, coverage }` and returns `ThroughputSuccess`. `leaseWaitRuns` is required. `windowStart = asOf - windowMs`. The caller may pass a superset of comparison and session rows in `runs` and `samples`. Comparison figures use only rows inside the closed 14-day window. Session identity figures use `[session.startedAt, asOf]`. Session `leaseWaitMs` uses `leaseWaitRuns` only. A no-prefix run that is absent from `runs` and present in `leaseWaitRuns` still adds its wait. Dedupe `leaseWaitRuns` by id before that sum. Do not also add waits from `runs` that were left out of `leaseWaitRuns`.

An identity is checkout plus kind plus command. Parse `prefixIdentities` as JSON. A string element splits on the first `": "` and the command is `normalizeCommand` from `src/lease/size.ts`. An object element `{ kind, command }` is accepted. Unknown kinds, empty commands, malformed JSON, and duplicate identities on one run contribute nothing further. The checkout is the run's checkout. Pre-F8 null prefixes are not terminal members. Their samples still count. Sort identities by checkout, then kind order `setup`, `prepare`, `test`, then command. `session.identities` repeats that order. Omitted identities use the same order.

A run is terminal only when `concludedAt` is set and `status` is `done`, `error`, `stopped`, `timeout`, or `never_started`. A completion is a terminal `done` run. One run counts once per identity. The aggregate does not dedupe one run across identities. `loadAttributable === true` counts. Null and false do not.

Busy hours are UTC hour indexes, `Math.floor(ms / 3_600_000)`. Intervals are half-open. A zero-length interval becomes `[start, start + 1)`. Drop a non-finite bound or `end < start`. Clip comparison intervals to `[windowStart, asOf + 1)` and session intervals to `[startedAt, asOf + 1)`. Hours run from `floor(left / hour)` through `floor((right - 1) / hour)` inclusive. An interval that ends on an hour boundary does not enter the next hour. One identity and one cohort share one set. Cohorts do not share a set. The denominator is the set size, not summed lengths.

Occupancy for one identity and cohort is the union of three sources, taken from `runs` and `samples`. Sample rows for that identity with `endedAt` in `[windowStart, asOf]` contribute `[startedAt, endedAt)` on the sample's cohort. `wallMs` is not the bound. Lease-wait intervals apply to every parsed prefix identity on the run's cohort. Build one union of `[createdAt, createdAt + leaseWaitMs)` when `leaseWaitMs > 0` and `[leaseWaitStartedAt, openEnd)` when the start is finite, then clip that union. `openEnd` is `concludedAt` when the run is terminal and `concludedAt >= leaseWaitStartedAt`; otherwise `asOf` when `concludedAt` is null. Baseline runs with no stored wait add none. Fallback, only when the run is terminal, the identity is on the prefix, and no sample exists for that run and identity: add `[createdAt, concludedAt)` when `workerStartedAt` is null. A non-null `workerStartedAt` adds no execution interval. An in-flight run is not a completion, not a terminal run, and not a tagged failure.

Qualification counts samples with `endedAt` in `[windowStart, asOf]`, per identity and cohort. Both cohorts need at least `minSamples`. An identity that fails is omitted with reason `omitted: baseline <b>/<min>, brokered <r>/<min> complete samples in the 14-day window` and the actual counts. It is absent from both aggregates and from `session.identities`.

For a qualifying arm, median wall time sorts a copy of finite nonnegative `wallMs` values. Odd counts take the middle. Even counts take the mean of the two central values. A bad `wallMs` is skipped for the median and still contributes a usable interval. Completions per busy hour is `completions / busyHours` when `busyHours > 0`, otherwise null. Zero over a positive hour count is `0`. Load-failure rate is tagged terminal runs over terminal runs, null when the terminal count is `0`. The arm aggregate is one division of summed completions by summed busy hours across qualifying identities. Summed busy hours of `0` make that aggregate null. `comparison` is `unknown` when either aggregate is null, `brokered_gte_baseline` when the brokered aggregate is greater than or equal, and `brokered_lt_baseline` otherwise.

Session arms carry only `completions`, `busyHours`, and `loadAttributableFailures` for the session window. A qualifying identity with no session activity is listed with zeros. Session totals sum those arms. `completionsPerBusyHour` is that sum, null only when the summed busy hours are `0`. For each id in `leaseWaitRuns`, union the closed span and the open span, intersect that union with `[startedAt, asOf]`, and add the resulting length. Overlap of a single span with the session is `max(0, min(end, asOf) - max(start, startedAt))`. Apply that after the union, not once per original span. No-prefix and unqualified rows in `leaseWaitRuns` count. The fallback span does not. Coverage is passed through unchanged. When `session` is null, the report's `session` is null and coverage is the array the caller passed. Pass `leaseWaitRuns: []` in that case.

`formatThroughputSection` takes `ThroughputReport` and narrows with `"error" in report` first. On the error variant, return only the heading, a blank line, and `Throughput unavailable: <message>`. Do not read success fields. On the success variant, print the architecture's approved lines. A null rate prints `n/a`. A finite rate within `1e-9` of an integer number of tenths prints with one fractional digit (`1` as `1.0`, `0` as `0.0`, `1.2` as `1.2`). Any other finite rate prints the shortest round-trip decimal (`1.25` stays `1.25`). JSON numbers are not passed through this formatter. Counts and millisecond walls are base-10 integers. The arm line prints `load-failure <tagged>/<terminal>`, including `0/0`. A null median prints `n/a` in the millisecond slot. The comparison token is verbatim inside the parentheses. `Omitted:` is always printed. An empty omitted list is that heading and a blank line. When `session` is null, end after the omitted block with a blank line and `No open session.` Do not print direction sentences or a per-minute rate.

The qualified and no-activity fixtures are formatter inputs. They are not required to be one possible output of `aggregateThroughput`: the approved qualified session shows one brokered tagged failure while that illustration's 14-day brokered arm shows `0/7`. Print the given report. Do not recompute it.

`F9 S1` through `S11` and `S14` through `S17` go green here, except the `reportThroughput` half of S4 and of S11, which stay red until Task 5. Run `npm run test:file -- test/lease/throughput.test.ts` and `npm run typecheck`.

### Task 4. Document throughput on unfiltered status

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S13

Edit only `docs/setup.md`. Extend the existing unfiltered status JSON example with a `throughput` sibling. Keep the illustrated `machine` object. Use the empty-report shape: the unit, `hourAlignment: "utc"`, null aggregate rates, `comparison: "unknown"`, empty `identities` and `omitted`, `session: null`, and the four coverage rows with Claude `counts: null` and the other three `unobserved`. Do not present that crop as the schema, and do not invent a second unit.

Add a short paragraph beside that example. The paragraph must contain these strings verbatim, because `F9 S13` matches them:

- `heavy commands completed per hour`
- `Hours are UTC.`
- `Filtered status is unchanged.`
- `Median wall time and load-failure rate: lower is better.`
- `Completions per busy hour: higher is better.`

Also state qualification at five complete samples in both cohorts over the inclusive 14-day window, that an omitted identity is reported with its reason and excluded from both aggregates, that an open session adds per-identity session completions, busy hours, and load-attributable failures, that lease wait and bypass counts are session-wide, that Codex, OpenCode, and Grok stay `unobserved`, and that each arm's aggregate is the sum of qualified completions divided by the sum of busy hours. Do not say that `status` or wrapup prints the direction sentences inside the JSON or the Throughput section. Do not edit files outside `docs/`.

Run `npm run test:file -- test/docs/throughput-guidance.test.ts`. No source edit, so no typecheck. The CLI and MCP halves of S13 stay red until Task 6.

### Task 5. Load rows and coverage in reportThroughput

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3
**Files:** src/lease/throughput.ts
**Covers:** S4, S10, S11, S12

Add `reportThroughput` to `src/lease/throughput.ts`. It imports `BASELINE_MIN_SAMPLES` and `BASELINE_WINDOW_MS` from `./baseline.ts` and `readBypassCoverage` from `./coverage.ts`. It takes `{ store, now: () => number }` and a session marker or null. `asOf` is `now()`. It does not read `process.env` or open `leases.db`. It returns `ThroughputReport`.

Load the comparison window with `store.throughput.load({ start: asOf - BASELINE_WINDOW_MS, end: asOf })`. Pass that call's `runs` and `samples` to `aggregateThroughput`. When the marker is non-null and `startedAt` is earlier than the comparison window start, load `{ start: startedAt, end: asOf }` as well and append those `runs` and `samples`, deduped by run id and by sample identity, for session identity metrics only. They do not change qualification or the 14-day arms.

When a session is in scope, always load `{ start: startedAt, end: asOf }` for its `leaseWaitRuns`, including when the session sits inside the 14-day window. Pass that array through as `aggregateThroughput`'s `leaseWaitRuns` argument. Do not substitute `comparison.runs`, and do not drop a row because `prefixIdentities` is null. When the session is null, pass `leaseWaitRuns: []` and do not issue the session load.

When the session is non-null, call `readBypassCoverage(store, { sessionId: marker.id, since: marker.startedAt, until: asOf + 1 })` and pass that array through. When the session is null, do not call `readBypassCoverage`. Pass the static gap: Claude `observed` with `counts: null`, then Codex, OpenCode, and Grok `unobserved` with `counts: null`.

A throw from either `load`, from the session read, or from the bypass read returns the error variant `{ unit: "heavy commands completed per hour", error: <message> }` and nothing else. `message` is `error.message` when the throw is an `Error`, otherwise `String(error)`. Do not return partial session or coverage fields. An empty database is a success report, not an error.

The S4 store-to-report test goes green here: a no-prefix run returned only on `leaseWaitRuns` becomes `session.leaseWaitMs` and not an identity. `F9 S10` through the orchestrator and the error-variant half of `F9 S12` go green here. Run `npm run test:file -- test/lease/throughput.test.ts test/store/throughput.test.ts` and `npm run typecheck`. CLI and wrapup tests stay red until Tasks 6 and 7.

### Task 6. Attach throughput to unfiltered status

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5
**Files:** src/dispatch/status.ts, src/cli/args.ts, src/mcp/tools.ts, test/dispatch/status.test.ts, test/cli/cli.test.ts, test/mcp/server.test.ts
**Covers:** S12, S13

Unfiltered status (`ids` absent or empty, and `active` not true) returns `{ runs, machine, throughput }` where `throughput` is a `ThroughputReport`. It is a sibling of `machine`. Build `runs` first, so the existing `importAttemptSamples` loop has already run, then call `reportThroughput`. The open marker is `store.session.latest()` only when that marker's `finishedAt` is unset. A missing or finished marker passes null. Filtered status, including one or more ids and `active: true`, returns the `StatusRow[]` it returns today and does not call `reportThroughput`.

Narrow with `"error" in report` before reading success fields. If `reportThroughput` throws despite Task 5's catch, status still catches it, sets `throughput` to the error variant `{ unit, error }`, and returns `runs` and `machine`. Status still exits 0. A `machine.error` and a throughput error variant are independent.

In `src/cli/args.ts`, change the status usage parenthetical to `unfiltered: {runs, machine, throughput}; filtered: run array`. Add no flag. The CLI keeps printing the JSON `status()` returns.

In `src/mcp/tools.ts`, replace the `status` tool description with: `Where runs stand, without waiting. Unfiltered status returns {runs, machine, throughput}. throughput is the checkout-database comparison in heavy commands completed per hour, not a field of machine. Median wall time and load-failure rate: lower is better. Completions per busy hour: higher is better. ids or active filtering returns a StatusRow array with no throughput key.`

Update these six exact key-set assertions from `["machine", "runs"]` to `["machine", "runs", "throughput"]`. Do not weaken their `runs` and `machine` assertions. Do not edit `F9 S*` assertions.

- `test/dispatch/status.test.ts:154` (`f6Summary`)
- `test/dispatch/status.test.ts:378` (`F6 S1`)
- `test/cli/cli.test.ts:787` (`F6 S8`)
- `test/cli/cli.test.ts:850` (`F7 S12`)
- `test/mcp/server.test.ts:656` (`F6 S8`)
- `test/mcp/server.test.ts:726` (`F7 S12`)

`F9 S12`'s CLI half and `F9 S13`'s CLI and MCP halves go green here. The docs half of S13 is Task 4. The wrapup half of S12 stays red until Task 7. Run `npm run test:file -- test/cli/cli.test.ts test/mcp/server.test.ts test/dispatch/status.test.ts` and `npm run typecheck`.

### Task 7. Insert the Throughput section into the session summary

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 5
**Files:** src/session/summary.ts, src/session/wrapup.ts, test/session/wrapup.test.ts
**Covers:** S12, S14

`buildSummary` gains a required `throughput: ThroughputReport` on its input. It narrows with `"error" in report`. On the error variant the section is only the heading, a blank line, and `Throughput unavailable: <message>`, and the function does not read success fields. On the success variant it inserts `formatThroughputSection(report)` after the `Started:` line and before `## Costs`. The formatter's first line is `## Throughput` and its last line is content. Keep the blank line that already precedes `## Costs`. The costs section and the rest of the summary still render for both variants.

`wrapupSummary` already loads the requested marker. Put the windowed `store.throughput.load` calls and the `reportThroughput` call in one `try/catch`. A throw from either becomes the error variant `{ unit, error: message }` and does not skip the summary write. Sample import is outside that failure. After a successful load, import samples for the loaded run ids, and when `marker.startedAt` is earlier than `asOf - BASELINE_WINDOW_MS`, for the session-window run ids too. Wrap each `importAttemptSamples` call so a throw is ignored. Import stays best-effort, writes only `command_samples` when it succeeds, and must not be what produces `Throughput unavailable`. Then call `reportThroughput` inside the same outer `try` as the load. Pass the returned report to `buildSummary`.

In `fixture()` in `test/session/wrapup.test.ts`, add a default `store.throughput.load` that returns `{ runs: [], samples: [], leaseWaitRuns: [] }`, and a default `store.bypassEvents.counts` that returns `{ denied: 0, granted: 0, passed: 0, refused: 0 }`. Existing summary tests use that stub and stay on the success path. The Task 1 `F9 S12` load-throw case overrides `load` to throw `new Error("load failed")` and expects the unavailable section plus `## Costs`. Do not treat an import throw as that case.

Update the four direct `buildSummary` calls so each passes a success report. They are the calls at `test/session/wrapup.test.ts:433`, `:454`, `:473`, and `:548`. Use an empty success report from `aggregateThroughput` with no session and `leaseWaitRuns: []`. Do not change what those tests assert about costs, outcomes, or tracker notes. Do not weaken the new `F9 S*` assertions.

`F9 S12`'s wrapup half and `F9 S14`'s placement assertion go green here. Run `npm run test:file -- test/session/wrapup.test.ts test/lease/throughput.test.ts` and `npm run typecheck`. After this task and Task 6 have both landed, the controller runs `npm run test:quiet`. That suite is green before Task 8 starts.

### Task 8. Add the idempotent sign-off harness

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 6, Task 7
**Files:** scripts/f9-signoff.ts
**Covers:** S19

Start only after `npm run test:quiet` is green. No accounts or credentials are needed. Do not write `.maestro/signoff/*.local.json`.

Write `scripts/f9-signoff.ts`, run as `node scripts/f9-signoff.ts <command>`. It is the only setup command. The tree is the literal path `/tmp/maestro-f9-qa`, with `home/` and `checkout/` under it. Path selection ignores the parent process environment: do not read `process.env`, `process.env.HOME`, or `process.env.MAESTRO_HOME` to choose or accept a root. The safety check uses `os.homedir()` only, never `process.env.HOME`. Resolve `/tmp/maestro-f9-qa` and refuse, with a non-zero exit, when its realpath equals or overlaps `join(os.homedir(), ".maestro")` or this source checkout. Create and reseed only files inside that root. `reset` removes only `/tmp/maestro-f9-qa` and exits 0 when it is already absent. A second `setup` reseeds the same tree. When the script calls `status`, the `env` object it passes is a new object whose `HOME` and `MAESTRO_HOME` are `/tmp/maestro-f9-qa/home`. Do not copy the parent `HOME` into that object. Inject a fake `HostProbe` and the mockup clock below. Do not start a model CLI, cmux, herdr, or `session wrapup`.

Commands:

- `setup` creates the home and the checkout, writes a minimal `config.yml` that `loadConfig` accepts, seeds the qualified status fixture below into `checkout/.maestro/maestro.db`, and prints the status JSON, the expected arm values, the qualified wrapup markdown, the database path, the `asOf` it used, and the other commands.
- `seed <case>` reseeds only that database for `qualified`, `omitted`, `empty`, `no-activity`, or `no-session`, and prints the CLI status command. `unavailable` is not a database seed.
- `markdown <case>` prints `formatThroughputSection` for `qualified`, `no-activity`, `no-session`, or `unavailable` at the fixed wrapup clock. It does not write the live status database.
- `status <case>` prints the in-process status envelope. The other cases call `status` against the seeded temp checkout with the clock named for that case.
- `reset` deletes only `/tmp/maestro-f9-qa`.

The unavailable injection point is one fake store. `status unavailable` and the report behind `markdown unavailable` pass a store whose `bypassEvents.counts` throws `new Error("bypass coverage read failed")`. `reportThroughput` catches that throw and returns the error variant. `markdown unavailable` prints `formatThroughputSection` of that variant. Do not point the real CLI at a database to force this failure. No other case uses this fake.

Qualified status uses injected `now = 1794443400000` (`2026-11-12T00:30:00.000Z`) so the printed throughput object matches `mockups/status-qualified.html`. Checkout on every row is `/work/app`. The qualifying identity is `test` / `npm run test:quiet`. Every one of these runs stores `prefix_identities` as `["test: npm run test:quiet"]` except where a case says otherwise. Each run has one attempt `n = 1`. A sample is one `command_samples` row with that run's cohort, `wall_ms` as named, and `started_at` / `ended_at` inside the named hour. `runs` in the status envelope will list these runs. The mockup's `"runs": []` is the architecture's abbreviation, not a requirement that the seeded runs be hidden. `omitted` is empty and `session` is null: do not write a session marker and do not seed the underfilled prepare identity in this case.

Baseline cohort, `wall_ms` 42000. Six `done` runs and two tagged terminal runs. Hours are 2026-11-10 01:00Z, 03:00Z, 05:00Z, 07:00Z, and 09:00Z.

- `b-done-1` `done`, hour 01:00Z, two samples (command index 0 at 01:00Z and index 1 at 01:20Z), `load_attributable` null, `started_at` set.
- `b-done-2` `done`, hour 03:00Z, one sample, `load_attributable` null, `started_at` set.
- `b-done-3` `done`, hour 05:00Z, one sample, `load_attributable` null, `started_at` set.
- `b-done-4` `done`, hour 07:00Z, one sample, `load_attributable` null, `started_at` set.
- `b-done-5` `done`, hour 09:00Z, one sample, `load_attributable` null, `started_at` set.
- `b-done-6` `done`, hour 01:00Z, one sample, `load_attributable` null, `started_at` set.
- `b-fail-sample` `error`, hour 03:00Z, one sample, latest attempt `load_attributable` true, `started_at` set.
- `b-fail-nosample` `timeout`, hour 05:00Z, no `command_samples` row, latest attempt `load_attributable` true, `started_at` set. This is the tagged failure with no sample. The set `started_at` adds no fallback hour.

That is 8 baseline samples, median 42000, 6 completions, 8 terminal runs, 2 load-attributable failures, and 5 busy hours. `6/5 = 1.2` and `2/8 = 0.25`.

Brokered cohort, `wall_ms` 35000. Six `done` runs and one untagged terminal run. Hours are 2026-11-11 01:00Z, 03:00Z, 05:00Z, and 07:00Z.

- `r-done-1` `done`, hour 01:00Z, one sample, `load_attributable` null, `started_at` set.
- `r-done-2` `done`, hour 03:00Z, one sample, `load_attributable` null, `started_at` set.
- `r-done-3` `done`, hour 05:00Z, one sample, `load_attributable` null, `started_at` set.
- `r-done-4` `done`, hour 07:00Z, one sample, `load_attributable` null, `started_at` set.
- `r-done-5` `done`, hour 01:00Z, one sample, `load_attributable` null, `started_at` set.
- `r-done-6` `done`, hour 01:00Z, one sample, `load_attributable` null, `started_at` set.
- `r-other` `stopped`, hour 03:00Z, one sample, latest attempt `load_attributable` false, `started_at` set.

That is 7 brokered samples, median 35000, 6 completions, 7 terminal runs, 0 load-attributable failures, and 4 busy hours. `6/4 = 1.5` and the failure rate is `0`.

`setup` and `status qualified` print the status JSON and these expected lines next to it:

```text
expected.baseline: samples 8, medianWallMs 42000, completions 6, busyHours 5, terminalRuns 8, loadAttributableFailures 2, loadFailureRate 0.25, completionsPerBusyHour 1.2
expected.brokered: samples 7, medianWallMs 35000, completions 6, busyHours 4, terminalRuns 7, loadAttributableFailures 0, loadFailureRate 0, completionsPerBusyHour 1.5
expected.aggregate: baseline 1.2, brokered 1.5, comparison brokered_gte_baseline
```

Fail the command if the printed throughput arms differ. Aggregate comparison is `brokered_gte_baseline`. Coverage is the four-row gap with Claude `counts: null`.

`markdown qualified` still prints the approved wrapup block at `2026-11-12T08:30:00.000Z`, including `Aggregate: baseline 1.2, brokered 1.5 (brokered_gte_baseline)`, the session rate line `heavy commands completed per hour: baseline 1.0, brokered 1.0`, and `Load-attributable failures: baseline 0, brokered 1`. Build that block from the illustration report. Do not force `aggregateThroughput` to emit a session tagged count that the same report's 14-day arm does not contain. `markdown no-activity`, `markdown no-session`, and `markdown unavailable` match the approved no-activity, no-open-session, and unavailable copy.

`omitted` seeds only an underfilled prepare identity. `empty` is a fresh database. `no-activity` keeps a qualifying identity and an open marker with no session runs and no bypass events. `no-session` keeps a qualifying identity and writes no open marker. The temp checkout path is `/tmp/maestro-f9-qa/checkout`.

The printed status command is `MAESTRO_HOME=/tmp/maestro-f9-qa/home node <worktree>/src/cli/bin.ts status`, run with cwd `/tmp/maestro-f9-qa/checkout`. Print the absolute worktree bin. Do not print a path inside the throwaway checkout.

Before finishing, run `setup`, `markdown qualified`, `markdown no-activity`, `markdown no-session`, `markdown unavailable`, `seed omitted`, `seed empty`, `status unavailable`, and `reset`. Confirm the qualified arms match the expected lines, `status unavailable` shows the error variant from the throwing `bypassEvents.counts`, `reset` leaves `join(os.homedir(), ".maestro")` untouched, and a second `setup` reseeds a clean tree. Do not run `maestro session wrapup`.

## Scenario coverage map

| Scenario | Task |
|---|---|
| S1 | Task 3 |
| S2 | Task 3 |
| S3 | Task 3 |
| S4 | Task 3 (pure union and `leaseWaitRuns`) and Task 5 (store-to-report no-prefix wait) |
| S5 | Task 3 |
| S6 | Task 3 |
| S7 | Task 3 |
| S8 | Task 3 |
| S9 | Task 3 |
| S10 | Task 3 (pure empty report) and Task 5 (orchestrator on an empty store) |
| S11 | Task 3 (passed-through coverage) and Task 5 (session read versus the static gap) |
| S12 | Task 5 (error variant), Task 6 (status keeps `runs` and `machine`), and Task 7 (wrapup load throw keeps costs) |
| S13 | Task 4 (`docs/setup.md`) and Task 6 (CLI, MCP, and the tool description) |
| S14 | Task 3 (formatter) and Task 7 (section placement) |
| S15 | Task 3 |
| S16 | Task 3 |
| S17 | Task 3 |
| S18 | Task 2 |
| S19 | Task 8 (manual sign-off) |

Task 1 writes the failing test for every automated row before any task in the table runs.
