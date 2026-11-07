# CPU lease broker — PRD discovery notes

Source: approved `maestro:idea` concept, `.maestro/runs/ideas/2026-11-07-cpu-lease-broker.md`; discovery interview decisions supplied in the brief. Codebase observations below were checked against repository `e2f859e`.

## Concept (from maestro:idea)
**Pitch:** Before running a test suite, build or install, each Maestro session takes a lease from one machine-wide broker. The broker hands out leases according to actual load, so these heavy jobs take turns instead of crowding each other out, and overall work finishes sooner.

### Problem
Many controllers and workers across several projects (maestro, sagaly-ex, leap) start test suites, builds and installs whenever they like. When those bursts overlap, the load average reaches about 98 on a 24-core machine. Each job slows down, startup waits run out, tests fail on timeouts, and agents retry. That adds work, and total throughput falls. #142, #160 and #172 all came from this contention. The only control today is a manual limit of 5 controllers per project, which leaves the machine idle when it isn't needed.

### Who it's for
Developers who run many Maestro sessions at once on a single machine, and the agents in those sessions, whatever the runtime.

### The idea
- **One broker per machine:** a single broker serves every Maestro project on the machine.
- **Which jobs take a lease:** heavy commands that Maestro itself runs, namely `test: true` dispatches, `setup:` and `prepare:` commands, and merge-queue integration runs. An agent can also ask for a lease explicitly through a tool or skill before running a heavy command of its own. Model calls and editing never need a lease.
- **Load-aware granting:** the broker grants a lease only when current CPU load and memory leave room for the job. How much room a job needs is learned from that command's past runs. For example, the full suite asks for about 8 cores and a single-file test for about 1.
- **Merge queue first:** jobs that unblock merges, such as merge-queue integration and a PR's final QA run, move ahead of routine runs in the queue.
- **Waiting instead of failing:** a job waits for its lease rather than starting under contention. A lease expires if its holder dies, so a crashed session cannot hold it forever.

### What makes it remarkable
It proves the gain with numbers. Wrapup, and a status call, report figures such as "14 suites today, 0 timeouts caused by load, 23 minutes total waiting for leases, 31% faster than unbrokered". This shows the user that waiting for a lease pays off.

### Smallest valuable version
- A machine-wide broker gives leases to `test: true` dispatches and merge-queue integration runs.
- Leases are granted against a load threshold, with each request sized from the median of that command's recent runs.
- Merge-queue jobs go first.
- Leases expire when their holder dies.
- An explicit acquire and release tool lets agents lease their own heavy commands.
- Wrapup reports suite runs, time spent waiting for leases, and timeout failures caused by load.

### Outcomes
- Load-related test failures (timeouts, startup probes) go to roughly zero.
- More suites finish per hour than in an unbrokered day with similar work.
- The manual 5-controller limit can be relaxed or dropped.

### Not doing
- Sending jobs to another machine or a cloud runner.
- Reusing results across sessions when two sessions run the same suite on the same tree. Possible later.
- Limiting how many agent or model sessions run. Only heavy commands are brokered.
- Priority tiers beyond "merge queue first".
- Hard enforcement such as cgroups or killing over-budget jobs. Leasing is cooperative.
- Non-Maestro processes. Only reading their load counts.

### Directions considered
- Ticket counter (fixed slots, first come first served): simpler but blind to actual load. The user chose load-aware granting.
- Shared results (reuse an identical suite run): valuable but separable. Deferred.
- Off-machine runners: too large a scope for the first version.
- Leasing every worker run for its whole lifetime: brokers the wrong thing, since model time isn't CPU-heavy.
- Per-project brokers: projects compete for the same cores, so the broker has to cover the whole machine.

### Risks
1. **Lost throughput:** if leases are sized too conservatively, the machine sits idle and work slows down.
2. **Leaked leases and deadlock:** crashed holders, or a job that holds a lease while waiting on another leased job (for example, a QA run inside a merge-queue run), could block everyone. Expiry and lease nesting rules must be watertight.
3. **Bypass:** agents running `npm test` directly in Bash skip the broker. Coverage depends on routing heavy commands through Maestro or the explicit lease tool.

