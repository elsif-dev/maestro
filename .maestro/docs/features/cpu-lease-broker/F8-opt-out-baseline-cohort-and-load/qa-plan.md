# QA Plan: Opt-out baseline cohort and load-failure tag
**Status:** Approved
**Feature:** F8 Opt-out baseline cohort and load-failure tag (#193)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c669c34ae83a437a3d10d6630522b948be7f

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | A new host-prefix identity starts baseline/brokered alternation at baseline; only complete samples in the inclusive 14-day window count, and an expired sample reopens filling. | AC1 | automated | n | `test/lease/cohorts.test.ts` — alternating fill, five-per-arm qualification count, inclusive expiry boundary |
| S2 | When a previously full identity becomes underfilled, the cursor resets to baseline; failed runs consume a turn but do not advance sample counts. | F8 | automated | n | `test/lease/cohorts.test.ts` — full-to-filling reset and failed-run cursor behavior |
| S3 | Two dispatches selecting the same identity concurrently serialize count, cursor, and run insertion in one transaction and receive successive cohort turns. | F8 | automated | n | `test/lease/cohorts.test.ts` — concurrent select-and-insert transaction |
| S4 | Retries, fallback attempts, resume, and waiter recovery retain the stored run cohort and do not select or advance another turn. | F8 | automated | n | `test/lease/gate.test.ts` — immutable cohort across retry, resume, and recovery |
| S5 | Migration of an F3-era checkout defaults pre-F8 runs and samples to brokered, preserving history and append-only migration behavior. | F8 | automated | n | `test/store/migrations.test.ts` — F8 migration defaults legacy cohort to brokered |
| S6 | Baseline dispatch bypasses `waiting_lease`, admission, sizing for admission, and lease proof/adopt/release; it still runs the normal host path and writes complete F3 samples. | AC1 | automated | n | `test/lease/gate.test.ts` — baseline skips admission and writes samples; `test/dispatch/prepare.test.ts` — baseline prefix sampling |
| S7 | F3 sizing remains the newest ten combined baseline and brokered samples, with unchanged median and fallback behavior. | AC2 | automated | n | `test/lease/size.test.ts` — newest ten combined cohorts and existing F3 sizing rules |
| S8 | A mixed prefix receives one cohort; the first underfilled identity in execution order is selected, later commands receive incidental samples, and every executed command sample inherits that run cohort. | F8 | automated | n | `test/lease/cohorts.test.ts` — overlapping prefixes, first-underfilled identity, incidental samples |
| S9 | Empty or reused-only prefixes do not enter cohort selection or create cohort sample opportunities and follow the existing no-lease path. | F8 | automated | n | `test/dispatch/prepare.test.ts` — empty/reused prefix bypasses cohort selector |
| S10 | Load verdict uses only valid attempt readings in the inclusive 60-second window ending at failure time: below and equal are false, above is true; empty, invalid, and stale/out-of-window readings do not tag, including late recovery readings. | AC3 | automated | n | `test/runner/load-failure.test.ts` — strict threshold boundaries, empty/invalid window, late reading exclusion |
| S11 | Eligible terminal timeout, never-started, and unstarted `host failed:` outcomes evaluate load; stopped and unrelated error outcomes receive `ineligible_outcome`. | AC3 | automated | n | `test/dispatch/report.test.ts` — three eligible outcomes and stopped/generic/lease errors ineligible |
| S12 | A successful `done` terminal report has no `load_failure` field, regardless of load trail. | F8 | automated | n | `test/dispatch/report.test.ts` — done report omits load_failure |
| S13 | Once finalized, the load verdict, failure time, and matching reading remain identical across repeated status and wait reads. | F8 | automated | n | `test/dispatch/report.test.ts` — idempotent finalization and stable status/wait reads |
| S14 | Dispatch, status, and wait reports expose the persisted cohort and decision identity; a missing identity is JSON null, and report keys retain plain-text accessible values. | F8 | automated | y | `test/dispatch/report.test.ts` — cohort fields for dispatch/status/wait, null identity |
| S15 | Baseline reports expose `lease_wait_s: 0` and do not report a lease wait interval. | F8 | automated | y | `test/dispatch/report.test.ts` — baseline lease wait is zero |
| S16 | A build-delivered sign-off harness seeds the named cases in a temporary checkout store under temporary `MAESTRO_HOME`, wires fake Clock/HostProbe/host dependencies, and exercises real dispatch, status, wait, and report paths. It prints dispatch, status, and wait JSON for inspection. | F8 | manual | y | Build deliverable: `scripts/f8-signoff.ts`; run each named case with the commands below |
| S17 | Outcome 1 can be assessed from tagged terminal failures and lease-wait totals for qualified identities without F9 comparison/rate presentation being added by F8. | F8 | automated | n | `test/store/cohorts.test.ts` — cohort history query exposes tagged terminal runs and wait totals without F9 aggregates |
| S18 | Outcome 2/F9 comparison is not implemented in F8; cohort labels and complete samples are retained for later qualification, without F9 rates, throughput, or wrapup output. | F8 | automated | n | `test/dispatch/report.test.ts` — additive F8 report contract excludes F9 comparison fields |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S16 | CLI (local worktree; no web URL) | From the repo root, run `for case in baseline-fill brokered-queue-contrast expired-baseline mixed-prefix null-identity load-below load-equal load-above load-empty load-invalid load-late timeout never-started host-failed stopped done; do MAESTRO_HOME=/tmp/maestro-f8-qa/home node scripts/f8-signoff.ts "$case"; done`. The harness seeds each case, drives dispatch→status→wait, and prints all three JSON reports. Check baseline cohort and zero wait/no lease proof; brokered queue contrast; expiry resumes baseline fill; mixed prefix has one first-underfilled identity; null identity is JSON null; load reasons and strict equality/late-reading behavior; eligible timeout/never-started/host-failed outcomes; stopped is ineligible; and done omits `load_failure`. The script is a required build deliverable; no current CLI fake-injection hook is assumed. | none | Harness-loaded cases: `baseline-fill`, `brokered-queue-contrast`, `expired-baseline`, `mixed-prefix`, `null-identity`, `load-below`, `load-equal`, `load-above`, `load-empty`, `load-invalid`, `load-late`, `timeout`, `never-started`, `host-failed`, `stopped`, `done` |
| S14 | CLI (local worktree; no web URL) | Run `MAESTRO_HOME=/tmp/maestro-f8-qa/home node scripts/f8-signoff.ts null-identity`. Inspect printed dispatch, status, and wait JSON; confirm persisted cohort and `cohort_identity: null` in each applicable report. | none | Harness case `null-identity` |
| S15 | CLI (local worktree; no web URL) | Run `MAESTRO_HOME=/tmp/maestro-f8-qa/home node scripts/f8-signoff.ts baseline-fill`. Inspect status and wait JSON; confirm baseline has `lease_wait_s: 0` and no lease wait interval or waiting state. | none | Harness case `baseline-fill` |

### Seed data and fixtures

No external seed data or accounts. Tests create temporary checkout stores and deterministic run/sample records. The build-delivered `scripts/f8-signoff.ts` harness loads all sign-off fixtures into its throwaway checkout store under the supplied temporary `MAESTRO_HOME`; users do not need a separate fixture loader or manual seeding. `baseline-fill` seeds five recent complete F3 samples per cohort and a next dispatch; `expired-baseline` places a baseline sample on each side of the 14-day boundary and advances the fake clock; `mixed-prefix` seeds overlapping setup/prepare/test identities; load cases provide a controllable 1-second sequence plus the failure-time reading; terminal cases provide fake host/mux outcomes. Each harness invocation prints dispatch, status, and wait report JSON.

### Accounts

None. All sign-off steps are local CLI operations.

### Flags and config

No feature flag or new user configuration. `scripts/f8-signoff.ts` accepts one case name, uses the supplied `MAESTRO_HOME` and `/tmp/maestro-f8-qa/checkout`, and injects a fake `Clock`, fake `HostProbe`, and fake host/mux outcomes. Every sign-off or QA operation that touches leases must use this temporary home and throwaway checkout; never use `~/.maestro`.

### Services

None; no server, external service, login, or port is required. `node src/cli/bin.ts ports` was attempted but cannot assign ports because its `.env.worktree` write is blocked in this sandbox (`EROFS`); this feature has no URL or service to expose.

### Stubs and reset

The harness owns the temporary store, deterministic fake `Clock`, `HostProbe`, host/mux, and fixture setup/teardown. It must not start a model CLI or real cmux session. Stop any surviving fixture runs, then remove only `/tmp/maestro-f8-qa/checkout` and `/tmp/maestro-f8-qa/home`; do not touch the real `~/.maestro`.

### Setup command

`mkdir -p /tmp/maestro-f8-qa/home /tmp/maestro-f8-qa/checkout && export MAESTRO_HOME=/tmp/maestro-f8-qa/home` (idempotent; creates/reuses only disposable roots outside `~/.maestro`; the harness receives this `MAESTRO_HOME` and uses the matching throwaway checkout path.)

## Risk areas

- **Cohort correctness:** sample counts use complete rows in the inclusive 14-day interval; baseline fill alternates only while under five, resets to baseline on full-to-filling, and the atomic cursor must serialize concurrent dispatches.
- **Immutable recovery:** retries, fallback, resume, and waiter recovery must use the persisted cohort. Pre-F8 data must default to brokered, and a baseline attempt must never enter lease admission or carry proof.
- **Mixed prefixes:** one cohort applies to the whole F1 prefix; first-underfilled identity selection can create incidental samples for later identities and may slow their qualification.
- **Sizing regression:** F3 remains independent: newest ten combined cohort samples, unchanged defaults and medians. No cohort or 14-day filter may leak into sizing.
- **Load attribution:** strict `load1 > threshold`, valid stored threshold, inclusive 60-second lookback, and event time captured with the instant probe are essential. Late readings, unknown values, generic errors, user stops, and lease errors must not become positive tags.
- **Persistence/report contract:** verdict finalization must be stable across repeated reads; dispatch/status/wait retain cohort and identity (including null), baseline wait is zero, and done omits `load_failure`.
- **Migration and F5 overlap:** schema changes are append-only. Coordinate merge overlap with #190 (F5) in `src/lease/gate.ts`; keep F8's branch at the gate and preserve F5 explicit-tool lease schema/grant logic.
- **Sign-off isolation:** every lease-touching step uses a temporary `MAESTRO_HOME` plus throwaway checkout, fake probe/clock, and fake host/mux. No real home, model CLI, or cmux may be touched.
