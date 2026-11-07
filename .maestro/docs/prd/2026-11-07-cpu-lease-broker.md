# CPU lease broker
**Status:** Draft

## Problem

Controllers and workers across several projects on one machine (maestro, sagaly-ex, leap) start test suites, builds, setup and prepare commands whenever they like. When those bursts overlap, reported load average reaches about 98 on a 24-core machine; jobs slow down, startup waits time out, tests fail, and agents retry (source claims from the approved concept, tied to issues #142, #160, #172, not independently re-measured here). The codebase confirms `withPrepare` runs setup/test/prepare commands on the host in the attempt's process group (`src/dispatch/launch.ts:298-304,344-348`), that these runs carry an enforced timeout (`src/dispatch/launch.ts:566-585`, `src/dispatch/wait.ts:44-65`), and that there is no load or memory probe, no per-command duration history, and no machine-wide coordination point today (`src/routing/probe.ts:4-10`; `src/dispatch/report.ts:30-36`). The only existing control is a manual five-controller-per-project guideline, which is not enforced in code and leaves the machine idle when load is actually low.

The question this PRD answers: can a cooperative, machine-wide lease broker reduce load-caused failures and increase completed heavy-work throughput, without introducing deadlock or excessive idling, while staying inside Maestro's no-native-module, no-daemon-required constraints.

## Who it serves

- **Developers running multiple Maestro sessions across projects** need machine-wide coordination so heavy commands take turns, and evidence that waiting for a lease is a net win rather than wasted latency.
- **Controllers and worker agents** need heavy commands (host-side test/setup/prepare dispatches, merge-queue integration runs) recognized consistently and leased automatically, plus an explicit tool to lease a heavy command they run themselves, and visibility into their wait position.
- **Merge-queue and QA operators** need integration runs and the QA runs they dispatch as children to proceed without deadlocking on nested leases, and need merge-unblocking work to move ahead of routine work.
- **Maintainers** need an implementation with no new runtime dependencies, no daemon requirement, and migrations/env-read boundaries that match `AGENTS.md`, plus enough data to later decide whether the five-controller guidance should change.

## Outcomes

1. Load-caused test failures (timeouts, startup-probe failures attributable to contention) trend toward zero for leased runs, measured by a failure-reason tag the broker can attribute to lease/load conditions, reported in wrapup and `status`.
2. More heavy commands (suites, setup, prepare, merge-queue integration) complete per hour than an unbrokered baseline for comparable work, reported as "N suites today, M% faster than per-command historical baseline," shown only once a command has enough historical samples (minimum sample count fixed in design, not in this PRD).
3. Lease wait time is visible everywhere a run's state is visible: `waiting_lease` appears in `status`/`wait` with queue position and elapsed wait, and `status` shows a machine-wide summary (current holders, queue, current load) without needing a separate command.
4. Unleased heavy commands run via Bash are counted, not blocked: the bypass count appears in wrapup/`status` statistics, giving a measurable bypass rate the team can act on later.
5. No regression in completion: a crashed or killed lease holder's lease is reclaimed and does not block other work; a QA run dispatched as a merge-queue child never deadlocks waiting on its own parent's lease.

The five-controller guidance is kept as policy for this iteration (see Out of scope); outcome 2's throughput data is the gate for revisiting it later, not something this PRD resolves.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Machine-wide lease store and holder-liveness expiry | Lease core | Developers running multiple sessions; controllers and worker agents | — | |
| F2 | Load/memory probe with auto threshold and config override | Lease core | Developers running multiple sessions; maintainers | F1 | |
| F3 | Per-command run timing history and median sizing | Lease core | Developers running multiple sessions; maintainers | F1 | |
| F4 | Broker integration for host-side test/setup/prepare and merge-queue integration, merge-queue-first priority | Broker integration | Controllers and worker agents; merge-queue and QA operators | F1, F2, F3 | |
| F5 | Child lease inheritance for `queue_child_of` QA runs | Broker integration | Merge-queue and QA operators | F1, F4 | |
| F6 | Explicit acquire/release MCP tools for agents | Agent surface | Controllers and worker agents | F1, F2, F3 | |
| F7 | `waiting_lease` run state in `status`/`wait`, machine-wide lease summary | Visibility | Developers running multiple sessions; controllers and worker agents | F1, F4, F6 | |
| F8 | Bypass hook for unleased heavy shell commands, plus reviewer/f7-verify doc updates | Visibility | Controllers and worker agents; maintainers | F1, F6 | |
| F9 | Wrapup/status throughput stats against per-command baseline | Visibility | Developers running multiple sessions; maintainers | F3, F7, F8 | |

### F1. Machine-wide lease store and holder-liveness expiry

As a developer running sessions across several projects, I want one shared, machine-wide lease store that survives any single worktree or checkout, so that every Maestro session on the machine coordinates through the same leases and a crashed holder's lease is reclaimed automatically.

- Given no shared lease store exists yet on the machine, When any Maestro process first needs to acquire or check a lease, Then a SQLite file under a shared machine-wide location (for example `~/.maestro/`) is created or opened via `node:sqlite`, with its own append-only migrations following the same id rules as `src/store/migrations.ts`.
- Given a lease row recording a holder's PID and host-boot identity, When a liveness check runs and that PID is not alive under the recorded boot identity, Then the lease is treated as expired and its capacity is released for other grants, with no daemon process required to perform the check.
- Given a lease held by a live process under the current boot identity, When a liveness check runs, Then the lease remains held and is not reclaimed.
- Given two Maestro processes on the same machine access the lease store concurrently, When they each attempt to acquire or release a lease at the same time, Then SQLite's locking leaves the store consistent and neither grants oversubscribed capacity nor loses a release.
- Given tests must never touch a real machine-wide file, When this store is tested, Then it is exercised through an injectable store path/dependency so tests use a temporary or fake location, not `~/.maestro/`.

### F2. Load/memory probe with auto threshold and config override

As a maintainer, I want an injectable machine load/memory probe with an automatic default threshold derived from core count and RAM, and a single machine-wide override, so that the broker's admission decisions are load-aware without hardcoding a threshold per machine.

- Given a machine with a detectable core count and total RAM, When no override is configured, Then the broker computes a default admission threshold such that a new grant is allowed only when current load plus the request's estimated capacity is at or below about `0.9 × cores`, and free memory covers the request's estimated memory need.
- Given a machine-wide configuration override is present, When the broker evaluates an admission decision, Then it uses the override's threshold instead of the computed default.
- Given the probe is read through an injectable boundary (consistent with the existing `Probe` abstraction in `src/routing/probe.ts`), When tests exercise admission logic, Then they substitute a fake probe and never read real host load/memory.
- Given the host platform cannot report load average or free memory, When the probe is queried, Then the broker falls back to a documented conservative behavior (design fixes the exact fallback) rather than granting unconditionally or crashing.
- Given only `src/config/` and `src/runner/` may read `process.env`, When the override is read, Then it is sourced through `env` passed into the broker, not a direct `process.env` read elsewhere.

### F3. Per-command run timing history and median sizing

As a maintainer, I want Maestro to retain per-command duration history and size new lease requests from the median of that command's recent runs, so that the broker asks for roughly the right capacity instead of a fixed guess.

- Given a host-side test/setup/prepare command or a dispatched run completes, When its duration is known, Then a new history record is stored keyed by a stable command identity (not just run id), durable enough to survive across worktrees, via an appended migration.
- Given a command identity has prior history, When a new lease request for that identity is sized, Then the request uses the median of recent completed runs for that identity (design fixes the window/recency rule).
- Given a command identity has no prior history, When its first lease request is sized, Then a documented default size is used (design fixes the default) rather than failing to size the request.
- Given this history is read-only input to sizing and reporting, When F9's throughput stats are computed, Then they read from the same history records rather than a separate store.

### F4. Broker integration for host-side test/setup/prepare and merge-queue integration, merge-queue-first priority

As a controller or merge-queue operator, I want host-side test/setup/prepare dispatches and merge-queue integration runs to acquire a lease automatically before running, with merge-queue work going first in the queue, so that heavy work is coordinated without any manual step and merge-unblocking work is not starved by routine work.

- Given a dispatch marked `test: true`, or a `setup:`/`prepare:` command (`src/dispatch/prepare.ts:13-47`), When it is about to run on the host, Then it acquires a lease sized per F3 and gated per F2 before `withPrepare` starts the command, and releases the lease when the command ends (success, failure, or timeout).
- Given a merge-queue integration run, When it requests a lease, Then it is placed ahead of routine (non-merge-queue) requests already waiting in the queue, and ahead of any routine request that arrives after it while it still waits.
- Given the broker cannot currently admit a request, When that request is a routine heavy command, Then the run enters a waiting state rather than starting under contention or failing outright.
- Given a lease-gated command finishes (including by timeout or crash), When its process ends, Then its lease is released or expires per F1 so capacity becomes available to the next queued request.
- Given this integration changes when and whether a host command starts, When it is tested, Then tests exercise it against a fake lease store/probe and never spawn a real heavy command to validate gating.

### F5. Child lease inheritance for `queue_child_of` QA runs

As a merge-queue operator, I want a QA run dispatched as a child of a merge-queue integration run to inherit or resize its parent's lease instead of queuing for a second one, so that a merge-queue run can never deadlock waiting on its own child.

- Given a merge-queue integration run holds a lease and dispatches a QA run tagged `queue_child_of` (`src/mcp/worker.ts:419-455`), When that QA run needs to run a leased heavy command, Then it reuses the parent's lease via explicit run linkage (not just the tag) rather than requesting a new one and queuing behind itself.
- Given the child's estimated need exceeds the parent's current lease size but current load/memory has room, When the child starts its leased command, Then the lease is resized upward to cover the child, atomically with respect to other admission decisions.
- Given the child's estimated need exceeds what current load/memory can admit, When the child requests the resize, Then the child waits for capacity rather than the broker granting an oversubscribed lease, and this wait cannot block the parent's own lease release path.
- Given the parent run concludes while the inherited lease is still referenced by a child, When the parent's lease would otherwise expire, Then the lease is not released out from under a still-running child; ownership transfers or the release is deferred until the child also concludes (design fixes the exact mechanism, but it must not deadlock or double-release).
- Given this is the risk the concept calls out explicitly, When this sub-feature is tested, Then tests cover at minimum: child needs less capacity, child needs more capacity with room, child needs more capacity without room, and parent concluding before its child.

### F6. Explicit acquire/release MCP tools for agents

As a controller or worker agent, I want explicit MCP tools to acquire and release a lease for a heavy command I am about to run myself, so that I can coordinate with the broker even when Maestro isn't the one invoking the command.

- Given an agent is about to run a heavy command itself (not a Maestro-dispatched test/setup/prepare), When it calls an acquire tool with a command identity, Then it receives a lease (immediately if admitted, or a waiting state with queue position if not) sized per F3 and gated per F2/F1.
- Given an agent holds a lease from this tool, When it calls the matching release tool, Then the lease is released immediately and its capacity becomes available to the next queued request.
- Given an agent holding a lease from this tool exits or crashes without releasing, When its liveness is next checked, Then F1's expiry reclaims the lease.
- Given these tools are registered like other MCP tools in `src/mcp/tools.ts`/`src/mcp/worker.ts`, When a run without the capability needed to use them calls them, Then server-side authorization matches the pattern used for other gated tools in this codebase.

### F7. `waiting_lease` run state in `status`/`wait`, machine-wide lease summary

As a developer or agent, I want a distinct `waiting_lease` state surfaced in `status` and `wait`, plus a machine-wide summary of current holders, queue and load, so that waiting for a lease is visible and never mistaken for a stuck run.

- Given a run is waiting on a lease per F4 or F6, When `status` reports that run, Then it shows state `waiting_lease` with its queue position and elapsed wait time, distinct from running, failed or timed-out states.
- Given a run is in `waiting_lease`, When `wait` is polled for that run (`src/dispatch/wait.ts`), Then `wait` keeps it pending and never reports it as stuck or timed out due to the lease wait alone.
- Given any call to `status` without a specific run filter, When the machine-wide summary is requested, Then it reports current lease holders, the current queue (with priority ordering per F4), and current load/memory as read through F2's probe.
- Given a run transitions out of `waiting_lease` (granted, or the underlying run concludes/is cancelled while waiting), When `status`/`wait` next report it, Then it reflects the new state and its total waited time is available for F9's statistics.

### F8. Bypass hook for unleased heavy shell commands, plus reviewer/f7-verify doc updates

As a maintainer, I want a hook or runtime equivalent that recognizes known heavy commands run directly in Bash, nudges the agent toward the lease tool or auto-wraps the command in a lease, and counts bypasses, so that coverage gaps are visible without hard-blocking agents.

- Given an agent runs a recognized heavy command (for example `npm test`) directly in Bash without holding a lease, When a PreToolUse-style hook or runtime equivalent observes it, Then it either wraps the command in a lease transparently or tells the agent to use F6's acquire tool first, per the design's chosen strategy for that command.
- Given a bypass hook nudges or wraps instead of blocking, When the command still proceeds without first going through the broker, Then the event is counted in bypass statistics surfaced by F9, regardless of which runtime (Claude Code, Codex, OpenCode) is in use.
- Given `.maestro/roles/reviewer.md:2` and `plugin/skills/feature-start/stages/f7-verify.md:11` currently instruct agents to run tests directly in Bash, When this sub-feature ships, Then that prose is updated to route through the lease tool or acknowledge the hook's auto-wrap, so the documented path and the bypass accounting agree.
- Given no hook support exists for a given runtime, When that runtime is used, Then its heavy commands are not silently uncounted; the gap is explicit in the bypass statistics (for example, reported separately from "no bypass observed").

### F9. Wrapup/status throughput stats against a per-command baseline

As a developer, I want wrapup and `status` to report suite throughput, time spent waiting for leases, and timeout/load failures, compared against a per-command historical baseline once enough samples exist, so that I can see whether leasing is actually paying off.

- Given F3's command-level history and F7's wait-time records, When wrapup runs at the end of a session, Then it reports counts of leased heavy commands run, total time spent waiting for leases, and timeout/load-attributable failures for that session.
- Given a command identity has fewer completed samples than the minimum sample count (fixed in design), When wrapup or `status` would report a "vs baseline" comparison for it, Then that comparison is omitted (not shown as zero or misleadingly compared) and the report says why.
- Given a command identity has at least the minimum sample count, When the comparison is shown, Then it reports median duration and failure count against the per-command historical baseline, consistent with outcome 2.
- Given F8's bypass counts, When wrapup/`status` report throughput, Then the bypass count for the session is included alongside the leased-command stats, so an incomplete picture is visible rather than implied complete.

## Out of scope

- Remote or cloud execution of leased commands: the broker only coordinates host-side work on the local machine (concept non-goal).
- Reusing results across sessions running an identical suite on the same tree: valuable but separable; deferred.
- Limiting how many agent or model sessions run: only heavy commands are brokered, never whole worker lifetimes.
- Priority tiers beyond "merge-queue first": no additional fairness/priority scheme in this iteration (flagged as an open question below).
- Hard enforcement such as cgroups or killing over-budget jobs: leasing stays cooperative.
- Brokering or limiting non-Maestro processes: their load is observed through F2's probe only, never controlled.
- Dropping or raising the five-controller guidance: kept as policy this iteration; revisiting it is a later, data-gated follow-up once F9's throughput stats exist.
- A daemon process for the broker: F1's design is file-based (SQLite) with liveness checks, not a long-running service.

## Risks and open questions

- **Nested-lease atomicity (F5).** Inheritance, resize, and deferred release across a parent/child pair must be atomic enough to avoid oversubscription and deadlock; this is the concept's top-named risk and needs careful design/HLD attention and tests before it ships.
- **Sizing conservatism vs. idling (F2/F3).** Too-conservative default sizing or threshold leaves the machine idle and slows work; too-loose sizing reintroduces contention. The auto threshold and median-sizing defaults should be revisited once F9 reports real data.
- **Bypass coverage per runtime (F8).** Hook support may differ across Claude Code, Codex, and OpenCode; a runtime with no hook support leaves a real, uncounted gap rather than a cosmetic one. Assumption: this PRD treats "reported as a gap" as sufficient for P1; closing the gap for every runtime is not committed here.
- **Baseline integrity and minimum sample count (F3/F9).** The exact minimum sample count, baseline window, and how to normalize failures/durations for "comparable work" are left to design; a too-low minimum risks a misleading "faster than baseline" claim.
- **Priority/fairness beyond merge-queue-first (F4).** No starvation policy is defined for routine work queued behind repeated merge-queue-first insertions; flagged as open per the discovery notes, not settled by this PRD.
- **SQLite availability and permissions at a shared machine-wide path (F1).** `node:sqlite` is built into Node ≥24 and avoids a new runtime dependency, but file permissions, retention, and safe concurrent access at a shared path (e.g. `~/.maestro/`) need design/HLD confirmation before implementation.
- **Five-controller guidance revisit.** This PRD keeps the guidance as policy; the decision to relax or drop it is explicitly deferred to a future, data-gated backlog item once F9 has run long enough to produce a real before/after comparison.