### Settled vs. open for P1
**Settled:** Faster throughput is the goal. Only heavy commands are brokered, not agent sessions. There is one broker per machine across all projects. Leases are load-aware and sized from past runs. Merge-queue work goes first. Leases are cooperative, not enforced. Throughput numbers in wrapup are the headline feature.
**Open:**
- Where the broker lives: the serve daemon, a shared SQLite file, or a lock directory.
- How the load threshold is set and tuned.
- How a nested lease is handled when a QA run happens inside a merge-queue run.
- How "faster than unbrokered" is measured honestly, against what baseline.
- Whether to nudge or block agents that run `npm test` in Bash without a lease.
- What happens to the 5-controller limit.
- How waiting is shown in `status` and `wait`.

## Decisions (discover interview)

These are user decisions from the discovery interview, not measurements from production.

- **Broker home:** One shared, machine-wide SQLite file (for example under `~/.maestro/`) stores lease rows, including holder PID and host-boot identity. No daemon is required. Expiry depends on checking holder liveness.
- **Load threshold:** Derive an automatic default from core count and RAM. Grant when load plus requested capacity is at or below about `0.9 × cores` and free memory covers the request. Provide one machine-wide configuration override. Wrapup statistics should show whether tuning appears necessary.
- **Nesting:** A child run, such as QA dispatched by a merge-queue integration run, inherits/reuses its parent's lease through environment or run linkage and does not queue a second time. Resize the lease upward to the child's need when capacity permits. The design must not deadlock.
- **“Faster than unbrokered”:** Compare against a per-command historical baseline using durations and timeout/load failures from pre-broker run history or a short opt-out window. Report median duration and failure counts; show a “vs baseline” comparison only after enough samples exist. The minimum sample count remains unspecified.
- **Bypass:** A PreToolUse-style hook or runtime equivalent recognizes known heavy commands (for example `npm test`) and either wraps them in a lease or tells the agent to use the lease tool. Count bypasses in statistics; do not hard-block commands.
- **Five-controller limit:** Keep the current guidance for now and revisit with data. Removing it can be a later backlog item gated on statistics.
- **Visibility:** Add a distinct `waiting_lease` run state with queue position and elapsed wait. `wait` keeps these runs pending and never reports them as stuck. `status` includes a machine-wide lease summary: holders, queue, and current load.

## Problem

**Problem statement:** Concurrent CPU- and memory-heavy commands launched by Maestro sessions on one machine can contend for shared resources, extending command duration and increasing timeout or load-related failures and retries. Maestro currently has no machine-wide coordination point for these commands, and its run records do not retain per-command durations. The operational question is whether cooperative resource scheduling can improve completed heavy-work throughput without excessive idle capacity or new deadlocks.

The approved concept reports load average near 98 on a 24-core machine, slower jobs, startup waits timing out, test failures and retries, and issues #142, #160 and #172. These are **source claims from the concept**, not independently measured here; issue bodies and run telemetry were not supplied. The code confirms preparation/test commands run on the host in the attempt process group, but does not itself establish the reported frequency or causal attribution (see Codebase facts).

## Users and needs

- **Developers running multiple Maestro sessions across projects:** need machine-wide coordination, a clear account of waiting and proof that waiting improves total work completion. They may dispute additional queue latency when the machine has spare capacity.
- **Controllers and worker agents:** need heavy commands recognized consistently across runtimes, safe waits, explicit lease acquisition when they run a command themselves, and visibility into position/elapsed wait. Agents may bypass the broker by running shell commands directly.
- **Merge-queue and QA operators:** need integration and final QA work to proceed without nested lease deadlock, and need high-priority merge-unblocking work to avoid being trapped behind routine work. The supplied decision settles nesting but does not restate priority policy; “merge queue first” remains from the approved concept.
- **Maintainers:** need a dependency-free implementation compatible with current storage/runtime boundaries, plus evidence to decide whether the five-controller guidance can change.

## Outcomes and scope

