# CPU lease broker
**Status:** Approved

## Problem

Controllers and workers across several projects on one machine (maestro, sagaly-ex, leap) start test suites, builds, setup and prepare commands whenever they like. When those bursts overlap, reported load average reaches about 98 on a 24-core machine; jobs slow down, startup waits time out, tests fail, and agents retry (source claims from the approved concept, tied to issues #142, #160, #172, not independently re-measured here). The codebase confirms `withPrepare` runs setup/test/prepare commands on the host in the attempt's process group (`src/dispatch/launch.ts:298-304,344-348`), that these runs carry an enforced timeout (`src/dispatch/launch.ts:566-585`, `src/dispatch/wait.ts:44-65`), and that there is no load or memory probe, no per-command duration history, and no machine-wide coordination point today (`src/routing/probe.ts:4-10`; `src/dispatch/report.ts:30-36`). The only existing control is a manual five-controller-per-project guideline, which is not enforced in code and leaves the machine idle when load is actually low.

The question this PRD answers: can a cooperative, machine-wide lease broker reduce load-caused failures and increase completed heavy-work throughput, without introducing deadlock or excessive idling, while staying inside Maestro's no-native-module, no-daemon-required constraints.

## Who it serves

- **Developers running multiple Maestro sessions across projects** need machine-wide coordination so heavy commands take turns, and evidence that waiting for a lease is a net win rather than wasted latency.
- **Controllers and worker agents** need heavy commands (host-side test/setup/prepare dispatches, merge-queue integration runs) recognized consistently and leased automatically, plus an explicit tool to lease a heavy command they run themselves, and visibility into their wait position.
- **Merge-queue and QA operators** need merge-unblocking work to move ahead of routine work without the merge-queue session itself ever being leased.
- **Maintainers** need an implementation with no new runtime dependencies, no daemon requirement, and migrations/env-read boundaries that match `AGENTS.md`, plus enough data to later decide whether the five-controller guidance should change.

## Outcomes

1. Load-attributable failures (a timeout or startup failure where the 1-minute load average was over the admission threshold at or near the failure time, per F8's tag) trend toward zero for leased runs, reported in wrapup and `status`.
2. For each command identity (F3's key: checkout plus the normalized configured command — `workflow.test_command`, `workflow.setup_command`, or the role's `prepare` entry) that reaches F8's minimum sample count in both the brokered cohort and the opt-out cohort, over the retained sample window: median wall time is lower or equal for the brokered cohort (F3's command-sample wall time, excluding lease wait, which F1 records separately), the load-failure rate is lower or equal for the brokered cohort (tagged failures per F8 over all terminal runs of that identity in that cohort, success or failure), and completions per busy hour is higher or equal for the brokered cohort (successful terminal runs over busy hours; a tagged failure stays out of the completion count). A busy hour is a clock-aligned wall-clock hour in which that command identity's own runs were running or in `waiting_lease`, counted separately for each cohort, with a run that crosses an hour boundary counted in each hour it overlaps. The aggregate "heavy commands completed per hour" = `Σ completions / Σ busy hours`, summing each qualifying identity's own completions and busy hours once; this release succeeds the outcome when the brokered aggregate is greater than or equal to the opt-out aggregate, and that aggregate is the one throughput unit used everywhere this is reported (wrapup, `status`, and F9).
3. Lease wait time is visible everywhere a run's state is visible: `waiting_lease` appears in `status`/`wait` with queue position and elapsed wait for both host-triggered leases (F1) and explicit-tool leases (F5/F7), and `status` shows a machine-wide summary (current holders, queue, current load) without needing a separate command (F6).
4. Unleased heavy commands run via Bash are counted where a hook can see them: the Claude Code hook (F10) counts actual bypasses; Codex, OpenCode, and Grok report an explicit `unobserved` coverage gap, distinct from a zero count, until a before-hook exists for each.
5. No regression in completion: a crashed or killed lease holder's lease is reclaimed via liveness checking (F1) and does not block other work. Lease nesting across a parent/child run is out of scope (dropped; see F1's superseding note), so there is no parent-held lease that a child waits on, and therefore no nesting deadlock to guard against.

