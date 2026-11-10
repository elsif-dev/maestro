# Load/memory probe with auto threshold and config override
**Status:** Approved
**Feature:** F2 Load/memory probe with auto threshold and config override (#187)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c669c34ae83a437a3d10d6630522b948be7f
**User-visible:** yes — automatic admission and the environment override can change a detached dispatch from immediate grant to `waiting_lease`, or reject a request wider than the effective threshold.

Sign-off needs a throwaway checkout and `MAESTRO_HOME`, a configured host prefix such as `workflow.setup_command: sleep 120`, and the F1 `status`, `wait`, and `stop` surfaces. No test accounts, model CLI, external services, feature flags, or daemon are needed. Set `MAESTRO_LEASE_CAPACITY` in **every participating Maestro process**, including dispatchers and waiters, whenever exercising the override; unset it in every process to exercise the automatic threshold. Use a fake `HostProbe` with `load1=0`, ample memory, and override `1` to grant one width-1 prefix and queue a second. A real host with `load1>0` might queue even the first request under override `1`, so this is an automated sign-off fixture, not a guaranteed manual sequence. The numerical 24-core, 10-load examples, a guaranteed two-grant case, and low/unknown-memory branches likewise use fake probe readings. Manual smoke testing can inspect the unchanged F1 responses when the host has headroom. Reset by stopping runs and deleting the throwaway `MAESTRO_HOME`. Existing queued status fields remain F1's; F6 owns the machine-wide `status` load summary, and setup documentation is outside F2. The approved F2 UX is [ux.md](ux.md) at `f303d8d`.

## Decisions

### One injectable host probe reports load, available memory, and cores
Add `HostProbe` beside the existing routing `Probe` in `src/routing/probe.ts`: `load1(): number | null`, `freeMemBytes(): number | null`, and `cores(): number`. `realHostProbe` reads the first field of `/proc/loadavg` and `MemAvailable` from `/proc/meminfo` (KiB converted to bytes). If a Linux proc value is unavailable or malformed, fall back to `node:os` `loadavg()[0]` or `freemem()` when meaningful. `os.loadavg()` returning zeroes on Windows is not evidence of an idle host: return `null` there. Use `os.availableParallelism()` for cores. Reject non-finite, negative, or otherwise invalid readings as unknown at the probe boundary; cores must be finite and positive for a usable automatic threshold. A thrown probe call is unknown to admission, never a database failure.

Verified: `src/routing/probe.ts` already defines the injectable `Probe` interface for PATH and HTTP; it has no load or memory method. Architectural assumption: `MemAvailable` is the best available Linux headroom estimate and `freemem()` is a useful fallback on platforms that report it. Test the parser with missing, malformed, and valid proc input; fake the host probe for lease tests so no test reads the real machine.

Rejected: putting host reads directly in `src/lease/db.ts`, using `os.totalmem()` as free memory, or interpreting Windows zero load as idle. Those make tests host dependent or overstate headroom.

### The sole admission predicate uses the larger CPU signal
Add one pure `admits(...)` function in `src/lease/admission.ts`, called from `src/lease/db.ts` for both a new request and each promotion. Its inputs are a validated probe snapshot, effective threshold, the widths of live **granted** rows after reclaim, and the candidate `{ width, rssBytes }`. Compute `reserved = Σ granted.width`; grant iff `max(load1, reserved) + request.width <= threshold` and memory admits the request. Queued rows, including the candidate, do not enter `reserved`. A just-promoted row joins `reserved` before testing the next queued head. Keep F1's rule that a new request cannot bypass a queued head. All reads used for this decision and the grant row write occur inside the existing `BEGIN IMMEDIATE` transaction, after F1's liveness reclaim. The pure function does not read the host, env, or database.

The binding fixtures are: `load1=10`, `reserved=8`, `width=4`, `cores=24`, sufficient memory gives `max(10,8)+4=14 <= 21.6`, so grant; the same inputs with `reserved=18` give `22 > 21.6`, so deny. A CPU pass with `freeMemBytes < rssBytes` denies. Test those through fake-probe admission as well as the pure function, including a reclaimed holder and a queued row to prove the reservation boundary.

Rejected: `load1 + reserved + width`, which wrongly denies the first fixture, and `load1 + width`, which wrongly grants the second. Also rejected: a separate non-transactional check before insert, which could let two writers grant on the same reservation snapshot.

### An environment-only override replaces the automatic threshold
The effective threshold is `cfg.leaseCapacity` when set, otherwise `0.9 * cores`. F1 already parses `MAESTRO_LEASE_CAPACITY` as a positive integer into `leaseCapacity` in `src/config/load.ts`; keep that as the **single machine-wide override**. No `config.yml` key is added. Every process participating in the shared broker, including dispatchers and waiters, must receive the same env value; their separately loaded configs otherwise could make different decisions for the same queue. Pass the loaded value through the existing broker calls; `src/lease/` and the probe never read `process.env`. Use the effective threshold for F1's `lease wider than capacity` rejection, so a request that cannot fit an empty machine is not left at a queue head. The override replaces the core-derived number; it does not disable the load or memory checks.

Verified: `src/lease/gate.ts` and `src/lease/wait.ts` pass `ctx.cfg.leaseCapacity` into admission and polling. F1's architecture text said to delete this variable, but the chosen F2 direction retains it as the override. The code and this decision resolve that design seam without changing the approved PRD.

Rejected: a second lease-threshold variable, a YAML setting, and treating the override as a bypass of the probe. Multiple controls would make the machine-wide policy ambiguous.

### Unknown readings degrade conservatively and predictably
If load is unknown or its call throws, use `0` for the load term, so CPU admission reduces to `reserved + width <= threshold`. If free memory is unknown or its call throws, admit a positive-RSS request only when no other lease is granted. If `request.rssBytes <= 0`, pass the memory check defensively, since F1's current default is zero; the CPU check still applies. A known free-memory reading must cover a positive RSS estimate. Validate non-finite readings as unknown rather than allowing `NaN` into the inequality. A valid core count or a configured override is still needed to form a threshold; when cores cannot be trusted and no override exists, treat capacity as unknown and do not grant or reject on width. Queue the request so a later poll can grant after the probe recovers. A thrown core probe therefore cannot crash dispatch.

Unknown memory does not create a global mutex for zero-RSS F1 requests: those remain governed by CPU headroom. That is a temporary consequence of F1's zero RSS, not F2's sizing policy. F3 owns the default width/RSS pair and the sample lookup, and always supplies `rssBytes` on `AdmitRequest`.

Rejected: assuming infinite free memory, treating unknown load as unbounded CPU capacity, or crashing when a probe call fails. These would violate conservative fallback or availability.

### Probe-driven queueing reuses F1's user-facing state
CPU denial, known low memory, and unknown probe readings that cannot grant all leave the request in F1's `waiting_lease` state. Detached dispatch returns the existing `{ run_id, status: "waiting_lease", lease_position }` shape. `status <id>` retains F1's waiting fields, and `wait <id> --for <seconds>` keeps the run in `pending`; a later poll can promote it when readings permit. An unknown load reading can still grant under the reserved-width fallback, and an unknown memory reading can still grant when its conservative rule passes. A request wider than a known effective threshold retains F1's exact `lease wider than capacity` rejection. Add no CPU, memory, threshold, or probe-error field, and no new diagnostic text, to CLI or MCP responses. Cancellation, wait bounds, and terminal reporting stay F1's.

The approved UX wording for operator documentation is: “`load1` is a one-minute average, so it trails starts and releases. A newly granted lease counts at its full width immediately through reserved width, even before `load1` rises. After release, residual CPU use can remain in `load1` for roughly a minute and may keep requests queued. Several near-simultaneous grants can also arrive before `load1` catches up; this is an accepted limitation.” F11 owns the setup documentation; F2's implementation should not add a status field to convey this explanation.

Rejected: a memory-specific denial status, a probe failure error for a queued run, or raw probe readings in F2's status response. Those would break the approved F1 response shape and overlap F6's machine-wide summary.

### Keep F2 at the admission seam during parallel feature work
Replace F1's `LeaseDeps.fits` callback with a `HostProbe` dependency and the pure `admits` call. Adjust the production deps wiring in `gate.ts`, `wait.ts`, and `status.ts` where F1 currently constructs `LeaseDeps`; tests inject a fake `HostProbe`. Keep the queue ordering, priority comparisons, row schema, and SQL update structure in `promote()` intact. F4 owns grant priority and ordering in that function; F3 owns request sizing in `gate.ts`. F2 needs no project-store or lease-store migration.

Rejected: rewriting promotion order, changing request sizing, or adding a second admission path. Those changes cross F3/F4 ownership and increase merge conflict risk without serving F2.

## Reuse

- F1's machine-wide `node:sqlite` lease file, `BEGIN IMMEDIATE` transaction, busy retry, liveness reclaim, queue row, and `lease wider than capacity` terminal path.
- F1's `MAESTRO_LEASE_CAPACITY` parser and loaded `Config.leaseCapacity`; the env value is already passed to admission and polling.
- The existing `Probe` file as the location for a separate `HostProbe` interface; keep the existing PATH/HTTP methods intact.
- `test/lease/db.test.ts`'s fake holder identities and fake clock, and `test/helpers/project.ts` for higher-level wiring tests. Extend fixtures with fake host readings; do not use the real probe in lease tests.

## Interfaces

```ts
interface HostProbe {
  load1(): number | null;
  freeMemBytes(): number | null;
  cores(): number;
}

function realHostProbe(): HostProbe;

function admits(
  snapshot: { load1: number | null; freeMemBytes: number | null },
  threshold: number,
  granted: readonly { width: number }[],
  request: { width: number; rssBytes: number },
): boolean;
```

`LeaseDeps` carries `hostProbe: HostProbe` in place of `fits`. The broker resolves the threshold from `leaseCapacity ?? 0.9 * hostProbe.cores()`; probe calls are guarded and normalized before passing a snapshot to `admits`. If the threshold is unknown, the broker queues without calling the finite-threshold predicate; a valid override can still supply it. Keep `admit(..., cap)` and `poll(..., cap)` as the existing public database operations, with `cap` interpreted as the optional override. No CLI or MCP response field changes in F2. `MAESTRO_LEASE_CAPACITY` remains the only configuration interface, parsed in `src/config/` from injected `env`. `AdmitRequest.rssBytes` is always supplied: F3 owns the median peak RSS lookup and documented default pair, while F2 only tolerates F1's current non-positive RSS value.

Invariants: a granted row counts once and only after reclaim; a queued row never counts; the candidate never counts; every grant is evaluated under the same write transaction that persists it; memory does not bypass CPU; a request wider than the effective threshold is rejected before insert. F1's queue head remains strict. No migration or schema version change is required.

## Data flow

1. Config loading parses `MAESTRO_LEASE_CAPACITY` from injected env. Gate, waiter, and status dependency builders receive the real host probe in production or a fake in tests.
2. `admit` or `poll` opens F1's lease database and starts `BEGIN IMMEDIATE`; it reclaims dead rows using F1's holder identity rule.
3. At each grant decision, read validated probe values through `LeaseDeps.hostProbe`, calculate the effective threshold, and pass the granted rows plus the candidate to `admits`. Promote in existing queue order; append each grant to the reservation set before evaluating the next head. The new request is tested only after promotion and only when no queued head remains.
4. Write granted or queued state in that same transaction, then commit. A newly granted width affects the next admission immediately through `Σ reserved`, even before `load1` rises. A released row disappears immediately from reservations, while residual `load1` may remain elevated for roughly a minute. This lag is accepted and can temporarily cause excess queuing; a burst of near-simultaneous grants before `load1` catches up is also an accepted limitation of the PRD formula.
5. F6 may later reuse `HostProbe` for the machine-wide status summary; F2 does not add that summary.

## Failure handling

- A missing, malformed, non-finite, or thrown load reading becomes `null`; CPU then uses reserved width only. A missing, malformed, non-finite, or thrown memory reading becomes `null`; positive-RSS requests are admitted only with zero current grants. Neither failure crashes the lease transaction. Any request still denied by these fallbacks remains in F1's ordinary `waiting_lease` state without a new error field.
- If core count is unusable and no override exists, admission queues without a grant; a later poll retries the probe. A valid override supplies the finite threshold even if the core probe fails. This preserves the current wait/cancel behavior and never grants without a bound.
- A request wider than the effective threshold keeps F1's exact `lease wider than capacity` outcome and inserts no row. Low known memory or ordinary CPU pressure queues the request under F1's wait and cancellation policy; a later poll can promote it when readings permit.
- Database busy, open, and liveness failures retain F1's behavior. Probe failures must not be mistaken for database corruption or silently create an unconditional grant.

## Risks

- `load1` is a one-minute average, so it lags both starts and releases. The `max` formula prevents double counting reservations, but it cannot perfectly track instantaneous CPU or non-Maestro work. The accepted lag is visible in the predicate tests and should be described in F11's operational documentation.
- Memory readings can lag a newly granted process's actual RSS, and the PRD checks each request against current free memory rather than subtracting all reserved RSS. Several promotions in one transaction may therefore each pass against similar free memory. F3's sizing history improves estimates but does not remove this measurement lag.
- A host with no trustworthy core count and no override cannot calculate the automatic threshold. Requests can remain queued until the probe recovers or F1's wait policy ends them; test this path. An operator can set `MAESTRO_LEASE_CAPACITY` while restoring probe support.
- F3 may change the F1 zero-RSS default concurrently, and F4 changes promotion ordering. Keep the shared edits confined to `LeaseDeps` wiring and predicate call sites, then rerun the full lease suite after integration.
