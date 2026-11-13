# Architecture: Wrapup/status throughput stats against baseline
**Status:** Approved
**Feature:** F9 Wrapup/status throughput stats against baseline (#194)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c669c34ae83a437a3d10d6630522b948be7f
**User-visible:** yes — unfiltered CLI and MCP `status` gain a `throughput` object, and the session wrapup summary gains a Throughput section.

Sign-off needs a throwaway main checkout and a throwaway `MAESTRO_HOME`. No model CLI, no cmux, no accounts, no external tracker, and no feature flag. Automated tests call the pure aggregator with a fixed `asOf` and fixture rows, so hour boundaries, medians, and qualification do not depend on the host clock or on `TZ`. One status test uses an injected `ctx.now` and a temporary checkout database. Manual sign-off runs unfiltered `maestro status` against a database seeded a few minutes before the command: short intervals that sit inside the current UTC hour, one identity below the sample floor, one open session marker, and one Claude bypass event of each outcome. Expect the unit string, both arm labels, the omitted reason, Claude counts, and `unobserved` for Codex, OpenCode, and Grok. Filtered `maestro status <run>` and `maestro status --active` stay arrays and have no `throughput` key. Do not run `session wrapup` end to end for this check; that phase talks to git and the tracker. The markdown section is asserted by the automated summary test on the same seed shape. Reset by deleting the throwaway checkout and `MAESTRO_HOME`. An absent `leases.db` is healthy: status still returns `machine` with empty holders and queue. Seed shapes cover the six approved screens: qualified arms (`mockups/status-qualified.html`), one omitted identity (`status-omitted.html`), an empty database (`status-empty.html`), a wrapup with session rows (`wrapup-throughput.html`), qualifying identities at zero session counts with Claude zeroes (`wrapup-no-activity.html`), and a thrown bypass read (`wrapup-unavailable.html`). Status with no open marker prints `No open session.` and does not print Claude counts. No mockup file shows that line; UX flow 5 is the source. A formatter fixture may use the wrapup clock `2026-11-12T08:30:00.000Z`. Manual status uses the live clock, so seeded intervals have to sit in the current UTC hour.

The approved presentation is `ux.md` and the mockups in this folder at `2d92141be8c8d208dc8b7d3606841cb6ac688bf4`. This draft folds those decisions, including the `Throughput unavailable` section, per-identity session rows that remain visible at zero, the session rate line, and the mockup labels and units. The contract must not introduce a second throughput unit, drop an arm label, or hide an omitted identity behind a zero.

Verified in this worktree: F3 stores complete samples in `command_samples` (`started_at`, `ended_at`, `wall_ms`, cohort) keyed by checkout, kind, and normalized command, with index `command_samples_identity` on `(checkout, kind, command, id DESC)` (`src/store/migrations.ts`). `wall_ms` is sampler spawn-to-exit and already excludes lease wait (`src/lease/size.ts` median is the newest ten combined rows and is not this report). F8 stores `runs.cohort`, `runs.prefix_identities`, and `attempts.load_attributable`, and defines `BASELINE_MIN_SAMPLES = 5` and `BASELINE_WINDOW_MS` of 14 days as module-private constants in `src/store/sqlite.ts`. `cohorts.history` returns sample `{endedAt, cohort}` plus terminal runs, and does not return `wall_ms` or occupancy bounds. Dispatch writes `prefix_identities` as a JSON array of `"<kind>: <normalized command>"` (`src/dispatch/launch.ts`). Host-prefix wait starts at `created_at`: `lease_wait_started_at` is set to that same timestamp and cleared on grant after the elapsed time is added to `lease_wait_ms` (`src/lease/wait.ts`). `stop` of a still-waiting run adds the open wait to `lease_wait_ms` and leaves `lease_wait_started_at` set (`src/dispatch/stop.ts`). F7 folds later explicit pauses into the same `lease_wait_ms` sum (`src/lease/pause.ts`). `runs_active` indexes `concluded_at`. The latest attempt is the `attempts` primary key `(run_id, n)`. F10's `readBypassCoverage` returns Claude counts and `unobserved` with `counts: null` for Codex, OpenCode, and Grok (`src/lease/coverage.ts`). Unfiltered `status` is `{ runs, machine }`; filtered status is a `StatusRow[]` (`src/dispatch/status.ts`). Wrapup markdown is `buildSummary` (`src/session/summary.ts`), using `session_markers.started_at`. `Ctx.now` is the injected clock. Only `src/config/` and `src/runner/` read `process.env`. `tsconfig.json` has `erasableSyntaxOnly` and `verbatimModuleSyntax`.

## Decisions

### Derive the report on read, with no new migration

Add `src/lease/throughput.ts`. It exports a pure `aggregateThroughput` that accepts plain rows, a numeric `asOf`, the window length, the sample floor, an optional session marker, and an already-loaded coverage array. It returns the report below. It does not import `node:sqlite`, open a database, call `Date.now`, or read `process.env`. `status` and wrapup pass `ctx.now()` as `asOf`.

Move `BASELINE_MIN_SAMPLES` and `BASELINE_WINDOW_MS` from the private consts in `src/store/sqlite.ts` into a new leaf module `src/lease/baseline.ts` that imports nothing. `sqlite.ts` and `throughput.ts` both import those two constants. The values stay 5 and `14 * 24 * 60 * 60 * 1000`. The cohort selector's behavior does not change.

Add a read-only store method that returns the rows for a closed timestamp window. `aggregateThroughput` does not call it. An orchestrator `reportThroughput` in `throughput.ts` loads rows, calls `readBypassCoverage` when a session is in scope, then calls `aggregateThroughput`. SQL stays in `src/store/sqlite.ts`. The new method takes no write lock and does not run `BEGIN IMMEDIATE`.

`cohorts.history` stays as F8 defined it. F9 does not compute rates inside that method and does not extend its sample shape. One window load serves every identity. Per-identity calls would repeat the scan.

New code uses string unions and `import type`. It adds no `enum`, namespace, or parameter property.

Rejected: a stats table, hourly buckets, or any new migration id. The report would drift from `command_samples` and from F8's verdicts, and the approved approach is to derive it. Also rejected: copying the two constants into `throughput.ts`, which would let the floor and the window diverge, and calling `commandSamples.medianWall`, which is the newest ten samples of both cohorts with no time window and exists for sizing.

### Align busy hours to UTC and union overlapping intervals

A busy hour is one UTC hour index, `Math.floor(ms / 3_600_000)`, since the Unix epoch. Epoch milliseconds are already UTC. The grid does not depend on the host timezone, on `TZ`, or on a daylight-saving transition. The pure function never reads the timezone. A test runs the same rows with `TZ` unset and with `TZ=Pacific/Kiritimati` and requires the same hour set.

Intervals are half-open `[start, end)` in milliseconds. A zero-length instant (`end === start`) is treated as `[start, start + 1)` so a sample whose timestamps collapsed to one millisecond still marks its hour. An interval with a non-finite bound, or with `end < start`, is dropped.

Clip every interval to the half-open report window `[windowStart, asOf + 1)` before counting hours. `windowStart = asOf - BASELINE_WINDOW_MS`. The extra millisecond makes `asOf` itself inside the window, matching F8's inclusive `ended_at <= asOf` bound. Hours touched by the clipped interval run from `floor(left / hour)` through `floor((right - 1) / hour)` inclusive. An interval that ends exactly on an hour boundary does not enter the next hour. An interval that runs at least one millisecond past that boundary does. A span that crosses a boundary therefore counts in each hour it overlaps.

Busy hours for one identity and one cohort are the cardinality of the set of those hour indexes. Overlapping or nested intervals contribute the hour once. Two runs in the same hour contribute one busy hour, not two. The denominator is not occupied milliseconds divided by 3,600,000. A one-minute run and a fifty-nine-minute run in the same hour are the same busy hour.

Cohorts do not share a set. A baseline interval never fills a brokered hour.

Rejected: local-timezone hours. The same database would change its busy-hour count after a `TZ` or daylight-saving change, and reading the zone would either touch `process.env` or add a new configuration surface. Also rejected: summing each interval's hour count, which double-counts an hour where two runs overlap, and summing interval lengths, which is a different unit from the clock hour the PRD defines.

### Map a run to prefix identities, then apply sample, wait, and fallback bounds

An identity is `(checkout, kind, normalized command)` with kind `setup`, `prepare`, or `test`. Normalization is trim, then collapse whitespace, the same rule as `normalizeCommand` in `src/lease/size.ts`.

A run contributes terminal membership to each identity parsed from `runs.prefix_identities`. The stored value is a JSON array. A string element is `"<kind>: <command>"` and is split on the first `": "` only, so a command may itself contain `": "`. An object element `{kind, command}` is accepted because F8's history query already allows that shape. Unknown kinds, empty commands, and malformed JSON match nothing. Duplicate identities on one run are kept once. The checkout is the run's `checkout`, not a field inside the JSON. Pre-F8 rows with `prefix_identities` null are not terminal members. Their `command_samples` rows still count toward qualification and median, which is the split F8 already implements.

A run is terminal when `concluded_at` is set and `status` is `done`, `error`, `stopped`, `timeout`, or `never_started`. Any other status, including a concluded row still marked `running`, is not in the denominator. A completion is a terminal run whose status is `done`. One run counts once per identity, even when several attempts or repeated prefix entries refer to that identity. It counts separately for each distinct identity on the prefix. The aggregate sums those per-identity counts. It does not dedupe one run across identities.

Load-attributable comes from the latest attempt only (`ORDER BY n DESC LIMIT 1`), as `cohorts.history` already does. `load_attributable` true counts. Null and false do not. A tagged failure with no sample stays in the denominator and in the tagged numerator through prefix membership.

Occupancy for an identity and a cohort is the union of three sources.

1. Sample intervals. Each `command_samples` row for that identity whose `ended_at` is inside the closed window `[windowStart, asOf]` contributes `[started_at, ended_at)`. The row's own `cohort` selects the arm. `wall_ms` is not the occupancy bound. It is the median input, and it already excludes lease wait, so the report does not subtract wait again.

2. Lease-wait intervals, applied to every parsed prefix identity, on the run's cohort (`brokered` when the column is missing). When `lease_wait_ms > 0`, add `[created_at, created_at + lease_wait_ms)`. When `lease_wait_started_at` is finite, add `[lease_wait_started_at, openEnd)`, where `openEnd` is `concluded_at` if the run is terminal and `concluded_at >= lease_wait_started_at`, otherwise `asOf` for a run with `concluded_at` null. The two spans are unioned, so a stop that both accumulated `lease_wait_ms` and left the start column set does not count the hour twice. After a normal grant the start column is null and `[created_at, created_at + lease_wait_ms)` is the real prefix wait, because admission sets the start equal to `created_at`. Baseline runs store no wait and add no wait interval.

3. Fallback when the run is terminal, the identity is on the prefix, and no sample row exists for that `(run, identity)`. Add `[created_at, concluded_at)` only when the latest attempt's `started_at` is null. That column is set when the host child is spawned (`src/runner/run.ts`), and that child runs the prefix and then becomes the worker, so a non-null `started_at` means the span through `concluded_at` contains worker time. Worker time is not command occupancy: F1 releases the prefix lease before the worker runs. When `started_at` is null the wrapper never started, so `[created_at, concluded_at)` is admission and startup only. A hosted failure with a missing sample adds no execution interval. It still adds source 2, and it still counts in the terminal denominator.

An in-flight run (`concluded_at` null) is not a completion, not a terminal run, and not a tagged failure. Samples already imported for it count. An open `lease_wait_started_at` counts through `asOf`. A prefix command that is still inside the sampler has no complete sample file and adds no execution interval until import. Unfiltered `status` already calls `importAttemptSamples` while it builds rows; the throughput read runs after that loop, so a finished-but-not-yet-imported sample is picked up on that call. Wrapup does not build status rows. Before its read it calls the same importer for attempts of the loaded run set only, then reads samples. Import stays idempotent and writes only `command_samples`. The pure function does not import.

Explicit mid-run pauses are stored as additions to `lease_wait_ms`, not as their own spans. Source 2 therefore places that accumulated time immediately after `created_at`. For a host-prefix wait this is exact. For an F7 pause hours later, the hours can be wrong: the pause duration stretches the initial wait, and the later hour can be missed. This slice does not add a pause-segment column. The recorded `leaseWaitMs` total still uses the stored durations, overlapped with the session window, so the millisecond total is exact even when the hour placement of a later pause is not.

Rejected: using `[created_at, concluded_at)` for every missing sample. Once the worker has started, that span is mostly the unleashed worker and would inflate busy hours. Also rejected: attributing the prefix wait only to `cohort_identity`. The wait belongs to the whole prefix, and every identity on `prefix_identities` was part of that waiting run. Also rejected: reconstructing F7 pause segments from `lease_pause_accounted_until`. That column is a high-water mark, not a list of intervals.

### Qualify on the 14-day window, then aggregate one unit

Qualification uses complete samples whose `ended_at` lies in the closed window `[windowStart, asOf]`, counted per identity and per cohort. An identity qualifies only when both cohorts have at least `BASELINE_MIN_SAMPLES`. A failed run with no sample does not advance that count. An identity that fails the floor is omitted. It is absent from `identities`, absent from both aggregates, and present in `omitted` with the reason `omitted: baseline <b>/<min>, brokered <r>/<min> complete samples in the 14-day window`, using the actual counts and the shared floor. It is not shown as a zero rate.

For a qualifying identity the report has both arms, labelled `baseline` and `brokered`.

- Median wall time is the median of those samples' `wall_ms` for that arm. Sort a copy. For an odd count, take the middle. For an even count, take the mean of the two central values. That is the rule in `src/lease/size.ts`. Include failed commands' samples. A nonzero exit is still a measured wall time. Do not fold in lease wait.
- Completions are terminal `done` runs for that identity and arm in the window.
- Busy hours are the union defined above, clipped to the window.
- Completions per busy hour is `completions / busyHours` when `busyHours > 0`, otherwise null. Zero completions over a positive hour count is 0, not null.
- The load-failure rate is tagged terminal runs divided by all terminal runs of that identity and arm, including tagged runs with no sample. When the terminal count is 0, the rate is null, not 0. A qualifying identity can have samples from in-flight runs and no concluded run yet.

The aggregate for one arm is `Σ completions / Σ busyHours` across qualifying identities, one division, not the mean of the per-identity rates. An identity contributes its own completions and its own busy hours once. When the summed busy hours are 0, that arm's aggregate is null. `comparison` is `unknown` when either aggregate is null, `brokered_gte_baseline` when the brokered aggregate is greater than or equal to the baseline aggregate, and `brokered_lt_baseline` otherwise. Equality matches Outcome 2. The field is a comparison of the published numbers, not a second unit.

The only throughput unit is the string `heavy commands completed per hour`. Lease wait is milliseconds. The load-failure rate is a ratio. Bypass figures are counts. None of those is converted into the throughput unit.

Rejected: qualifying on the session window, or on F3's newest ten. Both would publish a comparison the 14-day floor was added to prevent. Also rejected: averaging per-identity rates, which lets a tiny identity outweigh a busy one. Also rejected: treating an omitted identity as zero completions and zero hours. A zero would move the aggregate and would look like a measured arm.

### Keep the comparison read inside the 14-day window

The 14-day comparison loads rows for `[asOf - BASELINE_WINDOW_MS, asOf]` only. Qualification and the comparison arms never see an older row.

When a session marker is in scope, session identity metrics and session lease wait use `[startedAt, asOf]`, which is the marker start through `asOf` (`ctx.now()` at report time). If `startedAt` is earlier than `windowStart`, a second read loads occupancy and terminal rows for that session interval. Those rows do not change qualification or the 14-day arms. If the session started inside the 14-day window, identity metrics reuse the comparison rows. Lease-wait rows are always loaded for `[startedAt, asOf]`, including in-flight runs and runs with no prefix. Bypass events use that same session interval. Status with no open session does not issue the session read.

The run read is two statements, combined in memory, so `runs_active` can serve each one:

- `concluded_at >= windowStart AND concluded_at <= asOf`, restricted to rows whose `prefix_identities` is not null and not `[]`.
- `concluded_at IS NULL`, with the same prefix restriction. This is the in-flight set, including a run that started before the window and is still waiting or still hosted. Intervals are clipped, so hours before `windowStart` do not count. The active set is small relative to history.

A sample ending inside the window belongs to a run that has either concluded inside the window or not yet concluded. The samples query does not need runs that concluded before `windowStart`.

The sample read is one statement: `ended_at >= windowStart AND ended_at <= asOf`, returning checkout, kind, command, cohort, run id, attempt, command index, `started_at`, `ended_at`, and `wall_ms`. `command_samples_identity` leads with checkout, kind, and command, not with `ended_at`, so this predicate is a scan of `command_samples`. The filter stays in SQL. Rows outside the window are not returned to JavaScript. The latest-attempt lookup for `load_attributable`, `started_at`, and `launched_at` uses the attempts primary key and runs only for the windowed run set.

No new index is added. A follow-up migration may add `command_samples (ended_at)` if a checkout's sample table makes the scan visible. This slice does not. The comparison statements keep the 14-day bounds. The session statements use `startedAt` and `asOf` the same way, so a long-lived marker widens only the session read. Bypass coverage for a session uses the existing `readBypassCoverage` filter (`session_id`, inclusive `since: startedAt`, exclusive `until: asOf + 1`). `bypass_events_window` is `(checkout, at)` and does not lead with `session_id`. The table is hook-sized. That scan stays.

`status` is an on-demand read. It is not on the path of every other MCP tool. The throughput read does not open `leases.db` and does not reclaim.

Rejected: `OR` between the concluded range and `IS NULL` in one statement, which lets the planner abandon `runs_active`. Also rejected: discovering identities and then reading each identity through `command_samples_identity`. That still walks every historical row of each identity, and it misses a sample whose run row has not yet been linked. Also rejected: clipping the session block to the 14-day window. Wrapup would then drop completions, busy hours, and load-attributable failures from earlier in the session, which the PRD's session bullet includes.

### Report the session beside the 14-day comparison, including F10 coverage

The 14-day block is the comparison above. It is on both surfaces. Qualification stays on that window. An identity that fails the floor is omitted from the session identity list and from the session aggregate.

The session window is `[startedAt, asOf]`. `asOf` is `ctx.now()` at report time. Busy hours use the same UTC union and the same half-open interval rules, clipped to `[startedAt, asOf + 1)` instead of the 14-day window.

For every identity that already qualifies, `session.identities` has one `SessionIdentity`. Each arm is only the session figures: `completions` (`done` runs of that identity and cohort concluded in the session window), `busyHours` (that identity's intervals clipped to the session window), and `loadAttributableFailures` (tagged terminal runs of that identity and cohort concluded in the session window). A qualifying identity with no session activity is still listed, with zeros. The list is the same identities, in the same order, as the 14-day `identities` array. It is not a `ThroughputComparison`. It has no median, no sample count, and no 14-day rate. Median stays on the 14-day arms.

The session aggregate sits beside that list. Its `completions`, `busyHours`, `completionsPerBusyHour`, and `loadAttributableFailures` sum only those qualifying identities, per cohort. `completionsPerBusyHour` is the sum of completions divided by the sum of busy hours for that cohort, null when the summed busy hours are 0. An unqualified identity's session completions, busy hours, and tagged failures do not enter the sums.

`leaseWaitMs` is session-wide. It is the sum, once per run and not once per identity, of the overlap between that run's lease-wait intervals and `[startedAt, asOf]`. Overlap length is `max(0, min(end, asOf) - max(start, startedAt))` on the half-open wait spans. Every leased run in the checkout database counts: a run whose wait overlaps the session, whether or not its identities qualify, and whether or not it has a prefix. A run with no wait interval adds nothing. Baseline runs with no stored wait add nothing. The fallback execution span does not add to `leaseWaitMs`. A lease that exists only in `leases.db`, with no checkout run row, is not in this sum.

Coverage is F10's four rows in the order Claude, Codex, OpenCode, Grok. When a session is in scope, the orchestrator calls `readBypassCoverage(store, { sessionId, since: startedAt, until: asOf + 1 })` and passes that array through. Those rows are every bypass event in the session, not events of qualifying identities only. There is no `unavailable` coverage value and no separate sentinel for a failed bypass read. If that read throws, or the session row read throws, `reportThroughput` returns the existing error report. Status sets `throughput.error`. Wrapup writes only `Throughput unavailable: <message>` for the Throughput section and still writes the rest of the summary. The section does not keep partial session metrics beside a bypass failure. Claude's zero counts stay zeros. The other three stay `unobserved` with `counts: null`. The pure function does not rewrite null into 0. When status has no open session, it does not call `readBypassCoverage` with an empty filter, because that would count every Claude event in the database and report a real zero. It passes a static array: Claude `observed` with `counts: null`, and the three other runtimes `unobserved` with `counts: null`. Null means "no open session", which is distinct from an observed zero and distinct from a failed read. `session` is null in that case.

Wrapup always has the marker it was asked to summarize. Status uses `store.session.latest()` only when that marker's `finishedAt` is unset. A finished latest session does not attach itself to a later status call.

Rejected: reusing `ThroughputComparison` for `session.identities`. Those arms are the 14-day comparison, including median wall time, and would be read as session figures. Also rejected: restricting `leaseWaitMs` or bypass counts to qualifying identities. Wait and bypasses are properties of the session, including runs and events that do not qualify. Also rejected: summing lease wait once per identity, which counts a multi-command prefix's wait more than once. Also rejected: a coverage state or null pattern that means the bypass read failed. That failure is the whole-section `Throughput unavailable` path. Also rejected: storing a zero bypass row for an unobserved runtime.

### Attach one throughput object to unfiltered status and to the wrapup summary

Unfiltered `status` (`ids` absent or empty, and `active` not true) returns `{ runs, machine, throughput }`. `throughput` is a sibling of `machine`, not a field inside it. `machine` remains the `leases.db` snapshot and can carry `machine.error` while `throughput` is fine, and the reverse. The numbers come from this process's checkout database, the `maestro.db` that worktrees of one main checkout already share. They are not a sum across other projects on the machine. Two checkouts in that database stay distinct identities because checkout is part of the key.

Filtered status, including `status --active` and `status <id>`, remains a `StatusRow[]` with no throughput key and does not run the report query.

`buildSummary` gains the markdown from a pure `formatThroughputSection(report)`. `wrapupSummary` builds the report from the marker it already loaded and passes it in. The section is inserted after the `Started:` line and before `## Costs`. `buildSummary` already stores `Started:` with `toISOString()` and leaves a blank line on each side of that insertion point. The formatter's first line is `## Throughput` and its last line is content. The blank line before `## Costs` stays. On a report error the section is only the heading, a blank line, and `Throughput unavailable: <message>`, and wrapup still writes the rest of the summary. `status` likewise returns `throughput: { unit, error }` and still returns `runs` and `machine`.

The rendered lines, including zeros, the session rate line, and the unavailable section, are the next decision and the Interfaces fixtures. The section does not print a per-minute rate, a percent throughput, or an unlabelled single number. The session rate line repeats the same unit string. It does not introduce another unit.

`docs/setup.md` extends the existing unfiltered status example with a `throughput` object and a short paragraph: the unit, the 14-day qualification rule, UTC hours, omitted identities, the session window, the per-identity session counts, the session-wide lease wait and bypass counts, the coverage gap, and the fact that filtered status is unchanged. That paragraph also includes two sentences from the qualified status page. They are not lines of the Throughput section and not JSON fields: `Median wall time and load-failure rate: lower is better. Completions per busy hour: higher is better.` It also states that the aggregate is the sum of qualified completions divided by the sum of busy hours, separately for each arm, in that one unit. The MCP `status` tool description gains the sibling field and those same two direction sentences. CLI `status` already prints the JSON returned by `status()` and needs no new flag.

Rejected: nesting the report under `machine.throughput`. That object is the machine-wide lease file, and these rows are one checkout database. Also rejected: adding the object to every filtered status response. F6 kept those responses as arrays so existing callers can keep indexing them. Also rejected: a new `maestro throughput` command. The PRD asks wrapup and `status` to carry the figure.

### Render the approved labels, including zeros and the unavailable section

`formatThroughputSection` and the successful status object use the strings in the approved mockups. A successful status object always has the key set in `mockups/status-qualified.html`, whether or not any identity qualifies. `mockups/status-omitted.html` and `mockups/status-empty.html` crop keys to show one point. Those crops are not a smaller schema. The `machine` value in the qualified mockup is an illustration. The field stays F6's `MachineSummary`.

Markdown timestamps are `Date.prototype.toISOString()`, including milliseconds and `Z`. A null rate prints `n/a`. A finite rate prints with one fractional digit when it is within `1e-9` of an integer number of tenths, and otherwise prints the shortest round-trip decimal. The approved session fixture `1/1` prints `1.0`. A measured zero rate prints `0.0`. `1.25` stays `1.25`. JSON keeps a numeric `1` as `1`. Counts and millisecond walls print as base-10 integers with no separators. `loadFailureRate` is not a markdown field. The arm line prints `load-failure <tagged>/<terminal>`. A null median prints `n/a` in the millisecond slot. The comparison token prints verbatim inside the parentheses.

The qualified mockup's `asOf` value `1794443400000` is `2026-11-12T00:30:00.000Z`, and its `windowStart` `1793233800000` is `2026-10-29T00:30:00.000Z`. The wrapup mockups use `2026-11-12T08:30:00.000Z` (`1794472200000`) and `2026-11-12T08:00:00.000Z` (`1794470400000`). Both are illustrative clocks from the approved UX, not one dataset and not fixed copy. The pure-test clock stays `2026-11-12T00:30:00.000Z`. A formatter test that locks the wrapup block uses the wrapup instants.

The `Omitted:` heading is always printed. An empty list is that heading and a blank line, as in `mockups/wrapup-no-activity.html`. Each omitted identity is one bullet: `<kind>: <command> (<checkout>): <reason>`, and `<reason>` is the stored reason string, which already starts with `omitted:`. Every qualifying identity has a 14-day block and a session block, in `identities` order, including a session block whose three counts are zero on both arms. Headings are `### <kind>: <command> (<checkout>)`. The session container heading is `### This session`. The session rate line is exactly `heavy commands completed per hour: baseline <rate>, brokered <rate>`.

On `report.error`, the formatter returns only:

```text
## Throughput

Throughput unavailable: <message>
```

`mockups/wrapup-unavailable.html` uses the message `bypass coverage read failed`. The section has no unit line, no window, no identity rows, no session rows, and no bypass line. `## Costs` still follows. Status's error value is `{ unit, error }` with that same message text and no other keys.

When `session` is null, the formatter ends after the `Omitted:` block with a blank line and the exact line `No open session.` It does not print `### This session`, lease wait, the bypass line, or coverage. Claude counts are omitted. That state is a successful report, and it is the case UX flow 5 names. No mockup file contains it.

The direction sentences stay out of the JSON and out of the Throughput section. The qualified page and the wrapup page put them in the surrounding prose. `docs/setup.md` and the MCP `status` description carry the qualified-page wording. Putting them inside the section would make the summary differ from `mockups/wrapup-throughput.html`.

Rejected: printing `1` for a whole-number rate, dropping `Omitted:` when nothing is omitted, or keeping partial session metrics beside `Throughput unavailable`. Also rejected: treating the cropped status mockups as the response schema, and inserting the direction sentences into the wrapup section or the JSON.

## Reuse

- F8's floor and window, moved to `src/lease/baseline.ts` and imported by the cohort selector and by this report. F8's latest-attempt `load_attributable` rule and its inclusive 14-day sample and conclusion bounds.
- F3's `command_samples` rows, normalization, and even-count median rule. The newest-ten sizing reader in `src/lease/size.ts` stays the sizing reader and is not called here.
- F1's run wait columns: `created_at`, `lease_wait_ms`, and `lease_wait_started_at`. No lease-file query.
- F10's `readBypassCoverage` and `bypass_events`. This slice does not change coverage rules or hook behavior.
- F6's unfiltered envelope `{ runs, machine }` and its rule that a lease-database failure stays on `machine.error`. The new sibling field follows that split.
- `importAttemptSamples`, `buildSummary`, and `Ctx.now`. The report adds no clock and no environment reader.
- `runs_active` and the attempts primary key. No new index.

None of F5's explicit-tool grant path, F2's admission predicate, or F4's queue order changes.

## Interfaces

```ts
export const BASELINE_MIN_SAMPLES = 5;
export const BASELINE_WINDOW_MS: number; // 14 days in milliseconds

type Cohort = "baseline" | "brokered";
type CommandKind = "setup" | "prepare" | "test";
type ThroughputIdentity = { checkout: string; kind: CommandKind; command: string };

type ThroughputRun = {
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

type ThroughputSample = {
  checkout: string;
  kind: CommandKind;
  command: string;
  cohort: Cohort;
  runId: string;
  startedAt: number;
  endedAt: number;
  wallMs: number;
};

type ThroughputArm = {
  cohort: Cohort;
  samples: number;
  medianWallMs: number | null;
  completions: number;
  busyHours: number;
  completionsPerBusyHour: number | null;
  terminalRuns: number;
  loadAttributableFailures: number;
  loadFailureRate: number | null;
};

type ThroughputComparison = {
  identity: ThroughputIdentity;
  baseline: ThroughputArm;
  brokered: ThroughputArm;
};

type SessionCohortCounts = {
  completions: number;
  busyHours: number;
  loadAttributableFailures: number;
};

type SessionIdentity = {
  identity: ThroughputIdentity;
  baseline: SessionCohortCounts;
  brokered: SessionCohortCounts;
};

type ThroughputReport = {
  unit: "heavy commands completed per hour";
  hourAlignment: "utc";
  asOf: number;
  windowStart: number;
  windowMs: number;
  minSamples: number;
  aggregate: {
    baseline: number | null;
    brokered: number | null;
    comparison: "brokered_gte_baseline" | "brokered_lt_baseline" | "unknown";
  };
  identities: ThroughputComparison[];
  omitted: Array<{ identity: ThroughputIdentity; reason: string; baselineSamples: number; brokeredSamples: number }>;
  session: null | {
    id: number;
    startedAt: number;
    asOf: number;
    completions: { baseline: number; brokered: number };
    busyHours: { baseline: number; brokered: number };
    completionsPerBusyHour: { baseline: number | null; brokered: number | null };
    loadAttributableFailures: { baseline: number; brokered: number };
    leaseWaitMs: number;
    identities: SessionIdentity[];
  };
  coverage: Array<{ runtime: "claude" | "codex" | "opencode" | "grok"; coverage: "observed" | "unobserved"; counts: { denied: number; granted: number; passed: number; refused: number } | null }>;
  error?: string;
};

function aggregateThroughput(input: {
  asOf: number;
  windowMs: number;
  minSamples: number;
  runs: ThroughputRun[];
  samples: ThroughputSample[];
  session: { id: number; startedAt: number } | null;
  coverage: ThroughputReport["coverage"];
}): ThroughputReport;

function formatThroughputSection(report: ThroughputReport): string;
```

`Store` gains one read method that accepts `windowStart` and `asOf` and returns `{ runs: ThroughputRun[]; samples: ThroughputSample[] }`. `reportThroughput` takes `{ store, now: () => number }` plus the session marker or null. `status`'s unfiltered return becomes `{ runs: StatusRow[]; machine: MachineSummary; throughput: ThroughputReport }`. Filtered `status` stays `StatusRow[]`.

Invariants: one qualifying identity appears once in `identities` and, when a session is open, once in `session.identities`. The two lists contain the same identities in the same order. `SessionIdentity` arms carry only session completions, busy hours, and load-attributable failures. Session aggregate completions, busy hours, and load-attributable failures equal the sums of those arms, per cohort, and include no unqualified identity. `session.completionsPerBusyHour` is that session sum, null only when the summed busy hours are 0. `leaseWaitMs` and `coverage` are not limited to qualifying identities. Each comparison arm's `samples` equals the qualifying count for that cohort. Omitted identities are absent from both the 14-day aggregate and the session aggregate. Comparison `completionsPerBusyHour` is null only when `busyHours` is 0. `loadFailureRate` is null only when `terminalRuns` is 0. Busy hours of one arm equal the size of a set. A run id appears at most once in one identity's terminal count. Coverage has four rows and no `unavailable` state. Codex, OpenCode, and Grok have `counts: null`. The unit string is exactly `heavy commands completed per hour`. Markdown prints that same string on the session rate line. An empty `omitted` array still produces the heading `Omitted:`. A report with `error` set has only `unit` and `error`.

Boundaries: the report reads the checkout database only. It does not open `leases.db`, does not admit, and does not write a verdict. It does not change F3 sizing. A no-prefix run is outside identity membership. Its lease wait still counts in session `leaseWaitMs` when the run row has a wait interval. A `leases.db` row with no checkout run does not. Other projects' databases are not opened.

Successful status JSON uses the `throughput` object from `mockups/status-qualified.html`. `runs` and `machine` stay the F6 values. The mockup abbreviates them, and that abbreviation is not the schema. `status-omitted.html` and `status-empty.html` drop keys for the screen. The implementation still emits this key set, with `session` filled when a marker is open and with empty arrays when nothing qualifies:

```json
{
  "unit": "heavy commands completed per hour",
  "hourAlignment": "utc",
  "asOf": 1794443400000,
  "windowStart": 1793233800000,
  "windowMs": 1209600000,
  "minSamples": 5,
  "aggregate": {
    "baseline": 1.2,
    "brokered": 1.5,
    "comparison": "brokered_gte_baseline"
  },
  "identities": [{
    "identity": {
      "checkout": "/work/app",
      "kind": "test",
      "command": "npm run test:quiet"
    },
    "baseline": {
      "cohort": "baseline",
      "samples": 8,
      "medianWallMs": 42000,
      "completions": 6,
      "busyHours": 5,
      "completionsPerBusyHour": 1.2,
      "terminalRuns": 8,
      "loadAttributableFailures": 2,
      "loadFailureRate": 0.25
    },
    "brokered": {
      "cohort": "brokered",
      "samples": 7,
      "medianWallMs": 35000,
      "completions": 6,
      "busyHours": 4,
      "completionsPerBusyHour": 1.5,
      "terminalRuns": 7,
      "loadAttributableFailures": 0,
      "loadFailureRate": 0
    }
  }],
  "omitted": [],
  "session": null,
  "coverage": [
    { "runtime": "claude", "coverage": "observed", "counts": null },
    { "runtime": "codex", "coverage": "unobserved", "counts": null },
    { "runtime": "opencode", "coverage": "unobserved", "counts": null },
    { "runtime": "grok", "coverage": "unobserved", "counts": null }
  ]
}
```

The omitted screen's reason is the exact string `omitted: baseline 4/5, brokered 5/5 complete samples in the 14-day window`, with `baselineSamples` and `brokeredSamples` beside it. An empty history keeps `comparison` at `unknown` and both aggregate rates at `null`. It does not substitute zeros. `loadFailureRate` is the number `0` when the tagged count is `0` and `terminalRuns` is positive, as the brokered arm above shows.

An open session replaces `session: null` and fills Claude `counts`. The wrapup-throughput illustration maps to these JSON values. `completionsPerBusyHour` is the number `1`, which markdown renders as `1.0`. `session.id` is the marker id. The mockups do not print it. The id below is illustrative:

```json
{
  "id": 1,
  "startedAt": 1794470400000,
  "asOf": 1794472200000,
  "completions": { "baseline": 1, "brokered": 2 },
  "busyHours": { "baseline": 1, "brokered": 2 },
  "completionsPerBusyHour": { "baseline": 1, "brokered": 1 },
  "loadAttributableFailures": { "baseline": 0, "brokered": 1 },
  "leaseWaitMs": 18000,
  "identities": [{
    "identity": { "checkout": "/work/app", "kind": "test", "command": "npm run test:quiet" },
    "baseline": { "completions": 1, "busyHours": 1, "loadAttributableFailures": 0 },
    "brokered": { "completions": 2, "busyHours": 2, "loadAttributableFailures": 1 }
  }]
}
```

Claude coverage for that illustration is `{ "runtime": "claude", "coverage": "observed", "counts": { "denied": 1, "granted": 0, "passed": 2, "refused": 0 } }`. The other three rows stay `unobserved` with `counts: null`. A quiet session uses the same object with zero counts, `completionsPerBusyHour: null` on both arms, and `leaseWaitMs: 0`. Claude counts are then all zeros. They are not null. This fragment is a separate illustration from the qualified object above. In one report, `session.asOf` equals the top-level `asOf`. The wrapup block's 14-day window and its session window both end at `2026-11-12T08:30:00.000Z`, so that illustration's top-level `asOf` is `1794472200000`.

A failed read, including a failed bypass read, is only:

```json
{ "unit": "heavy commands completed per hour", "error": "bypass coverage read failed" }
```

Markdown for the wrapup-throughput illustration, inserted after `Started:` and before `## Costs`. `formatThroughputSection` returns the lines from `## Throughput` through the `Coverage:` line. `Started:` and `## Costs` belong to `buildSummary`. The final `...` is the mockup's abbreviation of the existing costs body:

```text
Started: 2026-11-12T08:00:00.000Z

## Throughput

Unit: heavy commands completed per hour
Hours: UTC
Window: 2026-10-29T08:30:00.000Z to 2026-11-12T08:30:00.000Z

Aggregate: baseline 1.2, brokered 1.5 (brokered_gte_baseline)

### test: npm run test:quiet (/work/app)
- baseline: samples 8, median wall 42000 ms, load-failure 2/8, completions per busy hour 6/5 = 1.2
- brokered: samples 7, median wall 35000 ms, load-failure 0/7, completions per busy hour 6/4 = 1.5

Omitted:
- prepare: npm run prepare (/work/app): omitted: baseline 4/5, brokered 5/5 complete samples in the 14-day window

### This session
Marker started: 2026-11-12T08:00:00.000Z
Window: 2026-11-12T08:00:00.000Z to 2026-11-12T08:30:00.000Z
Completions / busy hours: baseline 1/1, brokered 2/2
heavy commands completed per hour: baseline 1.0, brokered 1.0
Load-attributable failures: baseline 0, brokered 1

### test: npm run test:quiet (/work/app)
- baseline: completions 1, busy hours 1, load-attributable failures 0
- brokered: completions 2, busy hours 2, load-attributable failures 1

Lease wait (all leased runs this session): 18000 ms
Bypass (all events this session, claude): denied 1, granted 0, passed 2, refused 0
Coverage: codex unobserved, opencode unobserved, grok unobserved

## Costs
...
```

A qualifying identity with no session activity stays in the section at zero. `mockups/wrapup-no-activity.html` is the formatter output for that state. The `Omitted:` heading remains when the list is empty:

```text
## Throughput

Unit: heavy commands completed per hour
Hours: UTC
Window: 2026-10-29T08:30:00.000Z to 2026-11-12T08:30:00.000Z

Aggregate: baseline 1.2, brokered 1.5 (brokered_gte_baseline)

### test: npm run test:quiet (/work/app)
- baseline: samples 8, median wall 42000 ms, load-failure 2/8, completions per busy hour 6/5 = 1.2
- brokered: samples 7, median wall 35000 ms, load-failure 0/7, completions per busy hour 6/4 = 1.5

Omitted:

### This session
Marker started: 2026-11-12T08:00:00.000Z
Window: 2026-11-12T08:00:00.000Z to 2026-11-12T08:30:00.000Z
Completions / busy hours: baseline 0/0, brokered 0/0
heavy commands completed per hour: baseline n/a, brokered n/a
Load-attributable failures: baseline 0, brokered 0

### test: npm run test:quiet (/work/app)
- baseline: completions 0, busy hours 0, load-attributable failures 0
- brokered: completions 0, busy hours 0, load-attributable failures 0

Lease wait (all leased runs this session): 0 ms
Bypass (all events this session, claude): denied 0, granted 0, passed 0, refused 0
Coverage: codex unobserved, opencode unobserved, grok unobserved
```

`mockups/wrapup-unavailable.html` replaces that whole section. The formatter returns these two content lines and the blank line between them:

```text
Started: 2026-11-12T08:00:00.000Z

## Throughput

Throughput unavailable: bypass coverage read failed

## Costs
...
```

Further identities repeat the same `###` block, in `identities` order, with one blank line between blocks. The same order is used under `### This session`. Omitted bullets follow `omitted` order. A 14-day arm with zero busy hours prints `completions per busy hour 0/0 = n/a`. When `identities` is empty, both sets of identity headings are absent. The aggregate line, the `Omitted:` heading, and, when a session is open, the session totals, lease-wait line, bypass line, and coverage line remain. The bypass count order is `denied`, `granted`, `passed`, `refused`, the same order as `BypassOutcome`. The coverage line is the fixed copy in the fixtures, because Codex, OpenCode, and Grok are unobserved in this slice.

When `session` is null the formatter does not emit `### This session`. After the `Omitted:` block it ends with:

```text
No open session.
```

That line has a blank line before it. Claude counts are not printed. This is a successful report.

## Data flow

1. Unfiltered `status` builds its run rows, which already imports complete sample files for those runs. It then calls `reportThroughput` with `asOf = ctx.now()` and with the open session marker, or null. Filtered `status` returns before this step.
2. Wrapup loads the requested marker. It imports samples for runs in the comparison window and, when the marker started earlier, for runs in the session window. It then calls `reportThroughput` with that marker. A throw, including a bypass read throw, becomes `{ unit, error }` and no partial session or coverage payload.
3. The comparison read runs the two `runs_active` statements and the one `command_samples` statement, bounded by the 14-day window. When the session starts earlier, the same statements run again for `[startedAt, asOf]`. A lease-wait read covers every run with wait columns overlapping that session interval, with or without a prefix. Each run's latest attempt supplies the load flag and `started_at`.
4. When a session is in scope, `readBypassCoverage` loads every Claude event for that session id from `startedAt` through `asOf`. A throw skips aggregation and uses the error report. When no session is open, the orchestrator does not query bypass events. It supplies the static four-row gap.
5. `aggregateThroughput` parses prefix identities, groups samples, qualifies identities on the 14-day window, unions clipped intervals per identity and cohort, and fills the 14-day arms, the omitted list, and the 14-day aggregate. For an open session it fills `SessionIdentity` arms from the session window, sums those arms into the session aggregate, and adds session-wide `leaseWaitMs` and the passed-through coverage rows.
6. `status` places the object on `throughput`. `formatThroughputSection` turns the same object into the summary section. `buildSummary` inserts that section after the started line. Both surfaces show the same numbers for the same `asOf` and the same marker.

## Failure handling

- Malformed `prefix_identities`, an unknown kind, or a non-finite timestamp drops that entry or that interval. The rest of the report is still produced. The function does not throw on a bad row.
- A sample whose `wall_ms` is not a finite nonnegative number is skipped for the median and still contributes its interval when the timestamps are usable.
- `load_attributable` null stays untagged. A missing latest attempt stays untagged and counts `workerStartedAt` as null, which allows the unhosted fallback.
- A store throw becomes `throughput: { unit, error }` and a markdown section whose only content line is `Throughput unavailable: <message>`. The section has no unit line, no window, no session rows, and no bypass line. `runs`, `machine`, and the rest of the session summary are unchanged. Status still exits 0. Wrapup still writes the summary file.
- A bypass read failure is the same path. It does not set a Claude `unavailable` coverage value, does not leave `counts` null to mean the read failed, and does not return session metrics alongside a coverage error. `counts: null` remains only the unobserved runtimes, and Claude's null counts remain only the no-open-session gap.
- Division by zero busy hours, or by zero terminal runs, is null. It is not `Infinity` and not 0.
- An empty database returns the unit, empty `identities`, empty `omitted`, null aggregates, `comparison: "unknown"`, and the coverage gap. That is a successful report.
- Import failures keep today's importer behavior: the sample file remains for a later retry, and this report simply does not see it yet.
- The read does not reclaim leases, does not finalize a load verdict, and does not update a cohort cursor.

## Risks

- `command_samples` is scanned once per unfiltered status call. The table is one row per completed prefix command. The assumption is thousands of rows per checkout, not millions. The window predicate is required either way. If a real checkout shows status latency, the follow-up is an append-only index on `ended_at`, not a change to the formula.
- A stuck in-flight run (`concluded_at` null) can occupy every hour of the window for each of its prefix identities. That is the definition, and it will lower completions per busy hour until the run concludes or is stopped.
- F7 pause time placed at `created_at` can mark the wrong UTC hour. Host-prefix waits are exact. The session's `leaseWaitMs` total still matches the stored durations.
- A hosted command whose sampler died has no execution interval. Busy hours under-count that command. The terminal run still enters the failure-rate denominator when it is tagged or simply terminal. Median also lacks that sample, so both arms miss it together.
- Pre-F8 samples count toward the floor, and pre-F8 runs without `prefix_identities` do not enter the terminal denominator. An identity can qualify on old brokered samples while its old failures are invisible. That is inherited from F8. This report does not backfill `prefix_identities`.
- Applying one prefix wait to every identity lengthens busy hours for a secondary command that never ran. That lowers that identity's throughput. It is the cost of a prefix-wide lease, and the fallback rule keeps the worker span out.
- UTC hours will not match a developer's local calendar hour. The markdown says `Hours: UTC` so the figure is not read as local time.
- Five samples is a noisy floor. Changing it is an F8 constant change, not a display change in this slice.
- The checkout database holds every worktree of one main checkout. The aggregate sums those identities. It does not see another repo. Operators comparing two projects read two status calls.
- Unfiltered status now does this read on every call, including a checkout with no lease activity. The empty result is cheap once the scan returns no rows. Filtered callers do not pay it.
- A session marker left open for longer than 14 days widens the session occupancy read and the session bypass filter back to `startedAt`. The 14-day comparison read does not widen. A forgotten marker makes that second read the costly one. Wrapup and status still report the whole session, because that is the window the PRD names.

## Test strategy

Pure tests in `test/lease/throughput.test.ts` import `aggregateThroughput` and the baseline constants. They pass a fixed `asOf` of `2026-11-12T00:30:00.000Z` and do not open SQLite. They do not read `process.env` except for one case that sets `TZ` in the test process and asserts the hour set is unchanged. No model CLI, no cmux, no network.

- Union: two brokered samples of one identity in the same UTC hour, on different runs, produce `busyHours === 1`. The same identity with `[23:30Z, 00:10Z)` produces 2. An interval that ends exactly on `00:00Z` produces 1. An interval that ends one millisecond after `00:00Z` produces 2.
- Overlap with wait: a sample and a lease-wait span in the same hour count once. Two cohorts in that hour do not share it.
- Qualification: 5 and 5 samples include the identity. 5 and 4 omit it with the exact reason string, and a large completion count on the omitted identity does not change the 14-day aggregate or the session aggregate.
- Aggregate: identity A with 2 completions and 1 busy hour plus identity B with 2 completions and 3 busy hours yields `4/4 = 1`, not the mean of the two rates.
- Median: walls `[1, 2, 3]` yield 2. Walls `[1, 2, 3, 4]` yield 2.5. A sample with lease wait on the run does not add that wait to the wall values.
- Load-failure rate: one tagged terminal run with no sample, membership only through `prefix_identities`, counts in `terminalRuns` and `loadAttributableFailures`. A `done` run counts as a completion and not as a failure. `workerStartedAt` null adds `[created_at, concluded_at)` hours. `workerStartedAt` set on a ten-hour span with no sample adds no execution hours.
- In flight: `concludedAt` null, `leaseWaitStartedAt = asOf - 90 minutes`, no sample, adds busy hours and adds neither a completion nor a terminal run. A sample on that run still counts toward the floor and the median.
- Null rates: zero busy hours yields `completionsPerBusyHour: null` and a null aggregate, `comparison: "unknown"`. Zero terminal runs yields `loadFailureRate: null`.
- Session identities: a qualifying identity reports session completions, busy hours, and load-attributable failures per cohort for `[startedAt, asOf]`, using the same hour union. Activity before the 14-day window still counts when `startedAt` is older. A qualifying identity with no session activity is present with zeros. An unqualified identity is absent from `session.identities` and from the session sums. `session.completionsPerBusyHour` equals the sum of those qualifying arms, not the mean of their rates.
- Session-wide totals: `leaseWaitMs` includes one multi-identity run once, includes an unqualified run's wait, and includes a no-prefix run that has `lease_wait_ms`. A qualifying identity's completions do not have to be nonzero for that wait to count. Coverage rows are passed through unchanged, with Codex `counts: null`. A null session keeps Claude `counts: null` rather than zeros.
- Bypass failure: a thrown coverage read produces `{ unit, error }` and the formatter text `## Throughput`, a blank line, and `Throughput unavailable:`. The output has no `unavailable` coverage string, no `Unit:` line, and no session identity block.
- Formatter, open session: the wrapup-throughput illustration renders the Throughput block from that mockup, including `heavy commands completed per hour: baseline 1.0, brokered 1.0`, the omitted bullet, and both session identity lines. A rate of `1.25` stays `1.25`. The section does not contain `per minute`, `lower is better`, or `higher is better`.
- Formatter, no session activity: an empty `omitted` array still prints `Omitted:` and a blank line. Every qualifying identity is listed with `completions 0, busy hours 0, load-attributable failures 0`. Totals `0/0` print `n/a`. Claude counts print as zeros. Codex, OpenCode, and Grok stay `unobserved`.
- Formatter, unavailable: `error: "bypass coverage read failed"` returns only `## Throughput`, a blank line, and `Throughput unavailable: bypass coverage read failed`.
- Formatter, no open session: the section ends with `No open session.` and does not contain `### This session`, `denied`, or `unobserved`.
- Status JSON: an omitted-only report and an empty report both include `hourAlignment`, `asOf`, `windowStart`, `windowMs`, `minSamples`, `session`, and `coverage`. The cropped mockups are not the schema. `loadFailureRate` is `0` when the tagged count is `0` and `terminalRuns` is greater than 0.

Store tests use a temporary checkout database. A sample with `ended_at` before the 14-day window is absent from the comparison load and present in the session load when `startedAt` is earlier. A run with `concluded_at` null is present. `EXPLAIN QUERY PLAN` for the concluded range shows a search on `runs_active`. The sample statement is allowed to scan, and the test asserts the timestamp bounds are in the SQL text that the method runs. A row with malformed `prefix_identities` does not throw. The lease-wait read returns a run with null `prefix_identities` when its wait overlaps the session.

Status tests: unfiltered `status` returns `throughput.unit` and does not drop `machine`. `status` with ids, and `status` with `active: true`, return arrays and do not include a throughput object. A throwing store method on the new reader yields `throughput.error` and still returns `runs`. Summary tests: `buildSummary` includes the section between the started line and `## Costs`, and a report with `error` still produces the costs section.

No test starts a real host command, a real probe, or a live bypass hook. Bypass rows are inserted through the store.
