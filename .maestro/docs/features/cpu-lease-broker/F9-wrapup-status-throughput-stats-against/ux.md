# Wrapup/status throughput stats against baseline
**Status:** Approved
**Feature:** F9 Wrapup/status throughput stats against baseline (#194)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Flows

1. **Review the current checkout's comparison.** A developer runs unfiltered `maestro status` or calls MCP `status` without ids and without `active: true`. The existing `{ runs, machine }` response gains a sibling `throughput` object. Read `throughput.aggregate` first for the checkout-wide comparison, then each qualified identity's baseline and brokered arms. The arm names remain explicit: baseline is the opt-out cohort; brokered is the leased cohort. This is checkout database history, not a machine-wide rollup. See PRD F9 and the architecture Interfaces contract.
2. **Understand why a comparison is missing.** An identity below five complete samples in either arm appears under `omitted` with actual sample counts and a reason. It does not appear in `identities` or either aggregate. The developer can continue collecting samples and rerun status; the display does not imply zero performance.
3. **Start with no history.** An empty store returns a successful report with the unit, no qualified or omitted identities, `null` aggregate rates, and comparison `unknown`. An empty result is not a reporting error. The developer can run heavy commands in both cohorts and inspect status again.
4. **Read the session wrapup.** `## Throughput` follows `Started:` and precedes `## Costs`. It states the unit and UTC alignment, the report window, aggregate and qualified arm metrics, omitted identities, then the session window, qualifying-identity session totals and rate, per-identity session counts (including zero-activity identities), session-wide lease wait, and bypass coverage. Use the displayed counts and rates together; zero busy hours yields `n/a` for the rate.
5. **Review a quiet session or a report failure.** A session with no heavy work still lists every qualifying identity with zero completions, busy hours, and load-attributable failures; its session rates are `n/a` when aggregate busy hours are zero. Lease wait is session-wide, and bypass counts are session-wide. A successful bypass read with no events shows observed Claude zeroes; Codex, OpenCode, and Grok remain `unobserved` with null counts. If the report or bypass read fails, status carries `throughput.error` and wrapup writes only `Throughput unavailable: <message>` under the Throughput heading while retaining the rest of its summary. The no-open-session case is distinct: markdown says `No open session.` and omits Claude counts.

## Screens and states

- Unfiltered status with two labelled comparison arms, directional guidance, and aggregate rate: `mockups/status-qualified.html`.
- An identity omitted below the sample floor, with its reason and exclusion from aggregates: `mockups/status-omitted.html`.
- Fresh install or empty history with a valid, empty report: `mockups/status-empty.html`.
- Wrapup with qualified identity and session metrics, bypass counts, and per-runtime coverage gap: `mockups/wrapup-throughput.html`.
- Open session with no heavy-command activity and a successful empty bypass read: `mockups/wrapup-no-activity.html`.
- Report or bypass read failure replacing the whole Throughput section: `mockups/wrapup-unavailable.html`.

## Accessibility

The output is text-first JSON or markdown. Keep keys, arm names, reasons, units, and state words literal; color and layout may reinforce meaning but cannot carry it alone. Every number has its unit or denominator in adjacent text: milliseconds, counts, busy hours, or the exact shared unit `heavy commands completed per hour`. Keep baseline and brokered labels beside every metric, and include “lower is better” for median wall time and load-failure rate and “higher is better” for completions per busy hour. Preserve the distinction between `0`, `null`/`n/a`, and `unobserved`. HTML mockups use semantic headings and selectable, wrapping monospace output that remains readable at narrow widths and in light or dark system themes.

## Assumptions

- The mockups show illustrative identities and values; identity names, rates, timestamps, and sample counts come from the report and are not fixed UI copy. The session identity list mirrors the qualified 14-day identity list; each session arm contains only session completions, busy hours, and load-attributable failures. Session-wide lease wait and bypass counts include unqualified runs/events. A bypass read failure replaces the whole Throughput section.
