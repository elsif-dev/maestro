# Architecture: Agent-approved gates section on the PR
**Status:** Approved
**Feature:** F8 Agent-approved gates section on the PR (#269)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b
**User-visible:** yes — people read the generated audit in the pull request body and can notice missing, duplicated, or stale sections.

F8 uses F6's `FeatureAudit` projection of F2 gate events. The approved F8 UX is `ux.md@c9a7f91`, with first-create, rerun, no-audit, malformed-marker, and verdict-state frames in `mockups/`; F2's approved `ux.md` and `mockups/audit-rendered.html` establish the underlying audit vocabulary. For sign-off, QA needs a disposable repository with both a canonical `feat/<prd>-f<n>-<slug>` feature branch and an issue-numbered feature branch, a matching PRD and feature folder, a temporary SQLite store with seeded F2 round, escalation, and human-verdict events for the three plan gates, a fake GitHub API/tracker, and a linked issue whose body carries a PRD marker. Show initial creation, rerun with changed audit, rerun with no events, an issue-numbered branch that resolves through its linked issue, and a non-feature/no-marker case. Include caller-authored prose and a `Closes #N` line in the bodies so a reviewer can see they survive. No live account, model CLI, cmux, flag, or external service is needed. Reset with a fresh temporary store and fake GitHub state, then remove the disposable repository.

Verified project facts: `prCreate` takes a caller-supplied body, resolves the worktree, pushes the branch, appends a missing `Closes #N` from worktree state, and sends the full body to GitHub on both POST and PATCH (`src/pr/create.ts`, `src/pr/github-pr.ts`). It does not fetch the current PR body for an update. `refFor(cwd, env)` returns a `FeatureRef` or throws `FeatureError('not_found')`; the current branch resolver does not recognize issue-numbered `feat/<issue>-...` branches. With an explicit `#N`, `refFor` delegates to `resolveIssueRef`, which reads the tracker ticket and its PRD marker (`src/feature/surface.ts`, `src/feature/tracker.ts`). The existing `test/pr/create.test.ts` fixture has linked-issue worktree state and `fakeGh` issues; `test/feature/tracker.test.ts` proves the fake supports PRD-marker resolution and tracker failure cases. `featureAudit(store, ref)` returns `FeatureAudit | undefined` for the `hld`, `qa-plan`, and `plan` gates, in that order, from F2 store events (`src/feature/audit.ts`). F6's projection contains round summaries, escalation, and human verdict fields, but not attempt run IDs, document revision hashes, or author-revision events. Architectural assumptions to test: canonical and linked-issue feature fixtures resolve in the `prCreate` harness, and the shared store supplied by `Ctx` remains readable while PR creation runs.

## Decisions

### Keep PR rendering and section editing in one pure module

Add `src/pr/agent-gates.ts` with `renderAgentGates(audit: FeatureAudit): string` and `applyAgentGatesSection(body: string, audit: FeatureAudit | undefined): string`. The renderer produces one deterministic `## Agent-approved gates` section from the ordered F6 projection, with subordinate `###` headings for stages, as the approved UX specifies. It labels the feature and each reported stage, includes each round's number, verdict, findings and blocking reasons, strongest objection or failure reason when present, same-runtime evidence when present, escalation positions and open findings, and the final human verdict and reason when present. It does not invent F2 details absent from `FeatureAudit`. Escape or normalize all stored text as Markdown text, including newlines and marker-looking strings, so a finding cannot inject a heading, `Closes` line, or Maestro marker. Keep findings in standard Markdown lists and verdicts in plain text; color is not required to read them.

Rejected: adding PR formatting to `gate-doc.ts`. That module renders the stage document's fuller event stream and owns its independent marker and revision-hash rules. Parsing its generated Markdown would make the PR depend on display text rather than F6's typed projection.

### Place one complete block before the closing issue reference

The exact delimiters are `<!-- maestro:agent-approved-gates:start -->` and `<!-- maestro:agent-approved-gates:end -->`, on their own lines around the rendered heading and text. When no block exists, insert one after caller prose and before a final standalone `Closes #N` line if the caller supplied one; otherwise append it after caller prose. `prCreate` calls the section editor before its existing missing-`Closes` append, so the generated block also precedes a line appended by `create.ts`. Preserve the caller body's bytes outside the managed block, including its prose and any existing `Closes` line; only add the separator newlines needed for first insertion or complete-block removal. An existing single complete block retains its marker positions and replaces only its interior, leaving its surrounding body unchanged. If `audit` is `undefined`, remove the complete marked block and its insertion-owned surrounding separator, without touching other text. A second application with the same audit is byte-identical.

Reject malformed structure before editing: unmatched, reversed, nested, or duplicate markers cause a clear PR body error and no GitHub body update. This preserves uncertain caller content for manual correction. Recognize markers as exact whole lines, not substrings in prose. Do not interpret F2's `maestro:gate-audit` markers as PR markers.

Rejected: blindly replacing from the first start to the last end, which can erase user-authored text between duplicate blocks. Also rejected: appending a new section after `Closes`, where a rerun could separate the issue reference from the end of the body.

### Enrich `prCreate` only when feature evidence is available

After the existing worktree and linked-issue lookup, call `refFor(o.cwd, ctx.env)` first. If it throws only `FeatureError('not_found')` and the worktree has a linked issue number, call `refFor(o.cwd, ctx.env, '#N')` using that number. This uses the existing tracker path and PRD marker resolution; never infer a feature from the issue number alone. If the first lookup returns a non-feature ref, do not try the issue fallback. A non-feature result, `not_found` from the fallback (including missing PRD marker or PRD), or initial `not_found` with no linked issue confirms absence: pass `undefined` to the editor so a valid older block is removed. For a feature from either lookup, call `featureAudit(ctx.store, ref)` and pass its value to the editor. An empty projection likewise removes an older block. Any other error from either lookup, tracker/network/config failure, store-read failure, or corrupt/unsupported event data means audit availability is unknown: keep the supplied body, including any existing section, and continue normal PR creation without claiming a fresh audit. Do not convert those failures to `undefined`, which would falsely signal that records do not exist. Report the enrichment failure through the existing diagnostic/logging path without leaking stored text; the PR operation itself must remain usable. Keep `Closes` append and all other PR behavior in `create.ts`.

The caller's body remains the update source. Since the GitHub PATCH sends the entire supplied body, text edited directly on GitHub is preserved only if the caller includes it in the next `pr_create` body. This is an existing interface boundary, not a new synchronization contract.

Rejected: fetching and merging the remote PR body inside F8. It would change ownership of the caller's body and introduce conflict rules beyond the PRD. Also rejected: treating a failed audit read as no verdict record, which could delete valid evidence during a temporary store outage.

## Reuse

- `refFor` for branch-first feature identity and explicit linked-issue fallback; its existing `resolveIssueRef` path reads the tracker and PRD marker. Use `FeatureError('not_found')` only to distinguish absence from unavailable resolution; do not add branch parsing to `src/pr/`.
- `featureAudit` and its `FeatureAudit` types from F6 for the only audit read. F2's store remains authoritative; the PR body is a display copy.
- Existing `Ctx.store`, `prClient`, `prCreate` create/update path, worktree issue state, and `fakeGh` tracker/PR fixture. No migration, dependency, environment read, new service, or change to `gate-doc.ts` is required.

## Interfaces

`renderAgentGates(audit: FeatureAudit): string` returns the Markdown interior only, beginning `## Agent-approved gates`; it does not include markers or alter the input. Each gate uses a `###` stage heading, with `hld` displayed as HLD and `qa-plan` as QA plan. `applyAgentGatesSection(body, audit)` returns a new full body. It is pure and deterministic; `undefined` means confirmed absence, not a failed read. The valid-marker invariant is zero or one exact start/end pair in that order. Section editing is limited to this pair and first-insertion separators. `prCreate` remains the sole caller that resolves the feature and reads the store; CLI and MCP `pr_create` keep their existing request and response shapes. The approved UX's no-records and non-feature frame represents one shared visible result; tests must exercise both causes separately. The mockup's malformed-marker error wording is illustrative, not a frozen API string.

Illustrative output from an F6 projection (the actual round list and strings come from stored events):

```markdown
<!-- maestro:agent-approved-gates:start -->
## Agent-approved gates

Feature: agent-gates-mockup-ux F8

### HLD — approved
Round 1 — approved
- Finding (nit): Clarify the rollout note.
- Strongest objection: The fallback path needs an explicit owner.
- Same runtime: no.

### Plan — changes-requested
Round 1 — blocked
- Finding (blocking: missing_requirement): Rollback verification is absent.
- Strongest objection: Completion cannot be observed.
- Same runtime: yes — critic and author used the same runtime.
Escalation: author position: checklist covers rollback; critic position: verification must be observable.
- Open finding: No observable rollback check.
Human verdict: changes-requested — Require a verification step.
<!-- maestro:agent-approved-gates:end -->

Closes #269
```

The example shows layout, not extra `FeatureAudit` fields. `feature_key`, stage, path, verdict, round evidence, escalation, and human verdict are the only available inputs. Stage document details such as critic run IDs and revision hashes remain in the F2 audit and are not fabricated here. Plain Markdown labels keep verdicts legible without color. Dynamic values are escaped before interpolation.

Test first: pure unit cases for absent/single/malformed/duplicate markers, insertion before an existing final `Closes`, exact preservation of surrounding prose, removal, idempotence, escaping, and all supported audit states. Extend `test/pr/create.test.ts` with a canonical feature branch/folder, seeded gate events, and `fakeGh` to verify create, PATCH rerun, changed audit, no records, non-feature branch, and linked issue preservation. The existing fake supports fallback cases: seed a fake issue with `PRD: <path>@<sha> F<n>` plus a matching local PRD and `muxState.issue`, use an issue-numbered branch, and assert the rendered feature audit; then test a no-marker issue, a missing PRD, and `fakeGh` tracker failure (`failOnce`/logged-out state) to distinguish confirmed absence from unknown. Cover fallback only after branch `not_found`, plus a canonical branch that does not query the tracker. Verify malformed-marker failure leaves the GitHub body unchanged and failure wording by error category rather than exact sentence. Run targeted files via `npm run test:file -- <files>` and the full suite via `npm run test:quiet`.

## Data flow

1. The caller supplies a PR body and `prCreate` resolves the worktree and existing issue as today.
2. `refFor(o.cwd, ctx.env)` tries the branch. Only on `FeatureError('not_found')`, if worktree state has a linked `#N`, `refFor(o.cwd, ctx.env, '#N')` resolves its tracker ticket and PRD marker. A feature from either path goes to `featureAudit(ctx.store, ref)`, which projects only reportable F2 records.
3. `applyAgentGatesSection` validates the caller's marker structure, renders or removes the block, and returns the full body. `prCreate` appends a missing `Closes #N` afterward.
4. The existing `prClient.create` or `prClient.update` sends that full body. A later `pr_create` repeats the projection from the store and replaces the one managed interior.

## Failure handling

- No feature after branch lookup and optional linked-issue fallback, or no verdict records: omit the section and remove one valid older marked block. This includes a fallback `FeatureError('not_found')` for an issue with no PRD marker or missing PRD, and a resolved non-feature ref. Preserve all other body text and normal PR behavior.
- Other branch or fallback `refFor` errors, tracker unavailability/network/config errors, unavailable store, or corrupt event payload: preserve the supplied body including any existing marked section and continue PR creation; emit a diagnostic rather than publishing an apparently empty audit. No partial gate list is rendered. A linked issue alone never proves that a feature audit exists.
- Malformed or duplicate PR markers: fail body editing with a specific error before GitHub create/PATCH; leave caller text intact for correction. A branch push may already have happened because `prCreate` currently pushes before body assembly.
- GitHub create/PATCH failures retain the existing PR error path. The pure editor does no remote write, store mutation, or retry.

## Risks

- **Caller body ownership:** a GitHub-only body edit is not available to this pure editor if the caller omits it on rerun. Sign-off must supply existing authored text in the rerun body; broader remote merging needs a separate product decision.
- **Linked-issue attribution:** the fallback depends on accurate worktree `muxState.issue` and a tracker ticket with a PRD marker that identifies the intended feature. A wrong link can attribute another feature's audit to the PR. Verify the resolved issue and feature identity in integration tests; branch-resolved features take precedence, and tracker outages preserve the caller body.
- **Projection scope:** F6 omits attempt IDs, revision hashes, and author revisions. The PR section must not appear to provide F2's full stage-document audit. Verify rendered wording against F2's approved mockup while displaying only F6 fields.
- **Marker safety:** exact-line parsing and escape rules protect caller prose and prevent stored finding text from creating extra managed markers. Test markers inside stored text and malformed caller bodies.