The five-controller guidance is kept as policy for this iteration (see Out of scope); outcome 2's throughput data is the gate for revisiting it later, not something this PRD resolves.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | End-to-end lease path for host-side heavy commands | Lease core | Developers running multiple sessions; controllers and worker agents | — | #186 |
| F2 | Load/memory probe with auto threshold and config override | Lease core | Developers running multiple sessions; maintainers | F1 | #187 |
| F3 | Per-command CPU-ratio/RSS sizing history | Lease core | Developers running multiple sessions; maintainers | F1 | #188 |
| F4 | Merge-queue priority for dispatched heavy commands | Broker integration | Merge-queue and QA operators | F1 | #189 |
| F5 | Explicit acquire/release MCP tools for agents | Agent surface | Controllers and worker agents | F1, F2 | #190 |
| F6 | Machine-wide lease summary in `status` | Visibility | Developers running multiple sessions; controllers and worker agents | F1, F2 | #191 |
| F7 | `waiting_lease` visibility for explicit-tool requests in `status`/`wait` | Visibility | Controllers and worker agents | F1, F5 | #192 |
| F8 | Opt-out baseline cohort and load-failure tag | Reporting | Developers running multiple sessions; maintainers | F1, F3 | #193 |
| F9 | Wrapup/status throughput stats against baseline | Reporting | Developers running multiple sessions; maintainers | F3, F8, F10 | #194 |
| F10 | Claude Code bypass hook and doc updates | Coverage | Controllers and worker agents; maintainers | F1, F5 | #195 |
| F11 | Shared broker setup documentation | Operations | Maintainers | F1, F2 | #196 |

### F1. End-to-end lease path for host-side heavy commands

As a developer running sessions across several projects, I want host-side test/setup/prepare commands to acquire a machine-wide lease before they run and wait safely under contention instead of failing, so that a single contended burst doesn't cause timeouts or crashed-holder deadlocks.

- Given no shared lease store exists yet, When any Maestro process needs to acquire or check a lease, Then it opens a separate, machine-wide, per-Unix-user SQLite database (for example under `~/.maestro/`, created with directory mode `0700` and file mode `0600`) via `node:sqlite`, stamped with a single integer format version; an older binary that doesn't understand a newer format version fails closed rather than using the file, and this database does not reuse any id from `src/store/migrations.ts`.
- Given a lease row records its holder's `(pid, procStart)` token (`procStart` per the existing process-start detection in `src/runner/procs.ts`) plus boot id, When a liveness check runs during any admission or waiter poll, Then a PID reused since the recorded `procStart` is treated as dead even under the same boot id, a changed boot id also marks it dead, and a dead waiter found at the head of the queue is skipped rather than blocking the next grant.
- Given a host-side test/setup/prepare command is about to run (the subshell prefix in `src/dispatch/prepare.ts`, before `exec` of the worker), When the dispatcher evaluates it, Then admission is decided in the dispatcher before `hostAttempt` claims `launched_at`, and the reservation re-read plus the granted lease row's insert happen inside one `IMMEDIATE` transaction, retried on busy, so two concurrent admissions never both observe spare capacity and both commit.
- Given admission cannot be granted immediately, When the run would otherwise start, Then the run persists state `waiting_lease` instead of being hosted: no attempt is hosted, the 60-second never-started check does not apply, and `deadline_at` is not yet set.
- Given a lease is granted, When the run transitions out of `waiting_lease`, Then `deadline_at` is set to the grant time plus `timeout_s` (not the original dispatch time), the wait itself is bounded by its own policy (cancel, plus an optional configured max wait) rather than by `timeout_s`, and total wait time is recorded separately from run duration.
- Given the prefix's test/setup/prepare subshells may run more than one sequential command, When the lease is sized, Then one lease covers the whole prefix, sized to the widest of the sequential commands rather than their sum, and it is released as soon as that subshell prefix exits — before `exec` replaces the process with the worker — so the worker's own lifetime is never leased.
- Given a completed host attempt's test log is reused instead of rerun (the `reusableTestLog` path in `src/dispatch/launch.ts`), When that reuse path is taken, Then no lease is acquired or released for it.
- Given a holder's process dies without releasing (crash, kill, or deadline enforcement), When the next admission or waiter poll runs, Then its lease is reclaimed per the liveness check above, and the next live waiter, if any, is marked granted.

