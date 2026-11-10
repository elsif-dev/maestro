# QA Plan: Per-command CPU-ratio/RSS sizing history
**Status:** Approved
**Feature:** F3 Per-command CPU-ratio/RSS sizing history (#188)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | A completed setup, prepare, or test command is imported to the per-checkout `maestro.db`, keyed by checkout, kind, and normalized command identity; identical command text in setup and test remains distinct, and no sample is written to machine-wide `leases.db`. | AC1 | automated | n | `test/store/command-samples.test.ts` — checkout identity, command kind, normalized identity, and store separation |
| S2 | A fake process tree with concurrent children records peak RSS as the maximum summed live-tree RSS, not the largest individual process or sum of per-process peaks. | AC2 | automated | n | `test/runner/sample.test.ts` — summed concurrent process-tree RSS |
| S3 | CPU accounting includes a reaped child's CPU via the surviving ancestor counters exactly once; a reused PID with a different start token is not joined to the prior process tree. | AC2 | automated | n | `test/runner/sample.test.ts` — reaped child CPU without double count and PID reuse |
| S4 | Incomplete/invalid tree reads do not create sizing rows; a command that exits nonzero still produces and imports a complete measured sample, while a sampler killed before atomic rename leaves no row. | AC2 | automated | n | `test/runner/sample.test.ts` — incomplete reads, failed command sample, and killed sampler; `test/runner/sample-import.test.ts` — incomplete artifact ignored |
| S5 | Sizing uses default CPU ratio 1.0 and RSS 1 GiB at 2 samples, switches at 3, and computes medians over only the last 10 of 10 or 11 samples, averaging the middle pair for an even-sized window. | F3 | automated | n | `test/lease/size.test.ts` — minimum sample threshold, last-ten window, even median, and defaults |
| S6 | A sequential prefix takes the maximum CPU-ratio median and maximum RSS median across its distinct command identities; the same configured text used by setup and test reads separate histories. Median wall time remains queryable for reporting and never changes sizing. | F3 | automated | n | `test/lease/size.test.ts` — prefix maxima, kind-separated identities, and wall median excluded from sizing |
| S7 | Fractional CPU ratios remain precise in sizing data and convert to integer lease width with `ceil` at the request boundary; RSS byte conversion rounds upward. | AC3 | automated | n | `test/lease/size.test.ts` — fractional ratio ceil and RSS byte conversion |
| S8 | Both initial `leaseThenHost` admission and `ensureWaiter` recovery pass computed `size.rssBytes` through to admission/fits, including a median-derived RSS and the documented default. | F3 | automated | n | `test/lease/gate.test.ts` — sized RSS passed through initial admission and waiter recovery |
| S9 | Atomic sample artifact import is idempotent after an interruption, and malformed, mismatched, or incomplete artifacts cannot add or redirect a sizing row. | F3 | automated | n | `test/runner/sample-import.test.ts` — retry idempotency and artifact validation |
| S10 | Sampling still records an executed prefix when no lease capacity is configured; reusing a completed test log does not execute or append a test sample. | F3 | automated | n | `test/dispatch/prepare.test.ts` — no-capacity sampling and reused test log leaves sample count unchanged |
| S11 | The sampler wrapper preserves command ordering, output, prepare-failure and test-exit markers, exit codes/signals, and final worker exec behavior; sample metadata variables are unset in command and worker environments. | F3 | automated | n | `test/dispatch/prepare.test.ts` — wrapper compatibility, exit markers, and sample environment isolation |
| S12 | Linux `/proc` parsing and shell-child accounting work in the sole real-process smoke test using only a cheap `sh -c 'sleep …'` command. | AC2 | automated | n | `test/runner/sample-proc.test.ts` — `/proc` smoke test with short shell sleep |

## Risk areas

- **Process accounting correctness:** CPU totals must include reaped descendants without double counting, and PID identity must include a start token. RSS is sampled summed live-tree RSS, so brief peaks between polls can be missed; macOS `ps` can undercount a child created and reaped between polls.
- **History integrity:** Import only complete, validated, attempt-local artifacts into the current checkout store. Interrupted imports must retry safely through the unique run/attempt/command key; F1's per-user `leases.db` must never receive this history.
- **Sizing boundary:** Fewer than three samples use the documented defaults; 3+ use medians over the last ten complete rows. Keep fractional CPU ratios and wall medians in history, apply `ceil` only at lease-width conversion, and pass the chosen RSS through both admission paths.
- **Sampling lifecycle:** Failed commands with complete measurements remain samples; killed samplers and incomplete reads do not become zero-valued rows. Sampling must continue without lease capacity and must skip a reused test log.
- **Wrapper compatibility:** Instrumentation must preserve existing command order, user output, failure/exit markers, environment isolation, statuses, and worker `exec`; the only real-process test is the cheap shell sleep smoke test, with no model CLI or cmux.

### Seed data and fixtures

No external seed data. Automated tests create temporary per-checkout stores, fake run/attempt records, fake clocks, and deterministic `TreeReader` snapshots. Include sequences for 2, 3, 10, and 11 samples, concurrent descendants, child reaping, PID reuse, nonzero exit, interrupted import, no-capacity execution, and reusable test logs. The real `/proc` smoke test uses a short `sh -c 'sleep 0.1'` child only.

### Accounts

None.

### Flags and config

No user-facing flags or service config. Tests pass explicit env, checkout, run and attempt context; use temporary `HOME`/project roots and injected fake clock/tree reader. Exercise the no-capacity path with lease capacity unset. Never use the developer's real `~/.maestro`.

### Services

None. No ports or external services.

### Stubs and reset

Use fake `TreeReader`, clock, store and admission/fits seams for deterministic coverage. Only S12 may read real `/proc`, via the short shell sleep fixture. Each test owns and removes its temporary project/store and child process; no model CLI, cmux/herdr session, shared lease DB, or persistent fixture data.

### Setup command

`node --input-type=module -e 'import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; console.log(mkdtempSync(join(tmpdir(), "maestro-f3-qa-")));'` (creates a fresh disposable test root; automated tests should create isolated roots themselves and clean them in teardown).
