# Agent-approved gates section on the PR
**Status:** Approved
**Feature:** F8 Agent-approved gates section on the PR (#269)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b

## Flows

1. On first `pr_create`, the caller supplies the full body. When the worktree resolves to a feature with F2 records, one generated section is inserted after caller prose and before a final `Closes #N` line.
2. On rerun, the caller again supplies the full body. One valid marked section is refreshed in place; surrounding caller text and the closing issue reference stay intact. The rendered section comes only from F6's `FeatureAudit` projection. A repeated render with unchanged data is stable.
3. When the feature has no records or the worktree is not a feature, no section is emitted; one valid older section is removed while the rest of the body remains. An unavailable or corrupt audit read is distinct from confirmed absence and retains the supplied body as-is.
4. Malformed, reversed, nested, or duplicate exact-line markers fail body assembly before a GitHub create/update. The caller corrects the supplied body and retries.

The managed boundaries are exactly `<!-- maestro:agent-approved-gates:start -->` and `<!-- maestro:agent-approved-gates:end -->`. The section begins `## Agent-approved gates`; stage headings are subordinate `###` headings. It may show feature key, stage/path, rounds, findings and blocking reasons, verdict, strongest objection/failure reason, same-runtime evidence, escalation positions/open blocking findings, and human verdict/reason when present. It must not add run IDs, revision hashes, or other fields absent from F6. Stored text is escaped as Markdown text. (PRD F8; F6 architecture.)

## Screens and states

| Screen/state | Contents and feedback | Mockup |
| --- | --- | --- |
| First PR creation | Caller prose, generated section, then `Closes #269`. | `mockups/first-pr-create.html` |
| Rerun with changed audit | Before/after bodies show changed managed contents with caller prose and closing line preserved. | `mockups/rerun-changed-audit.html` |
| No records or non-feature | Older section absent after refresh; caller text remains. | `mockups/no-audit-removal.html` |
| Malformed or duplicate markers | Clear `pr_create` error; no GitHub body update. | `mockups/malformed-markers-error.html` |
| Audit verdict states | Approved round, blocked finding, same-runtime evidence, escalation with open finding, and human verdict. | `mockups/audit-states.html` |

## Accessibility

- Verdicts and evidence are complete plain text labels; color only supplements those labels.
- Heading levels are designed to sit in a caller's PR body: section `##`, stages `###`; do not use a page-level `#` in the inserted Markdown.
- Keep findings and reasons as selectable text and use standard Markdown lists so screen readers and plain-text viewers retain structure.
- Mockups follow system light/dark preference and preserve readable contrast.

## Assumptions

- Example feature keys, stages, findings, and verdict combinations are illustrative. The implementation must include only fields available in F6's projection.
- Error wording shown is a proposed concise message because architecture requires a clear error but does not freeze exact text.
- The no-audit frame combines the confirmed no-records and non-feature outcomes because their visible body result is identical; each uses the same removal behavior.
