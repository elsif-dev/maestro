# QA Plan: Lease broker records actual CPU/RSS/duration

**Status:** Approved
**Task:** T296 Lease broker: record actual CPU/RSS/duration (#296)
**PRD:** none@9f18d2e

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
| --- | --- | --- | --- | --- | --- |
| S1 | While a lease is granted, the broker samples the holder's process tree (not a single child) through an injected Probe/Clock, and on release stores one sample (CPU seconds, peak cores, average cores, peak RSS, wall time) keyed by command key plus project/checkout. No real `/proc` or timers are touched. | AC1 | automated | n | `test/lease/sample.test.ts` — holder process-tree sampling stores one sample per lease on release, driven by fake Probe/Clock |
| S2 | A lease granted then reclaimed (holder process dead, no explicit release) still records a best-effort sample rather than losing the measurement. | AC1 | automated | n | `test/lease/sample.test.ts` — reclaim path records a terminal sample |
| S3 | Command-key normalisation collapses a file argument (`mix test test/foo_test.exs` -> `mix test <file>`) and leaves fixed commands (`mix precommit`, `npm ci`, `npm run test:quiet`) unchanged. | AC2 | automated | n | `test/lease/sample.test.ts` — command-key normalisation table |
| S4 | The rolling per-key profile reports median and p90 of cores, RSS and duration plus a sample count, computed only from stored samples for that exact key/checkout. | AC3 | automated | n | `test/lease/baseline.test.ts` (or new `test/lease/profile.test.ts`) — median/p90/count over a fixed sample set |
| S5 | Samples beyond the profile's bound/decay window (count cap or age) are excluded from median/p90/count, so a profile does not grow unbounded across a long-lived checkout. | AC3 | automated | n | `test/lease/profile.test.ts` — old samples drop out of the rolling window |
| S6 | A request for a key with an established profile is sized from that profile's cores/RSS/duration rather than the static default. | AC4 | automated | n | `test/lease/size.test.ts` — profile-backed sizing overrides `DEFAULT_LEASE_CPU_RATIO`/`DEFAULT_LEASE_RSS_BYTES` |
| S7 | A request for a key with no history falls back to the caller's declared width/`rssBytes` (today's default), matching current behavior unchanged. | AC4 | automated | n | `test/lease/size.test.ts` — no-history fallback keeps existing declared-width behavior |
| S8 | Admission grants a request when estimated cores and memory fit current headroom read from CPU idle/PSI and available memory (not load average alone); it queues when either is insufficient, and the admitted set already accounts for other holders' estimated (not just declared) cost. | AC4 | automated | n | `test/lease/admission.test.ts` — headroom admission uses idle/PSI + available memory signals |
| S9 | A small, known-cheap lease (profile says low cores/RSS/duration) is admitted ahead of a larger queued head when it fits alongside the head's reservation, instead of blocking strictly FIFO. | AC4 | automated | n | `test/lease/admission.test.ts` — small cheap lease packs around a queued large head |
| S10 | The large queued head is still granted once its own turn and headroom allow — packed small leases around it must not starve it indefinitely (e.g., it is granted within N admission cycles or once enough small leases have drained). | AC4 | automated | n | `test/lease/admission.test.ts` — packing does not starve the queued head |
| S11 | `readLeaseSummary` rows for both holders and queue entries carry `est_cores`, `est_rss`, and `est_duration` derived from the sizing/profile path, for both prefix and explicit leases. | AC5 | automated | n | `test/lease/db.test.ts` — summary rows expose est_cores/est_rss/est_duration |
| S12 | `maestro status`'s machine/lease section prints each holder/queue row with its estimate fields. | AC5 | automated | n | `test/cli/status.test.ts` (or equivalent dispatch/status test) — status output includes estimate fields per row |
| S13 | The MCP status tool's lease rows include the same `est_cores`/`est_rss`/`est_duration` fields as the CLI. | AC5 | automated | n | `test/mcp/*.test.ts` — MCP status tool row shape includes estimate fields |
| S14 | When a lease request is queued rather than granted, a short reason (e.g. insufficient CPU headroom vs. insufficient memory vs. threshold unknown) is attached to the queued row and surfaced by `maestro status` / the MCP status tool. | AC5 | automated | n | `test/lease/admission.test.ts` and `test/dispatch/status.test.ts` — queued-row reason is logged/shown |
| S15 | A lease declaring `kind: "suite" | "file" | "compile" | "install"` with no prior history seeds its first-run estimate from that kind's defaults instead of the single static default, and a lease with no kind keeps today's default. | AC6 | automated | n | `test/lease/size.test.ts` — kind-seeded first-run estimate vs. default fallback |
| S16 | A fresh `leases.db` created by this build adds the new sample/profile storage as new tables or additive `lease_meta`-tracked columns only; `PRAGMA user_version` stays at the current major and `lease_meta.minor` increases, never decreases or jumps the major. | AC7 | automated | n | `test/lease/db.test.ts` — schema migration for the new storage is additive-only |
| S17 | An older reader (frozen pre-#296 `db-v1.ts` fixture functions) continues to admit, poll, and release leases against a `leases.db` upgraded by this build, ignoring the new sample/profile data it does not know about. | AC7 | automated | n | `test/lease/mixed-version.test.ts` — frozen v1 helpers keep working against the upgraded schema |
| S18 | A `leases.db` written by this build and then reopened by this build's own code (simulating two concurrent Maestro builds at the same minor) round-trips samples and profiles without data loss or duplicate-key errors. | AC7 | automated | n | `test/lease/db.test.ts` — same-minor concurrent reopen preserves sample/profile rows |

## Risk areas

- Sampling must never read real `/proc`/`ps`; every scenario above drives the holder process-tree sampler through the injected `Probe`/`Clock` already used elsewhere in `src/lease/`, matching this repo's no-real-process-in-tests rule.
- Process-tree sampling (not a single child) is new relative to `src/runner/sample.ts`'s existing single-process sampler; a lease holder with no children, with children that exit mid-lease, or with a holder PID that is reclaimed before any sample is taken are all edge cases that must not throw or corrupt the stored lease row.
- Command-key normalisation must stay conservative: only recognized file-argument shapes collapse to `<file>`; an unrecognized trailing argument must not silently merge distinct commands into one profile.
- Rolling profile decay/bound logic must be deterministic under a fake clock so S5's "old samples drop out" assertion does not depend on wall-clock timing.
- Headroom admission (AC4) changes the admission contract tested by `test/lease/admission.test.ts` and `test/lease/load-verdict.ts`'s existing load-average logic; add before changing it, so idle/PSI-based decisions are additive rather than replacing the override/threshold paths other tests already cover.
- Anti-starvation for packed small leases (S10) needs a concrete, deterministic bound (cycle count or elapsed queue time) agreed with `dev`/`architect` before implementation, or the QA case cannot assert a pass/fail outcome.
- Schema changes here are the second feature to touch the shared `leases.db` after #218's mixed-version work; `test/lease/mixed-version.test.ts` and `test/lease/fixtures/db-v1.ts` are the compatibility contract and must gain new cases rather than being edited to tolerate a major bump.
- `maestro status` and the MCP status tool are read by multiple concurrently running Maestro builds sharing one `leases.db`; an older build's status reader must not crash or misrender when newer estimate fields are absent from rows it wrote itself.

### Setup command

`npm install`
