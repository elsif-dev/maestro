# Wrapup/status throughput stats against baseline
**Status:** Draft
**Feature:** F9 Wrapup/status throughput stats against baseline (#194)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@2051c66

## Flows

1. **Review the current checkout's comparison.** A developer runs unfiltered `maestro status` or calls MCP `status` without ids and without `active: true`. The existing `{ runs, machine }` response gains a sibling `throughput` object. Read `throughput.aggregate` first for the checkout-wide comparison, then each qualified identity's baseline and brokered arms. The arm names remain explicit: baseline is the opt-out cohort; brokered is the leased cohort. This is checkout database history, not a machine-wide rollup. See PRD F9 and the architecture Interfaces contract.
2. **Understand why a comparison is missing.** An identity below five complete samples in either arm appears under `omitted` with actual sample counts and a reason. It does not appear in `identities` or either aggregate. The developer can continue collecting samples and rerun status; the display does not imply zero performance.
3. **Start with no history.** An empty store returns a successful report with the unit, no qualified or omitted identities, `null` aggregate rates, and comparison `unknown`. An empty result is not a reporting error. The developer can run heavy commands in both cohorts and inspect status again.
4. **Read the session wrapup.** `## Throughput` follows `Started:` and precedes `## Costs`. It states the unit and UTC alignment, the report window, aggregate and qualified arm metrics, omitted identities, then the session clip, completion/busy-hour counts, session rate, tagged failure counts, lease wait, and bypass coverage. Use the displayed counts and rates together; zero busy hours yields `n/a` for the rate.
5. **Review a session without qualifying heavy work or observed bypasses.** The session block remains explicit: zero session completions and busy hours, `n/a` rates, zero lease wait if none accrued, and observed Claude outcome counts if the session coverage query returned them. Codex, OpenCode, and Grok are `unobserved` with null counts, not zero. If there is no open session marker, the markdown says `No open session.` and omits Claude counts. If report loading fails, status carries `throughput.error` and wrapup writes `Throughput unavailable: <message>` while retaining the rest of its summary.

## Screens and states

- Unfiltered status with two labelled comparison arms, directional guidance, and aggregate rate: `mockups/status-qualified.html`.
- An identity omitted below the sample floor, with its reason and exclusion from aggregates: `mockups/status-omitted.html`.
- Fresh install or empty history with a valid, empty report: `mockups/status-empty.html`.
- Wrapup with qualified identity and session metrics, bypass counts, and per-runtime coverage gap: `mockups/wrapup-throughput.html`.
- Session with no heavy-command activity and no open session marker: `mockups/wrapup-no-activity.html`.

## Accessibility

The output is text-first JSON or markdown. Keep keys, arm names, reasons, units, and state words literal; color and layout may reinforce meaning but cannot carry it alone. Every number has its unit or denominator in adjacent text: milliseconds, counts, busy hours, or the exact shared unit `heavy commands completed per hour`. Keep baseline and brokered labels beside every metric, and include “lower is better” for median wall time and load-failure rate and “higher is better” for completions per busy hour. Preserve the distinction between `0`, `null`/`n/a`, and `unobserved`. HTML mockups use semantic headings and selectable, wrapping monospace output that remains readable at narrow widths and in light or dark system themes.

## Assumptions and architecture gaps

- **Assumption:** The mockups show illustrative identities and values; identity names, rates, timestamps, and sample counts come from the report and are not fixed UI copy.
- **Architecture gap to resolve during implementation:** PRD F9 says wrapup reports session completions, busy hours, and load-attributable failures “for identities that already qualify.” The architecture's session object only exposes aggregate session metrics plus `session.identities: ThroughputComparison[]`, whose arms are the 14-day comparison values; it does not specify a per-identity session metric shape. The mockup follows the defined contract and shows aggregate session metrics, without inventing per-identity session rows.
- **Architecture gap:** The session JSON object defines `completionsPerBusyHour`, but the markdown shape has no explicit session-rate line despite the preceding prose saying the session rate is printed. This mockup follows the listed markdown shape and shows completions / busy hours; confirm whether a rate line belongs in the formatter.
- **Architecture gap:** The brief asks for a state where bypass data is unavailable. The architecture specifies no session as `No open session.` with Claude counts omitted, while non-Claude runtimes are `unobserved`; it does not define a separate failure/unavailable sentinel for Claude counts. This mockup uses the defined no-session and unobserved states. A report-loading failure remains the specified `Throughput unavailable` error.
