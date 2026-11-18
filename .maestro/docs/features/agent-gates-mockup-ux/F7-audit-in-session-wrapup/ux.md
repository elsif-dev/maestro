# Audit in session wrapup
**Status:** Approved
**Feature:** F7 Audit in session wrapup (#268)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2

## Flows

A coordinating person reads the generated session summary after wrapup. Existing summary content stays in its current order. When captured plan-gate audits exist, a `## Plan-gate audits` section appears after `## Worktrees` and before issue/PR activity. Each exact feature ref appears once as a `### <feature_key>` heading, even if more than one prepared worktree resolved to it. A prepared worktree removed during wrapup still appears through its captured audit. (PRD F7; architecture: “Render one audit section per captured feature”.)

Within each feature, gates follow F6 order: `hld`, `qa-plan`, `plan`. Each gate heading states the current verdict. Its rounds remain in event order. A round states round number, verdict, and same-runtime mark; then findings with blocking status/reason and strongest objection. If the gate escalated, the full escalation summary follows, including author and critic positions, open blocking findings, and strongest objection. Optional human verdict and path evidence follow the round history, matching the F6 field contract. No audit, non-feature, or unresolved-ref row adds prose. If there are no audit records, the summary is exactly today's output with no inserted heading or blank lines. (PRD F6, F7.)

Wrapup captures every prepared worktree before removal. The summary uses only that capture, so it does not depend on a worktree still existing when the person reads the note. A ref-resolution failure is a no-prose outcome and does not block reading the summary; capture/storage failures are implementation errors, not a partial audit state. The examples are static output frames; there are no controls in the generated note.

## Screens and states

| Screen/state | Contents | Mockup |
| --- | --- | --- |
| One feature with approved HLD | Finding, same-runtime mark, and round in the F6 order. | `mockups/approved-hld.txt` |
| Escalated plan gate | Escalation summary, author/critic positions, open blocking finding, and strongest objection. | `mockups/escalated-plan.txt` |
| Two features, removed worktree | Separate ref headings; second feature remains readable after its worktree is removed. | `mockups/two-features-removed-worktree.txt` |
| No F2 records | Current-format session summary; no audit section or extra blank lines. | `mockups/no-audit-current-output.txt` |
| Resolution failure and untrusted text | Unresolved worktree adds no prose; Markdown metacharacters in finding text are escaped as literal text. | `mockups/edge-resolution-and-escaping.txt` |

The no-audit frame shows the current `buildSummary` section layout with illustrative session values; there is no existing `.maestro/docs/sessions/` output in this checkout. It is not a byte-for-byte capture of a real prior session. Implementations must preserve any actual current summary byte-for-byte when the audit input is empty. The other frame values are illustrative.

## Accessibility

- The summary is ordinary Markdown with semantic `##` and `###` headings, so readers can navigate by section and feature and can copy the text without losing its meaning.
- Verdict, same-runtime status, blocking state, and optional human path are written as words. Colour is not used to convey meaning.
- Keep F6's gate order and event round order stable. Label each finding, objection, and escalation part so screen-reader and plain-text readers can identify its role.
- Escape untrusted finding, objection, reason, and escalation text for Markdown before inserting it; flatten embedded line breaks so untrusted text cannot create headings or list structure. Show the escaped text literally. The edge frame demonstrates metacharacters.
- A missing audit section means there were no reportable audit records; do not add a placeholder or empty heading.