**Advisory:** F1's own admission check is a transactional grant with no load term — it only re-reads and inserts reservation rows atomically. F2 defines the only numeric load/memory formula this PRD uses; F1 does not duplicate or approximate it.

**User decision:** this supersedes the discovery decision that a child run reuses its parent's lease (notes `e07f0c3`). A lease now covers only the heavy-command prefix and is released before the worker starts, so nothing ever holds a lease while waiting on another lease; there is no parent-held lease for a child to inherit. See F4 for how merge-queue priority is assigned to a dispatched run's own heavy command instead.

### F2. Load/memory probe with auto threshold and config override

As a maintainer, I want an injectable load/memory probe with an automatic default admission threshold and one machine-wide override, so admission decisions reflect real headroom instead of a fixed guess.

- Given the threshold is the machine-wide override when one is set, and otherwise `0.9 × cores`, When admission is evaluated, Then it grants a request only when `max(load1, Σ reserved widths) + request ≤ threshold` and free memory covers the request's estimated RSS (F3's median peak RSS for that identity, or its documented default width), both checked inside the same `IMMEDIATE` transaction as the grant. `Σ reserved widths` is the sum of granted lease rows that remain after F1's liveness reclaim runs in that same transaction; queued waiters and the request under test are never included in that sum. This is the single CPU-admission predicate; no other formula in this PRD decides a grant.
- Given the 1-minute load average (`load1`) lags actual instantaneous load, When admission is documented, Then that lag is stated explicitly: a just-granted lease counts at its full width immediately through `Σ reserved widths`, even before `load1` rises to reflect it, and a just-released lease's residual CPU use decays out of `load1` over roughly a minute rather than dropping out immediately, so a burst of several near-simultaneous admissions before `load1` catches up is a known, accepted limitation rather than a bug.
- Given a fake probe reporting `load1 = 10`, reserved widths summing to `8`, a request of width `4`, 24 cores, no override, and free memory covering the request's estimated RSS, When admission is evaluated, Then it computes `max(10, 8) + 4 = 14 ≤ 0.9 × 24 = 21.6` and grants it; `load1 + reserved + request = 22` would wrongly deny the same inputs, which is why the predicate uses `max`, not a sum.
- Given the same `load1 = 10` and request of width `4`, but reserved widths summing to `18` instead, When admission is evaluated, Then it computes `max(10, 18) + 4 = 22 > 21.6` and does not grant, even though `load1 + request = 14` alone would have granted — this fixture forces `Σ reserved widths` to bind rather than `load1`.
- Given the CPU inequality above holds but free memory is below the request's estimated RSS, When admission is evaluated, Then it does not grant, regardless of how much CPU headroom the formula leaves.
- Given a machine-wide configuration override is present, When admission is evaluated, Then its threshold is used in place of `0.9 × cores`, read through `env` passed into the broker, since only `src/config/` and `src/runner/` read `process.env` directly.
- Given the probe is exposed through an injectable boundary consistent with the existing `Probe` abstraction in `src/routing/probe.ts`, When tests exercise admission, Then they substitute a fake probe and never read real host load or memory.
- Given the host platform cannot report load average or free memory, When the probe is queried, Then the broker falls back to a documented conservative behavior (design fixes the exact fallback) rather than granting unconditionally or crashing.

### F3. Per-command CPU-ratio/RSS sizing history

As a maintainer, I want per-command capacity samples, not just duration, retained per checkout, so a lease's width reflects what that command actually needs on this project rather than a duration that implies nothing about CPU or memory use.

