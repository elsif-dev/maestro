# Opt-out baseline cohort and load-failure tag
**Status:** Approved
**Feature:** F8 Opt-out baseline cohort and load-failure tag (#193)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Flows

### Dispatch and identify the cohort
For a dispatched host prefix, cohort selection occurs before lease admission. A baseline run goes straight to the host prefix and never enters `waiting_lease`; brokered runs retain F1's queue behavior when admission cannot proceed. Detached dispatch includes `cohort` and `cohort_identity` with `run_id` and status so the user can tell why this run skipped the queue. The identity is the normalized command selected for the cohort decision, or `null` when no identity is recorded. A status/wait report carries the persisted decision; retries and recovery do not select again. See [PRD F8](../../../prd/2026-11-07-cpu-lease-broker.md#f8-opt-out-baseline-cohort-and-load-failure) and the feature architecture's immutable-cohort and first-underfilled-identity rules.

### Observe baseline progress and completion
`status` shows the cohort on a running report without lease-wait fields for baseline. A terminal `wait` report retains the same cohort and has no lease wait. A brokered run that queues continues to show F1's `waiting_lease` state and wait fields until grant; after grant, only accumulated `lease_wait_s` can remain. The cohort is independent of terminal status.

### Read a terminal load-failure verdict
For eligible terminal timeout, never-started, and host-failed outcomes, the report has a `load_failure` object with `attributable`, `reason`, and `failureAt`. A positive verdict includes `matchingReading` with `at`, `load1`, and the effective `threshold` recorded with that reading. `load1` must be strictly greater than threshold in the 60-second window ending at failureAt. False verdict reasons are `below_threshold`, `no_eligible_reading`, or `invalid_reading`; ineligible outcomes consistently use `ineligible_outcome` with `failureAt: null`. Missing readings do not imply zero load. These fields are persisted once and remain stable on later status/wait reads.

### Keep a mixed prefix in one cohort
A sequential setup/prepare/test prefix is one run and receives one cohort decision, since F1 leases the whole prefix as a unit. The first underfilled identity in execution order is the decision identity; all executed commands inherit the run cohort and retain their own samples. This can create incidental baseline samples for later identities. The chosen identity is shown once on the run, not as a per-command cohort label.

F9 is out of scope here. Keep the persisted/report arm values labelled `baseline` and `brokered` so F9 can use those same two names in comparisons. Do not add F9 rates, throughput, qualification counts, or aggregate output in this slice.

## Screens and states

- Baseline and brokered dispatch, including queue contrast: `mockups/dispatch-cohorts.html`
- Running status and terminal wait report for baseline and brokered runs: `mockups/status-wait.html`
- Terminal eligible failure verdicts and false/ineligible variants: `mockups/load-failure-terminal.html`
- One cohort for a mixed setup/prepare/test prefix: `mockups/mixed-prefix.html`

## Accessibility

CLI and MCP examples use plain text JSON keys and values so cohort, outcome, reasons, and the absence of lease wait can be understood without color, icons, or visual position. Field labels are words; do not replace `baseline`, `brokered`, `attributable`, or reason values with symbols. Preserve existing status names and keep `waiting_lease` distinct from running and terminal states. Keep the full timestamp, load, and threshold together in the matching reading so the comparison is available to screen-reader and scripted consumers.

## Assumptions

- The feature architecture's exact 60-second inclusive lookback, strict greater-than threshold, and reason names are the UI contract for F8.
- All reports that expose the run decision use `cohort` and `cohort_identity`; a missing decision identity is represented as JSON `null`.
- Ineligible outcomes expose `load_failure` with `reason: ineligible_outcome` rather than omitting the field, making the decision explicit and consistent for consumers.
