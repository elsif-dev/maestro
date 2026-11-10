# Load/memory probe build plan

**Status:** Approved
**Feature:** F2 Load/memory probe with auto threshold and config override (#187)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66
**Architecture:** .maestro/docs/features/cpu-lease-broker/F2-load-memory-probe-with-auto-threshold/architecture.md@c794603
**UX:** .maestro/docs/features/cpu-lease-broker/F2-load-memory-probe-with-auto-threshold/ux.md@f303d8d
**QA plan:** .maestro/docs/features/cpu-lease-broker/F2-load-memory-probe-with-auto-threshold/qa-plan.md@2e38719

## Global constraints

- Work test first. Task 1 writes a failing test for every automated scenario S1–S18, S22, and S24 before production code changes. Later tasks make those tests pass by fixing the implementation. Leave the new assertions as Task 1 wrote them. Preserve the approved PRD, architecture, UX copy, and QA contracts. Approved strings are quoted in the tasks below; copy them exactly, including `lease wider than capacity` and the F1 dispatch and status keys.
- Follow AGENTS.md. Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties). Relative imports end in `.ts`. No new runtime or dev dependencies. `process.env` is read only in `src/config/` and `src/runner/` (and the existing out-of-process OpenCode entry point). Everything else receives `env`, a clock, and any probe as arguments. `src/lease/` and the host probe take those arguments and never read `process.env`. `src/routing/probe.ts` keeps the existing PATH and HTTP `Probe`; `HostProbe` is a separate export in that file.
- No migrations. Do not edit `src/store/migrations.ts` or the lease-database schema. F2 adds no column, no `user_version` change, and no sample storage.
- F3 (#188) and F4 (#189) are editing the lease code in parallel. In `src/lease/db.ts`, change only the `fits` call sites: the `LeaseDeps` field, the `fits` call in `promote`, and the width check plus `fits` call in `admit`. Do not reorder `promote`, do not change its `UPDATE` SQL, and do not change queue ordering (`priority DESC, enqueued_at ASC, id ASC`). Do not edit `src/lease/size.ts`. Gate keeps passing `DEFAULT_LEASE_RSS_BYTES` and `ctx.cfg.leaseCapacity`. F3 owns request sizing. F4 owns grant priority.
- `MAESTRO_LEASE_CAPACITY` stays the single machine-wide override. F1 already parses it in `src/config/home.ts` into `Config.leaseCapacity`. Do not add a YAML key, a second variable, or a probe bypass. The effective threshold is `leaseCapacity` when set, otherwise `0.9 * cores`. The override replaces only that core-derived number.
- Tests never touch the real `~/.maestro`, a real model CLI, a real cmux or herdr session, or the real host load and memory. No lease or admission test reads `os.loadavg`, `os.freemem`, `os.totalmem`, `/proc/loadavg`, or `/proc/meminfo`. Inject a fake `HostProbe` (or a plain snapshot) and, for parser tests, an injected proc reader. Use `makeProject`, the fake clock, and `noneMux` or `inertMux`. Each implementing task runs `npm run test:file -- <files>` (never bare `node --test`) and reads the result. A task that changes `src/` also runs `npm run typecheck`. `npm run typecheck` includes `src/**/*.ts` only.
- The full suite is red after Task 1 by design: every new `F2 S<n>` test fails until the later task that covers it, except the config half of S7, which F1 already implements and which may pass as soon as it is written. Do not break the parser to make that half red. Each later task's gate is its own covered scenarios, plus the previously green tests, via `npm run test:file` on the test files that task turns green. Those files introduce no new failures outside the F2 scenarios a later task still owns. `npm run test:quiet` is green after Task 4, the last code task, and before Task 5 starts.
- F2 does not edit `docs/` or `docs/setup.md`. PRD F11 owns `docs/setup.md`: the lease database location, `0700`/`0600` permissions, per-user scope, format-version failure, and how to set this feature's machine-wide override. F9 owns wrapup and `status` throughput stats, not admission text. The current "Host-side command leases" section has neither the `load1` lag nor `MAESTRO_LEASE_CAPACITY`. Leave both for F11. S19 is manual. Its procedure is to read the already approved UX flow "Explain load1 lag" and the architecture decision "Probe-driven queueing". Those documents already state the three lag facts and the no-new-field rule: a newly granted lease counts at once through reserved width, residual CPU stays in `load1` for roughly a minute after release, and several near-simultaneous grants before `load1` catches up are an accepted limitation. There is no tech-writer task and no new status, CPU, memory, threshold, or probe-error field.
- The QA plan's manual setup command is an inline `node -e` script that creates `/tmp/maestro-f2-signoff`. Task 5 commits that setup as an idempotent script. Do not create `.maestro/signoff/*.local.json`, and do not write a password, token, or login. S20, S21, and S23 use `Login: none`.
- `Tier: pool` means omit a tier override so routing balances runtimes. Tasks in one wave are independent and have disjoint Files lists. The controller reviews each diff with the reviewer role before commit. Name every new F2 test `F2 S<n> …` so it does not collide with F1 tests or with `test/routing/probe.test.ts`'s existing `S14:` title.

## Waves

Wave 1 is Task 1 alone. Wave 2 builds the proc parser and the pure admission decision in parallel; `admits` takes a plain snapshot and does not import `src/routing/probe.ts`, so the two files are independent. Wave 3 replaces `fits` at the lease call sites and points every production and remaining test constructor at a probe. Wave 4 is the manual sign-off setup, after the suite is green. S19 has no implementation task: the approved feature docs are the text QA reads, and `docs/setup.md` belongs to F11. Dependencies, rather than the wave number alone, determine readiness.

### Task 1. Write failing automated scenario tests

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/admission.test.ts, test/lease/db.test.ts, test/routing/probe.test.ts, test/config/load.test.ts, test/dispatch/lease.test.ts, test/dispatch/lease-wait.test.ts, test/dispatch/stop.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S22, S24

Write one failing `test()` per automated scenario, titled `F2 S<n> <short name>`, in the file the QA plan names. Where the QA plan names two files, write both tests. Use `makeProject`, `fakeClock`, `noneMux` or `inertMux`, and an injected probe. Do not open the developer's real home, and do not spawn a model CLI or a mux. Do not change production code to make the tests pass. A missing module, a failing assertion, or an unimplemented export is the expected result.

Do not add a static import of a new export to an existing test file. A missing named export fails the whole file, including its F1 tests. In `test/routing/probe.test.ts`, dynamic-import `realHostProbe` inside each new test. In `test/lease/db.test.ts` and the dispatch files, call the existing `admit`, `poll`, `dispatch`, `status`, `wait`, and `stop`. Put the pure cases in the new `test/lease/admission.test.ts`, which may static-import `src/lease/admission.ts`. That new file is expected to fail to load until Task 3.

On every `LeaseDeps` helper in the files this task edits, keep the existing `fits` callback and add a fake probe so Task 4 can stop reading `fits` without editing these assertions:

```ts
hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 }
```

`0.9 * 24` is `21.6` on this runtime, so F1's unset-cap width-1 grants still grant and a second width-1 under cap `1` still queues. In the F1 S8 test in `test/lease/db.test.ts`, keep the custom `fits` and set that object's `load1` to `() => 2`. After `fits` is removed, cap `3` then grants the width-1 holder (`max(2, 0) + 1 = 3 <= 3`), queues the width-2 head (`max(2, 1) + 2 = 4 > 3`), leaves the following width-1 queued because the head blocks, and rejects width `4`. Do not change that test's assertions.

Run `npm run test:file --` with every file listed here, record the failure against each scenario id, and give the controller that inventory. Existing F1 tests in those files stay green.

**Execution:** Task 1 stays the only wave-1 plan task. The controller may dispatch these file-disjoint sub-briefs in parallel, then combine the failure inventory. Sub-briefs do not edit each other's files.

- **1a — pure admission:** `test/lease/admission.test.ts`. Cover S1, S2, S3, S6, S7, S9, S10, S11, S12, S13, S14, and S24. Call `admits` for the boolean predicate and `admissionChoice` for grant, queue, and reject. S1 expects grant for `load1=10`, reserved widths summing to `8`, width `4`, threshold `0.9 * 24`, and ample memory (`max(10, 8) + 4 = 14 <= 21.6`). The sum `10 + 8 + 4 = 22` would deny; the test fails if the predicate adds load and reserved. S2 expects deny for the same inputs with reserved `18` (`max(10, 18) + 4 = 22 > 21.6`) even though `load1 + width = 14` would grant. S3 expects deny when CPU passes and known `freeMemBytes` is below positive `rssBytes`, and grant when free memory equals that RSS. S6 expects `admissionChoice` to grant the 10/8/4 snapshot under override `24` with `cores` `2`, to return `reject` for the same snapshot with no override (threshold `0.9 * 2 = 1.8`, and `4 > 1.8`), and to return `queue` under override `24` when memory is below RSS or `max(load1, reserved) + width > 24`. S7 sets `process.env.MAESTRO_LEASE_CAPACITY` to a different number and asserts the result follows the threshold argument. S9 expects a null load and a thrown load to count as `0`, so reserved width still queues a request when it alone exhausts the threshold. S10 expects null memory to grant a positive-RSS request only when `granted` is empty, and to queue when any granted row exists; a zero-RSS request ignores unknown memory. S11 expects `rssBytes <= 0` to pass memory when free memory is `0` or null, and still queue when the CPU inequality fails. S12 expects `admissionChoice` to return `queue`, not `reject` or `grant`, when cores are non-finite, `0`, negative, or thrown and no override is passed, and to grant under a valid override with those same cores. S13 feeds a fake probe that returns `NaN`, `Infinity`, `-Infinity`, and a finite negative from `load1`, `freeMemBytes`, and `cores`, one bad reading at a time and once with all three methods bad together. `readSnapshot` maps each of those load and memory readings to `null` and those core readings to `null`. `admissionChoice` does not throw. Unknown load counts as `0`. Unknown memory follows the S10 rule. Unknown cores with no override return `queue`, not `reject`. A numeric override still grants when load is idle and memory is ample. S14 passes a plain fake snapshot and does not call `node:os` or read `/proc`. S24 expects override `1` to queue when free memory is below a positive RSS, and to grant that same override only when `load1` is `0`, `granted` is empty, and free memory covers the RSS.
- **1b — lease transactions:** `test/lease/db.test.ts`. Cover S1, S2, S3, S4, S5, S6, S8, S12, S13, and S14. Drive `admit` in one transaction with the fake probe on `LeaseDeps`. S1 grants and S2 queues for the same binding fixtures as 1a, with no override and `cores` `24`. S3 queues when memory is below RSS and grants when memory equals RSS, and the denied case leaves no granted row. S4 inserts a dead width-8 granted holder, a live width-4 holder, and a queued width-4 row, then admits a width-4 candidate at `load1=0` and override `10`. The dead row is gone, the queued row is `granted` (`max(0, 4) + 4 = 8 <= 10`), and the candidate is `queued` (`max(0, 8) + 4 = 12 > 10`). Counting the dead width would have left the queued row queued. S5 admits under a head that does not fit and asserts the candidate is queued, not granted; a second fixture promotes the first queued row and leaves the next queued because the just-promoted width now counts. S6 passes override `24` through `admit`'s existing `cap` argument and grants the 10/8/4 request. S8 asserts override `1` rejects width `2`, and `cores` `1` with `cap` undefined rejects width `1`, both with `{ ok: "rejected", reason: "lease wider than capacity" }` and no inserted row. S12 with unusable cores and no override inserts a queued row and does not reject; the same cores with an override grant. S13 throws from `load1`, `freeMemBytes`, and `cores`, and also returns `NaN`, `Infinity`, `-Infinity`, and a finite negative from each of those methods. `admit` finishes the transaction instead of throwing. With `NaN` cores and no override the row is queued, not rejected. With a thrown or `NaN` load, `cores` 24, and ample memory, a width-1 request grants (`0 + 1 <= 21.6`). S14's transaction fixtures all pass `hostProbe` and do not read the real machine.
- **1c — parser:** `test/routing/probe.test.ts`. Cover S15, S16, S17, and S18. Dynamic-import `realHostProbe`. Pass an injected reader and injected `loadavg`, `freemem`, `availableParallelism`, and `platform`. S15 parses a valid loadavg first field and `MemAvailable` KiB times `1024`, and returns the injected parallelism from `cores()`. S16 uses a missing reader (`null`) and accepts a finite non-negative `loadavg()[0]` or `freemem()`, including `0` on a non-Windows platform, and returns null when the fallback is non-finite or negative. S17 uses readable but empty, non-numeric, non-finite, or negative proc text and expects `null`, not `0` and not the os fallback. S18 injects platform `win32`, a missing loadavg file, and `loadavg` returning `[0, 0, 0]`, and expects `null`. Leave the existing PATH and HTTP tests in this file unchanged.
- **1d — config, dispatch, wait, and stop:** `test/config/load.test.ts`, `test/dispatch/lease.test.ts`, `test/dispatch/lease-wait.test.ts`, `test/dispatch/stop.test.ts`. Cover S7, S8, S13, S22, and S24. S7 in the config file expects `ConfigError` for `0`, `-1`, and `1.5`, with the message `MAESTRO_LEASE_CAPACITY must be a positive integer; got "0"` when the raw value is `0`, CLI exit 2, and no `leases.db`. F1 already implements this parser, so this test may pass immediately. Leave the F1 S9 tests in place. S8 in `test/dispatch/lease.test.ts` dispatches with no override and a fake probe whose `cores()` is `1`, and expects the run to conclude `error` with result `lease wider than capacity`, no lease row, and no waiter spawn. S13 in that file throws from the fake probe, and also returns `NaN` from `load1`, `freeMemBytes`, and `cores`. Dispatch returns an F1 object rather than throwing, with no probe-error field. `NaN` cores and no override queue the run; they do not conclude `lease wider than capacity`. S22 uses override `1` and a fake probe with `load1=0` and ample memory: dispatch A grants, dispatch B returns `{ run_id, status: "waiting_lease", lease_position: 1 }` and no CPU, memory, threshold, or probe field. `test/dispatch/lease-wait.test.ts` asserts status still has F1's `waiting_lease`, `lease_wait_s`, and 1-based position, and `wait` for 2 seconds stays `{ reports: [], pending: ["<id>"], questions: [], tasks: [] }`. `test/dispatch/stop.test.ts` stops B and leaves A's row granted. S24 in `test/dispatch/lease.test.ts` uses override `1` and queues when `load1=1` or when a width-1 grant is already held, and grants only when `load1=0`, nothing else is granted, and memory is ample. The dispatch path's RSS is still F1's `0`; do not assert memory denial there. None of these responses gain a field.

### Task 2. Parse load and memory through an injectable host probe

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/routing/probe.ts
**Covers:** S15, S16, S17, S18

Add `HostProbe` and `realHostProbe` to `src/routing/probe.ts`. Leave `Probe` and `realProbe` unchanged.

```ts
interface HostProbe {
  load1(): number | null;
  freeMemBytes(): number | null;
  cores(): number;
}

type HostProbeIo = {
  readProc: (path: string) => string | null;
  loadavg: () => number[];
  freemem: () => number;
  availableParallelism: () => number;
  platform: NodeJS.Platform;
};

function realHostProbe(io?: Partial<HostProbeIo>): HostProbe;
```

The default `readProc` reads `/proc/loadavg` and `/proc/meminfo` with `readFileSync` and returns `null` when the read throws. `null` means missing or unreadable. A returned string, including `""`, means the file was readable. Default `loadavg`, `freemem`, and `availableParallelism` are `node:os`. Default `platform` is `process.platform`. This module does not read `process.env` and does not call `os.totalmem` or `os.cpus`.

`load1()` parses the first whitespace-separated field of `/proc/loadavg`. A finite field greater than or equal to `0` is that number. A readable file that is empty, non-numeric, non-finite, or negative yields `null` and does not consult `loadavg()`. A `null` read falls back to `loadavg()[0]` when that value is finite and greater than or equal to `0`. On platform `win32`, a fallback of zeroes is not an idle host: return `null`. A non-Windows fallback of `0` is a real idle reading. A thrown fallback returns `null`.

`freeMemBytes()` reads `MemAvailable` from `/proc/meminfo`. The first `MemAvailable:` line's KiB value, converted with `* 1024`, is the byte count. A readable file with no such line, or a non-finite or negative value, yields `null` and does not consult `freemem()`. A `null` read falls back to `freemem()` when that value is finite and greater than or equal to `0`, including `0`. Otherwise `null`.

`cores()` returns `availableParallelism()` unchanged. Verified on this machine: `taskset -c 0` makes `os.availableParallelism()` return `1` while `os.cpus().length` stays `24`. S23's one-CPU check depends on that function. The broker, not this method, treats a non-finite or non-positive return as an unusable core count.

Run `npm run test:file -- test/routing/probe.test.ts` and `npm run typecheck`. F2 tests in the lease and dispatch files stay red.

### Task 3. Decide grant, queue, and reject in one pure function

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/admission.ts
**Covers:** S1, S2, S3, S6, S7, S9, S10, S11, S12, S13, S14, S24

Add `src/lease/admission.ts`. Do not import `src/routing/probe.ts`, `src/lease/db.ts`, or `src/config/`. Do not read `process.env`, the clock, the database, or the host. The probe argument is structural so this task does not wait on Task 2.

```ts
type ProbeSnapshot = { load1: number | null; freeMemBytes: number | null };

function admits(
  snapshot: ProbeSnapshot,
  threshold: number,
  granted: readonly { width: number }[],
  request: { width: number; rssBytes: number },
): boolean;

function readSnapshot(probe: {
  load1: () => number | null;
  freeMemBytes: () => number | null;
  cores: () => number;
}): { load1: number | null; freeMemBytes: number | null; cores: number | null };

function effectiveThreshold(override: number | undefined, cores: number | null): number | undefined;

function admissionChoice(
  probe: {
    load1: () => number | null;
    freeMemBytes: () => number | null;
    cores: () => number;
  },
  override: number | undefined,
  granted: readonly { width: number }[],
  request: { width: number; rssBytes: number },
): "grant" | "queue" | "reject";
```

`readSnapshot` calls each method in its own try/catch. A throw is unknown. `NaN`, `Infinity`, `-Infinity`, and any finite negative load or memory reading become `null`, the same as a thrown or missing reading. `cores` stays a number only when it is finite and greater than `0`. `NaN`, either infinity, `0`, and negatives become `null`, so they do not form an automatic threshold and do not reject on width. One bad method does not discard the others.

`effectiveThreshold` returns `override` when it is a number, otherwise `0.9 * cores` when `cores` is non-null, otherwise `undefined`. Use ordinary multiplication. Do not round. For the binding fixture, `0.9 * 24 === 21.6` and `0.9 * 2 === 1.8`.

`admits` grants only when both checks pass. The CPU check is `max(load1 ?? 0, Σ granted.width) + request.width <= threshold`. Queued rows are not in `granted`. The request is not in `granted`. Memory then passes when `request.rssBytes <= 0`. A positive RSS passes when `freeMemBytes` is a number and `freeMemBytes >= rssBytes`. A positive RSS with null memory passes only when `granted.length === 0`. Do not add reserved RSS to the request, and do not treat unknown memory as infinite.

`admissionChoice` reads one snapshot and one threshold. An undefined threshold returns `queue` and does not call `admits`. A known threshold returns `reject` when `request.width > threshold`, before the predicate. Otherwise it returns `grant` or `queue` from `admits`. `reject` is the wider-than-threshold outcome. CPU pressure, low memory, and the unknown-memory rule queue. They do not reject.

Run `npm run test:file -- test/lease/admission.test.ts` and `npm run typecheck`. The config half of S7 in `test/config/load.test.ts` should already pass; run it and do not edit `src/config/`. Database and dispatch F2 tests stay red.

### Task 4. Wire the probe into admission, polling, and production deps

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2, Task 3
**Files:** src/lease/db.ts, src/lease/gate.ts, src/lease/wait.ts, src/dispatch/status.ts, src/dispatch/stop.ts, src/runner/run.ts, src/cli/main.ts, test/dispatch/launch.test.ts, test/dispatch/prepare.test.ts, test/dispatch/wait.test.ts, test/dispatch/status.test.ts, test/runner/lease.test.ts, test/mcp/worker.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S8, S12, S13, S14, S22, S24

Replace `LeaseDeps.fits` with `hostProbe`. Keep `admit(..., cap)` and `poll(..., cap)`. `cap` remains the caller's `cfg.leaseCapacity`: set means the override, `undefined` means derive `0.9 * cores`. Do not parse the env in this task. Do not change `src/lease/size.ts`, the lease SQL, `promote`'s walk, or its `UPDATE`.

Inside the existing `BEGIN IMMEDIATE` callback, after reclaim, `promote` replaces its `fits` call with `admissionChoice(deps.hostProbe, cap, live(), req) !== "grant"` and still `break`s on the first non-grant. The just-promoted row stays on the in-memory granted list before the next head, as it does today. `admit` still promotes first, then chooses once for the new request. `reject` returns `{ ok: "rejected", reason: "lease wider than capacity" }` and inserts nothing, including when a queued head exists. `grant` inserts a granted row only when no queued row remains. Every other choice inserts a queued row. `poll` picks up the new predicate through `promote`. A thrown or unknown probe is a queue or a conservative grant, never a thrown database error and never an unconditional grant.

Production constructors that today set `fits` must set `hostProbe: realHostProbe()` instead. That is `src/lease/gate.ts`, `src/lease/wait.ts`, `src/dispatch/status.ts`, `src/dispatch/stop.ts`, `src/runner/run.ts`, and the `_lease adopt|release` deps in `src/cli/main.ts`. Gate and wait already pass `ctx.cfg.leaseCapacity` into `admit` and `poll`. Status, stop, the runner, and `_lease` do not admit; they still need a probe field so the type is one shape. They must not keep `fits: () => true`. An injected `ctx.leaseDeps` still wins, which is how tests avoid the real probe.

Task 1 already put a fake `hostProbe` on the helpers in its files. This task updates the remaining admit callers so F1 stays green and no in-process test reads the real host. Use the same idle probe (`load1` `0`, `freeMemBytes` `8 * 1024 ** 3`, `cores` `24`) unless a test already documents a tighter cap. Known callers that admit or dispatch a host prefix without a probe today:

- `test/dispatch/launch.test.ts` F1 S16 and F1 S19. The setup dispatch and the queued dispatch use production deps. Inject the idle probe. Cap `1` plus an existing width-1 holder still queues.
- `test/dispatch/prepare.test.ts`. The dispatch after `workflow.setup_command = "true"`, and the dispatch after `workflow.test_command = "true"`, both admit. Inject the idle probe on that ctx.
- `test/dispatch/wait.test.ts`, `test/dispatch/status.test.ts`, and `test/runner/lease.test.ts`. Their helpers call `admit`. Add the idle probe beside `fits`.
- `test/mcp/worker.test.ts` keeps the qa payload `setup: true, test: true` and the assertion that the stored run has `tags.test === "true"` (the dispatch at line 565). Also keep `workflow.test_command` equal to `npm test` and the setup-only warning `setup requested but workflow.setup_command is not set; dependencies were not refreshed`. The spawned `maestro mcp --worker` child builds its own ctx and would call `realHostProbe` for that admitting dispatch. Move this qa/reviewer dispatch loop onto an isolated in-process worker server: `createWorkerServer` connected with `InMemoryTransport.createLinkedPair()`, the same linked-pair shape as `test/mcp/server.test.ts`. `hostCtx` already returns `Deps.ctx` when it is set. Pass that ctx with `leaseDeps.hostProbe` set to the idle probe, attached the same way the other dispatch tests attach `leaseDeps`, so the worker MCP `dispatch` tool still stores `tags.test` and does not read the host. Leave the spawned CLI client for the tools in this test that do not admit. Do not add an env switch that disables the probe.

Do not edit Task 1's new assertions. A leftover `fits` property on a test object is harmless if the suite passes. Search for other `admit(`, `poll(`, `leaseWait(`, and host-prefix `dispatch(` calls if `npm run test:quiet` goes red, and inject the idle probe at each in-process caller.

This is the last code task. Run `npm run test:file` on the F2 files (`test/lease/admission.test.ts`, `test/lease/db.test.ts`, `test/routing/probe.test.ts`, `test/config/load.test.ts`, `test/dispatch/lease.test.ts`, `test/dispatch/lease-wait.test.ts`, `test/dispatch/stop.test.ts`) and on the F1 files this task edits. Then run `npm run test:quiet` and `npm run typecheck`. The full suite is green here, before Task 5 starts.

### Task 5. Commit the idempotent F2 sign-off setup

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 4
**Files:** scripts/signoff/f2-lease-setup.sh
**Covers:** S20, S21, S23

Start only after Task 4 has left `npm run test:quiet` green. This task does not change production code and does not re-open the suite. No accounts or credentials are needed.

The QA setup command is an inline script that creates `/tmp/maestro-f2-signoff`. Commit it as `bash scripts/signoff/f2-lease-setup.sh [--reset]`. The pasted one-liner is not enough to dispatch: `findCheckouts` throws `<cwd>: not inside a git checkout` without `git init`, and `ConfigSchema` rejects a file that is only `workflow.setup_command` because `version` must be `1`, `tiers` must be non-empty, and the built-in `merge-queue` role names tiers `sonnet` and `opus`. Package agents also have no role named `docs`, which is the QA dispatch role. The script keeps the QA root, the README text, `sleep 120`, and the private home, and adds only those reachable pieces.

The root is `/tmp/maestro-f2-signoff`, not `$TMPDIR`. Refuse a root that resolves to `/`, the real home, or this source checkout. Refuse an existing root that lacks `.f2-lease-signoff-marker` or whose marker is not `f2-lease-signoff-v1`. `--reset` deletes only that marker-verified root and recreates it. A run without `--reset` rewrites the checkout files below, chmods the home, and does not delete `home/.maestro/leases.db` or any run the operator already created. Two runs leave the same config, README, and home layout.

Create `checkout/.maestro/config.yml` with `version: 1`, `multiplexer: none`, one priced tier `signoff` with no health URL, `workflow.setup_command: sleep 120`, a project role `docs` (`access: docs`, `default_tier: signoff`, an inline prompt), and a `merge-queue` patch whose `default_tier` and `models` are `signoff`. Do not set a YAML lease threshold. Write `checkout/README.md` as `Maestro F2 sign-off checkout` plus a trailing newline. `git init` the checkout when `.git` is absent. Create `home/.maestro` and chmod it `0700` on every run. Print the checkout path, `MAESTRO_HOME` (`<root>/home`), and the operator env: unset `MAESTRO_LEASE_CAPACITY` for S20 and S23; export `MAESTRO_LEASE_CAPACITY=1000` in every dispatcher and waiter shell for S21; S23 runs `taskset -c 0 maestro dispatch docs --setup --detach --brief-text 'lease signoff'` because `cores()` uses `os.availableParallelism()`, which follows the affinity mask. If `taskset` is missing, the operator marks S23 Unverified, as the QA plan says. The script does not dispatch.

The operator then follows the QA plan's S20, S21, and S23 steps and stops those runs during the 120-second setup sleep. Reset is `maestro stop` on those runs and `--reset` of this script. No model CLI, no mux, and no service is required. Run the script twice and confirm the second run, and a second `--reset`, recreate the same layout without deleting an operator-created `leases.db` on the run that omits `--reset`.