**Intended outcomes (hypotheses to validate):** reduce load-attributable timeouts and retries; increase heavy commands completed per hour under comparable work; make queue delay and broker bypass visible; establish enough baseline data to decide whether thresholds and controller guidance need tuning.

**Discovery recommendation:** proceed to technical design for a cooperative, machine-wide broker with explicit run visibility and command-level telemetry. The concept and decisions justify investigating this approach, but they do not yet prove a throughput gain or an acceptable threshold. Keep the five-controller guidance until comparative data supports a change.

**In scope for the next design:** machine-wide lease storage and liveness; automatic and explicit leasing for host-side test/setup/prepare and merge-queue work; child lease inheritance/resizing; queue visibility; command-level timing/failure records; bypass accounting; baseline sufficiency rules; machine-wide load/memory probe and configuration override; wrapup/status reporting.

**Non-goals:** remote/cloud execution; result sharing; leasing model calls, edits, or whole worker lifetimes; hard enforcement, killing, or cgroups; broker control of non-Maestro processes (their load is observed only); dropping the five-controller guidance in this iteration.

## Evidence and alternatives

| Option | Evidence and trade-off | Discovery assessment |
|---|---|---|
| Machine-wide load-aware cooperative leases | Approved concept selects this because projects share one machine. User decisions specify local SQLite, adaptive capacity, nesting, visibility and measurements. New command history and load/memory probes are required. | Recommended for design; validate actual benefit and tuning before claiming success. |
| Fixed-slot ticket counter | Concept says it is simpler but blind to actual load; explicitly not selected. It may be easier to reason about, but slot equivalence across commands is an untested assumption. | Retain as a fallback if load/memory estimates prove unreliable. |
| Shared-result reuse | Concept identifies duplicate suite reuse as valuable but separate. It cannot coordinate distinct commands and is outside the current scope. | Defer; evaluate after contention evidence. |
| Off-machine runners | Concept characterizes this as too large for the first version and it introduces a different execution environment. | Out of scope. |
| Lease every worker for its whole lifetime | Concept argues model time is not CPU-heavy, so this would reserve capacity for the wrong interval. | Reject for this problem. |
| Per-project brokers | Concept notes that projects compete for the same cores, so isolated brokers would not arbitrate the shared resource. | Reject; machine-wide scope is required. |

## Assumptions to test and open questions

- **Capacity model:** load average plus requested capacity is a useful CPU admission signal across supported platforms; free-memory measurement is available and comparable. Determine probe semantics and behavior when a probe is unavailable.
- **Sizing:** automatic initial request estimates are safe enough before per-command samples accrue. The formula and warm-up/default sizing for unknown commands remain design questions.
- **Lease liveness:** PID plus host-boot identity can distinguish a live holder from PID reuse/reboot, and checks behave safely around races. Define heartbeat/renewal and crash recovery details.
- **Nesting:** inheritance and resize are atomic enough to avoid oversubscription and deadlock, including multiple child commands and a child needing more capacity than available. Specify the child wait behavior.
- **Fairness:** “merge queue first” and any priority/fairness rules need a precise starvation policy; the interview decision list does not settle it.
- **Baseline integrity:** define opt-out duration, command identity, baseline window, minimum sample count, and how to normalize failures/durations for comparable work. Distinguish correlation from broker-caused improvement.
- **Coverage:** identify runtime-specific hooks/tooling that can observe direct heavy shell commands without blocking them. Define what a bypass means when the agent is merely advised and still proceeds.
- **Storage:** establish SQLite availability/locking behavior and safe file permissions on the target machine under the no-native-module constraint; decide retention and concurrent access behavior.
- **Reporting:** clarify whether “current load” includes platform load average, memory availability, or both, and how queue positions change on priority insertion.
- **Decision threshold:** specify what observed improvement and sample volume would justify changing defaults or revisiting the controller limit.

## Codebase facts (explorer, e2f859e)