- Given a host-side test/setup/prepare command completes, When its sample is recorded, Then it is stored in the per-checkout database (the one worktrees of a main checkout already share), keyed by checkout plus the normalized configured command identity (`workflow.test_command`, `workflow.setup_command`, or the role's `prepare` entry) — not in F1's machine-wide lease database.
- Given that sample, When it is recorded, Then it includes wall time, CPU time over wall time (the CPU ratio), and peak RSS (or an equivalent measurement).
- Given a command identity has prior samples, When a new lease request for that identity is sized, Then the request's width is the median CPU ratio plus the median peak RSS for that identity (design fixes the recency/window rule); median wall time is retained only for F9's reporting and is never used for sizing.
- Given a command identity has fewer samples than a documented minimum, When its first lease requests are sized, Then a documented default width pair (CPU ratio, RSS) is used instead of failing to size the request.
- Given a completed host attempt's test log is reused instead of rerun, When that reuse path is taken, Then no sample is appended for it (consistent with F1), so reused runs never shrink the median.

### F4. Merge-queue priority for dispatched heavy commands

As a merge-queue operator, I want the heavy command of a run the queue worker actually dispatched to take priority over routine waiters, so merge-unblocking work doesn't get stuck behind routine work.

- Given a run that the queue worker's own dispatch path launched, When its heavy command requests a lease, Then priority is set by the queue worker's dispatch path itself, in a dedicated field, not inferred from a caller-supplied tag such as `queue_child_of` (which any ordinary dispatch can also set).
- Given a priority request and one or more routine requests already waiting, When admission capacity frees up, Then the priority request is granted ahead of routine requests already queued and ahead of routine requests that arrive after it while it still waits.
- Given repeated merge-queue priority requests arrive while routine requests wait, When this is evaluated for P1, Then a routine waiter may be passed with no aging or fairness bound; starvation under sustained merge-queue traffic is an accepted, explicitly open risk for this release (see Risks and open questions).
- Given the merge-queue session itself (the long-lived controller or worker process draining the queue), When it runs, Then it is never leased; only the heavy command of a run it dispatches is leased, per F1.

### F5. Explicit acquire/release MCP tools for agents

As a controller or worker agent, I want a non-blocking acquire tool that returns either a grant or a queue position, plus poll/cancel/release, bound to my run's token, so I can lease a heavy command I run myself without stalling my MCP server.

- Given an agent is about to run a heavy command itself, When it calls the acquire tool with a command identity, Then it receives either an immediate grant or a queued state with queue position, and the call itself does not block the worker's MCP server while the request waits.
- Given a queued acquire request, When the agent wants to learn whether it has been granted, Then it polls a matching tool call that reports grant or still-queued, surfaced the same way as F7's `waiting_lease` visibility.
- Given a queued acquire request the agent no longer needs, When it calls the cancel tool, Then the request is removed from the queue without being granted.
- Given a granted lease from this tool, When the agent calls the release tool, Then the lease is released immediately.
- Given the lease id returned by acquire is bound to the calling run's token rather than the short-lived MCP tool-call process (which returns immediately and may outlive or be outlived by the run), When any release or poll call is made, Then only the run that acquired a given lease can release or poll it.
- Given an agent holding a lease from this tool exits or crashes without releasing, When its liveness is next checked, Then F1's `(pid, procStart)`-plus-boot-id expiry reclaims the lease, using the holder's actual long-lived process as the liveness identity, not the MCP tool-call process.

### F6. Machine-wide lease summary in `status`

As a developer, I want `status` to show current lease holders, the queue, and current load without a separate command, so I can see machine-wide contention at a glance.

- Given any call to `status` without a run filter, When the machine-wide summary is requested, Then it reports current lease holders, the current queue in priority order per F4, and current load/memory as read through F2's probe — needing only F1's store and F2's probe, not F5's explicit-tool lifecycle.
- Given this summary is read directly from the shared lease database, When it is requested, Then dead holders already reclaimed per F1's liveness check are reported as released, not as still held.

### F7. `waiting_lease` visibility for explicit-tool requests in `status`/`wait`

As a controller or agent, I want an explicit acquire-tool request's wait to show up in `status` and `wait` exactly like a host-triggered one, so waiting is never mistaken for a stuck run regardless of how the lease was requested.

- Given a run's own heavy command is waiting on an F5 acquire request, When `status` reports that run, Then it shows state `waiting_lease` with queue position and elapsed wait time, the same representation F1 uses for host-triggered waits.
- Given a run in `waiting_lease` via F5, When `wait` is polled for that run, Then `wait` keeps it pending and never reports it as stuck or timed out due to the lease wait alone, matching F1's wait-outside-deadline behavior.
- Given an F5 request is cancelled, When `status`/`wait` next report that run, Then they reflect the cancelled state rather than continuing to show `waiting_lease`.

### F8. Opt-out baseline cohort and load-failure tag

As a maintainer, I want a cohort of runs that record the same capacity/duration samples without acquiring a lease, and a precise load-failure tag, so "vs baseline" and "load-caused failure" are measured against real unbrokered data instead of the broker comparing itself to itself.

- Given F3's sample recording, When a run is in the opt-out cohort, Then its wall time, CPU ratio, and peak RSS are recorded the same way as a leased run's, but it does not acquire a lease, until the documented minimum sample count for that command identity is reached.
- Given F9 reports a "vs baseline" comparison, When that comparison is shown, Then it compares the opt-out cohort, labelled as the baseline arm, against the brokered cohort, labelled as the other arm, for that command identity, and the report labels both arms rather than presenting a single unattributed number.
- Given a run fails with a timeout or a startup failure, When the load-failure tag is evaluated, Then the failure is tagged load-attributable only if the 1-minute load average (per F2) was over the admission threshold at or near the failure time; failures outside that condition are not tagged load-attributable.

### F9. Wrapup/status throughput stats against baseline

As a developer, I want wrapup and `status` to report heavy commands completed per hour, lease wait time, and load-attributable failures against the opt-out baseline, in one consistent unit, so I can see whether leasing is actually paying off.

- Given F3's per-command history and F1's recorded wait times, When wrapup runs at the end of a session, Then it reports that session's completions, busy hours, and load-attributable failures per F8's tag for identities that already qualify, together with total time spent waiting for leases. A busy hour is a clock-aligned wall-clock hour in which that command identity's own runs were running or in `waiting_lease`, counted separately per cohort, with a run that crosses an hour boundary counted in each hour it overlaps; "heavy commands completed per hour" is the one throughput unit used everywhere this is reported, aligned with Outcome 2.
- Given a command identity (F3's key: checkout plus the normalized configured command) with brokered-cohort and F8 opt-out-cohort samples over the retained sample window, When a "vs baseline" comparison is computed for that identity, Then it compares, between the opt-out cohort labelled as the baseline arm and the brokered cohort labelled as the other arm: median wall time (F3's command-sample wall time, excluding lease wait; lower is better), load-failure rate (tagged failures per F8 over all terminal runs of that identity in that cohort, including a tagged failure that wrote no F3 sizing sample; lower is better), and completions per busy hour (successful terminal runs over busy hours, using the same busy-hour definition as the session bullet above; higher is better). The aggregate "heavy commands completed per hour" reported in wrapup/`status` is `Σ completions / Σ busy hours`, summing each qualifying identity's own completions and busy hours once across identities that currently qualify.
- Given a command identity has fewer samples than F8's documented minimum in either cohort, When wrapup or `status` would report a "vs baseline" comparison for it, Then that comparison is omitted, with a stated reason, rather than shown as zero or misleadingly compared, and it is excluded from the retained-sample-window aggregate until both cohorts meet the minimum.
- Given F10's bypass counts, When wrapup/`status` report throughput, Then the bypass count, and the per-runtime `unobserved` gap, for the session is included alongside the leased-command stats.

### F10. Claude Code bypass hook and doc updates

As a maintainer, I want a Claude Code hook on workers and the controller plugin that recognizes this project's configured heavy commands and either denies with a pointer to F5 or grants/releases around the call, so unleased heavy Bash commands are caught where Claude Code can see them, and other runtimes report an honest gap instead of a false zero.

- Given a Bash call on a worker or the controller plugin matches a configured heavy command (`workflow.test_command` or `npm run test:quiet`, not an unconfigured example like bare `npm test`), When the hook observes it without a held lease, Then it either denies the call with a message pointing to F5's acquire tool, or grants a lease and releases it around the call, per the project's configured strategy; it returns immediately when the broker cannot admit, since hook timeouts are seconds, not a lease wait.
- Given Codex, OpenCode, and Grok runtimes, When a heavy command runs under them, Then bypass accounting reports an explicit `unobserved` coverage gap for that runtime, distinct from a zero bypass count, until a before-hook exists for it; closing that gap is a follow-up, not committed in this PRD.
- Given this hook changes the documented path for running tests, When this sub-feature ships, Then `.maestro/roles/reviewer.md` and `plugin/skills/feature-start/stages/f7-verify.md` are updated in the same slice to point at the hook/F5 path instead of instructing direct Bash test runs.

### F11. Shared broker setup documentation

As a maintainer, I want `docs/setup.md` to document the shared lease database's location, permissions, and the config override, so operators can find and configure it without reading the source.

- Given the shared lease database's location, permissions (`0700` dir, `0600` file), per-Unix-user scope, and format-version fail-closed behavior from F1, When `docs/setup.md` is updated, Then it documents all of these, plus how to set F2's machine-wide threshold override.
- Given a new machine running Maestro for the first time, When an operator reads `docs/setup.md`, Then they can find where the lease database will be created and how to override its admission threshold without reading the source.

## Out of scope

- **Lease nesting / child inheritance.** Dropped by user decision: a lease is released before the worker's `exec`, so nothing ever holds a lease while waiting on another (see F1); this supersedes the discovery notes' "child reuses parent's lease" decision.
- Remote or cloud execution of leased commands: the broker only coordinates host-side work on the local machine (concept non-goal).
- Reusing results across sessions running an identical suite on the same tree: valuable but separable; deferred. (A reused test log never leases or samples, per F1/F3, but this is distinct from cross-session result sharing, which remains out of scope.)
- Limiting how many agent or model sessions run: only heavy commands are brokered, never whole worker lifetimes.
- Priority tiers or fairness beyond "merge-queue first" with no aging in P1 (F4): starvation under sustained merge-queue traffic is an accepted, explicitly open risk, not solved here.
- Hard enforcement such as cgroups or killing over-budget jobs: leasing stays cooperative.
- Brokering or limiting non-Maestro processes: their load is observed through F2's probe only, never controlled.
- Dropping or raising the five-controller guidance: kept as policy this iteration; revisiting it is a later, data-gated follow-up once F9's throughput stats exist.
- A daemon process for the broker: F1's design is file-based (SQLite) with liveness checks, not a long-running service.
- Runtime parity for Codex/OpenCode/Grok bypass hooks: F10 reports an explicit `unobserved` gap for these runtimes in P1; building equivalent before-hook coverage for them is a follow-up.
- In-sandbox auto-wrap of arbitrary agent-run commands: F10 covers the host-visible Claude Code hook path only, not a general auto-wrap mechanism inside the runtime sandbox.

## Risks and open questions

- **Routine-work starvation under merge-queue priority (F4).** No aging or fairness bound is defined for P1; repeated merge-queue traffic may starve routine waiters indefinitely. Explicitly open, not resolved by this PRD.
- **Minimum sample count (F3/F8).** The exact minimum sample count before a "vs baseline" comparison is shown is left to design; too low a minimum risks a misleading throughput claim.
- **Load-failure predicate (F8).** The tag ties to the 1-minute load average's lag; a failure near the admission threshold's boundary at the moment of failure may be mis-tagged in either direction. The exact predicate (how close to "at or near the failure time" counts) is a design input.
- **SQLite WAL across a shared, multi-project file (F1).** That bundled SQLite builds in supported Node ≥24 versions can safely share one WAL file across unrelated checkouts, projects, and Maestro versions opening the same machine-wide database is an assumption, not independently tested here. The single-integer format version with fail-closed behavior limits but does not eliminate this risk.
- **Runtime bypass-hook parity (F10).** Codex and OpenCode report only an `unobserved` gap in P1; the actual bypass rate on those runtimes is unknown until a before-hook exists for each. Grok is a fourth runtime adapter with the same gap.
- **Five-controller guidance.** Kept as policy; still gated on F9's real throughput data for any future revisit.