- **Existing state scope:** `maestro serve` is a per-worktree docs server, with records under the main checkout's `.maestro/runs/serve` (`src/serve/lifecycle.ts:20-25,229-250`). The run database is per main checkout at `<main>/.maestro/maestro.db` (`src/cli/main.ts:363-368,946`). There is no machine-wide state directory in the examined implementation. This supports the decision to design a separate shared home; it does not verify SQLite suitability for that location.
- **Heavy host commands and timeouts:** `withPrepare` wraps setup, test and role prepare commands before the worker starts, running them on the host in the attempt process group (`src/dispatch/launch.ts:298-304,344-348,566-585`; `src/dispatch/prepare.ts:13-47`). A completed test log is reusable for a fallback attempt when the tree and HEAD match (`src/dispatch/prepare.ts:58-65`; launch reuse path at `src/dispatch/launch.ts:298-304`). Run timeout is stored as `timeout_s`/`deadline_at` and enforced during wait (`src/dispatch/launch.ts:566-585`; `src/dispatch/wait.ts:44-65`). The queue driver dispatches its run with a 120-minute timeout (`src/queue/driver.ts:321-325`).
- **Nesting today:** the queue worker dispatches QA/reviewer children and tags them `queue_child_of` (`src/mcp/worker.ts:419-455`). `parent_run_id` is currently used only for resume linkage; ordinary queue-child relationships use a tag, not general parent linkage (`src/mcp/worker.ts:99,419-455`; run schema/use should be confirmed in implementation planning).
- **Resource probes and clock:** there is no load or memory probe. `Probe` checks PATH and HTTP (`src/routing/probe.ts:4-10`). The `Clock` abstraction is in `src/session/deps.ts` (dependency type and construction). A new machine resource probe needs an injectable boundary consistent with existing testability.
- **Reports and tool surfaces:** `buildReport` carries run-level `duration_s` (`src/dispatch/report.ts:30-36,160-180`); it does not provide per-command history. `status` reports stored/live run status (`src/dispatch/status.ts:33-66`). The wrapup summary is built in `src/session/summary.ts:28-49`. General MCP tools are registered in `src/mcp/tools.ts`; queue-worker tools are registered in `src/mcp/worker.ts:387-455`.
- **Command history gap:** no per-command duration history was found. Run-level `duration_s` is the only persisted timing available in the report, so lease sizing and command-level baseline comparisons need new records.
- **Controller limit:** the five-controller limit appears as guidance, not an enforced code limit (concept statement; no enforcement was found in the examined implementation). Keep it as a policy until evidence supports revision.
- **Direct test instructions:** prose directs agents to run tests directly in Bash in `.maestro/roles/reviewer.md:2` and `plugin/skills/feature-start/stages/f7-verify.md:11`. The latter is in tension with bypass accounting: the eventual design should update instructions or provide a runtime equivalent that handles these paths.
- **Repository constraints:** runtime dependencies are limited to `yaml`, `zod` and `@modelcontextprotocol/server`; no native modules. Only `src/config/` and `src/runner/` may read `process.env` (with the documented OpenCode plugin exception). Migrations are append-only; tests must not call a real model CLI or cmux. Source: `AGENTS.md` in the repository root.

## Checklist

- [x] **Problem:** defined contention as a machine-wide coordination gap; separated concept source claims from independently checked facts.
- [x] **Users:** identified developers, controllers/agents, queue/QA operators and maintainers, including their needs and disputes.
- [x] **Outcomes:** stated intended measurable outcomes as hypotheses, not established results.
- [x] **Evidence:** linked code observations to source locations; identified the concept claims and absent telemetry as limits.
- [x] **Alternatives:** compared load-aware broker, fixed slots, result reuse, remote runners, whole-worker leases and per-project brokers.
- [x] **Constraints:** runtime dependencies only `yaml`/`zod`/MCP server; no native modules; environment reads limited to `src/config/` and `src/runner/` (plus documented OpenCode plugin exception); append-only migrations; tests never call real CLIs or cmux. Source: `AGENTS.md`.
- [x] **Non-goals and risks:** recorded out-of-scope areas and unresolved sizing, liveness, deadlock, fairness, bypass, baseline and storage risks.
- [x] **Open questions:** marked assumptions requiring technical design or empirical validation.
