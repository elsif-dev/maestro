# Architecture: Audit in session wrapup
**Status:** Approved
**Feature:** F7 Audit in session wrapup (#268)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2
**User-visible:** yes — the generated session summary is text the coordinating person reads and can use to review plan-gate verdicts.

The F7 brief chooses capture at finalize start. The PRD's F7 acceptance criteria require capture before worktree removal, the F6 audit for each touched feature, unchanged text when there is no audit, and attribution to each feature's ref. F7's approved `ux.md@39468b5` and its five text frames define the session-summary presentation below. F6's approved architecture and UX define the structured audit fields and ordering; F2 defines the underlying verdict and escalation evidence.

Verified project facts: `wrapupPrepare` stores a numbered snapshot of eligible worktrees; `wrapupFinalize` validates that sequence and the outcome keys, then iterates from a caller cursor. `finalizeWorktree` can run `remove`, and `wrapupSummary` runs later. Its `buildSummary` currently has no audit input. The session store has prepared rows and idempotent step states, but no audit payload table. `storePrepare` increments the sequence and replaces earlier prepared rows. `refFor` first uses the current branch and can resolve an explicit issue ref through the tracker. `featureAudit(store, ref)` reads F2 events from the shared store and returns `undefined` without reportable events. `renderGateAudit` writes a marked block into a stage document; it is not a standalone summary formatter. Architectural assumptions to test: an issue in the prepared row is a resolvable tracker ref, and capture can finish within the finalize lease/budget for the expected number of prepared rows.

For sign-off, QA needs a disposable main checkout and feature worktrees, a temporary SQLite store with F2 events, prepared rows, and fake git/mux/tracker responses. Seed an approved HLD round with a non-blocking finding and same-runtime flag; seed a separate escalated plan gate with author/critic positions, open blocking findings, and strongest objection. Include two distinct features, two worktrees resolving to one feature, a feature with no verdict, an unresolved ref, untrusted Markdown text, and an issue-numbered branch whose prepared `issue` resolves via the fake tracker. Run prepare, finalize, and summary with a merged/removable worktree; verify the resulting Markdown after fake removal against the five approved F7 frames. Compare a no-audit result byte-for-byte with the current `buildSummary` result. Reset with a fresh store and disposable checkout. No live model CLI, cmux session, account, external service, port, or new flag is needed.

## Decisions

### Capture every prepared row before the first finalize action

After validating `sessionId`, `prepareSeq`, and outcomes, `wrapupFinalize` traverses the **whole** prepared snapshot in its stable path order, before entering the existing per-worktree loop. This traversal runs on every finalize invocation, including `cursor > 0` and a resumed `cursor == worktrees.length`; completed captures are skipped. Only after every row has a terminal capture step may finalize stop runs, close panes, commit, or remove a worktree. The cursor limits cleanup work, not audit capture. Capture occurs under the existing session lock. Do not let the 90-second cleanup budget split the barrier: if capture needs its own budget, return an incomplete response with the original cleanup cursor and do no cleanup until the barrier completes. A cursor cannot bypass an uncaptured row.

Use the existing `step(...)` mechanism with step name `audit-capture:<prepareSeq>` and key `path`. The sequence in the name prevents a later prepare of the same session from reusing the previous snapshot's completion state. Check capture rows for the current `(sessionId, prepareSeq, path)` when reconciling a `started` step. A recorded no-audit or resolution-failure result is a completed capture, not an absent row. If a retry arrives after some paths were removed, previously durable rows are reused; it never re-resolves those paths. Capture is a pre-removal invariant, including on the first call and every retry.

Rejected: capture in `wrapupSummary`, where a merged worktree may already be gone; capture in the cleanup loop, where a later feature may be removed before a retry reaches it; a path-only step name, which can silently reuse an earlier prepare sequence.

### Resolve and persist the F6 projection from the shared store

For each prepared row, attempt `refFor(path, ctx.env)` first. If that fails and the row has `issue`, attempt `refFor(path, ctx.env, issue)`. Accept only `kind: 'feature'` with a folder; a PRD/task/non-feature resolution captures no audit. Use the returned `FeatureRef.key` as `feature_key`, then call `featureAudit(ctx.store, ref)` and store its JSON unchanged, including `gates[].escalation` when present. Never read the generated stage document or a file in the worktree as audit authority. Catch resolution failures per row, record a no-audit capture result and diagnostic reason, and continue finalize. This handles issue-numbered branches where branch-only `refFor` fails. A fallback that resolves a different feature than the branch must not happen, because fallback is attempted only after branch resolution fails.

Add one append-only migration in `src/store/migrations.ts` for `session_audit_captures`, with `(session_id, prepare_seq, path)` primary key, nullable `feature_key` and `audit_json`, plus a capture state/reason for no audit or resolution failure. The store interface exposes a typed write/read operation; writes use an upsert confined to the same primary key, reads filter by session and prepare sequence and return path order. Persist the row and mark its capture step done in one SQLite transaction, or make a `started` step reconcile against a committed row before calling the projection again. A successful step must always have a durable row. Never overwrite a completed row's projection on retry; it is a snapshot of finalize start, even if later gate events arrive. A new prepare sequence gets new rows. Existing migrations remain untouched.

Rejected: storing JSON in the `session_steps.reason` field, which is a step diagnostic and lacks a typed audit contract; reading live F2 records during summary, which would change the snapshot and lose the worktree-to-feature association after removal.

### Render one audit section per captured feature

`wrapupSummary` reads only captures for `marker.prepareSeq` and passes them to `buildSummary` as an optional argument. `buildSummary` groups non-null audits by exact `feature_key`, selecting the first captured row in path order when two worktrees resolve to the same feature. It renders one `## Plan-gate audits` section immediately after `## Worktrees` and before issue/PR activity, with one `### <feature_key>` heading per exact key. A removed worktree's feature still appears from its capture. Gate order follows F6 (`hld`, `qa-plan`, `plan`); rounds remain in event order. Each gate uses `#### <stage> — <current verdict>`. Each round starts `- Round <number>: <verdict>; same runtime: <yes|no>.` when that field is known, followed by `  - Finding (non-blocking): ...` or `  - Blocking finding (<reason>): ...`, then `  - Strongest objection: ...` when present. A failed round has no invented same-runtime mark or critic objection. Render optional human verdict/path evidence after the rounds. Escalation follows the round history as `- Escalation: author position: ...; critic position: ...`, then indented `Open blocking finding` entries and `Strongest objection`. These labels and order match the approved F7 frames and F6 projection.

Escape Markdown control characters and flatten line breaks from untrusted findings, objections, reasons, author/critic positions, and feature keys before inserting them, using a small pure summary formatter over `FeatureAudit`; untrusted content must remain literal text and cannot add a heading or list item. Do not pass JSON through `renderGateAudit`, whose API expects document text and raw events. If there are no non-null audits, skip every new line insertion so `buildSummary` returns byte-identical text to its current output. The approved `no-audit-current-output.txt` frame has illustrative session values and shows the current layout; it is not the byte-for-byte oracle for a real session.

Example (illustrative):

```markdown
## Plan-gate audits

### agent-gates-mockup-ux/F7-audit-in-session-wrapup

#### plan — escalated
- Round 1: blocked; same runtime: no.
  - Blocking finding (missing requirement): Retry behavior is unspecified.
  - Strongest objection: The plan cannot prove capture precedes removal.
- Escalation: author position: Capture when summary is written; critic position: Capture must finish before cleanup starts.
  - Open blocking finding: Retry behavior is unspecified.
  - Strongest objection: The plan cannot prove capture precedes removal.
```

Rejected: embedding `renderGateAudit` output, which includes document markers and a stage-document header; appending an empty section when no records exist, which breaks the PRD's unchanged-text requirement; deduplicating by issue or branch, which can conflate or split feature identity.

## Reuse

- F6 `featureAudit`, `FeatureAudit`, and the shared F2 event derivation provide the exact gate projection. F7 does not introduce another event parser.
- `refFor` handles canonical branches and issue fallback through the existing tracker resolver.
- The existing session lock, `step(...)`, numbered prepare snapshot, and SQLite store provide ordering, retry state, and persistence.
- `buildSummary` and `writeSummary` retain the current file path, formatting, and idempotent summary step. `test/session/wrapup.test.ts` already has fake git/mux and step-state scaffolding; `test/session/kickoff.test.ts` exercises the prepare/finalize/summary chain.

## Interfaces

The new store record is `{ sessionId, prepareSeq, path, feature_key?: string, audit?: FeatureAudit, state: 'audit' | 'none' | 'resolution-failed', reason?: string }`. A stored `audit` must have `audit.feature_key === feature_key`; `none` and `resolution-failed` have neither. JSON is persisted as a whole snapshot and parsed/validated on read. The read operation returns all rows for the requested `(sessionId, prepareSeq)` in path order. Neither CLI nor MCP wrapup responses gain a field; the public change is the generated Markdown body.

`buildSummary` gains an optional captured-audit input and remains a pure formatter. Its no-audit branch must preserve the existing `lines.join('\n') + '\n'` result exactly, including any existing tracker/PR fallback lines and blank lines; compare against the current function output rather than the illustrative UX frame. The summary identifies a feature by its F6 ref key, not its worktree path, issue title, or current branch. Only the associated capture supplies that feature's gates. The prepared row's `issue` is used solely for resolution fallback, never as audit identity.

Invariants: every prepared path has one terminal capture row before any `remove` step; a capture belongs to exactly one session and prepare sequence; a feature with multiple prepared paths appears once; unresolved/non-feature/no-record rows add no prose; no post-removal ref lookup is needed. A failed store write or corrupt F2 audit is not a terminal no-audit result.

## Data flow

1. F2 stores plan-gate events in the shared SQLite store. F6 `featureAudit` projects them for a resolved `FeatureRef`.
2. `wrapupPrepare` stores worktree path, branch, optional issue, and prepare sequence as today.
3. `wrapupFinalize` validates the request, captures all prepared rows under its lock, then resumes cleanup from the requested cursor. Resolution failures become durable no-audit rows; a store/projection failure stops before removal.
4. `wrapupSummary` loads the current prepare sequence's captures, merges current and prepared worktree display rows as today, and calls `buildSummary` with the captured audits. Summary retries use the same stored snapshot.
5. `writeSummary` writes the resulting document through its existing idempotent `summary` step. Kickoff's call sequence exercises the same capture path even when the prepared set is empty.

## Failure handling

- Branch resolution errors trigger issue fallback if available. If both attempts fail, store `resolution-failed` with a concise diagnostic and continue. A ref that is not a feature, or a feature with no reportable F2 events, stores `none`. Neither emits summary prose.
- A store write/read error, corrupt stored audit JSON, or `featureAudit` projection error stops finalize before cleanup/removal or stops summary before writing. Do not silently emit a partial verdict audit. Leave the capture step failed or started so retry can recover; completed capture rows remain authoritative.
- If a capture row committed but the step completion did not, reconcile from that row. If the row and step were committed together, the ordinary done check skips it. A cursor resume still checks the full capture barrier. The summary's existing `wx` write and step reconciliation remain unchanged.
- A new prepare sequence invalidates stale finalize calls through the existing sequence check. Summary reads only the current sequence. The migration must preserve older session records without rewriting them.

## Risks

- **Prepare replacement:** `storePrepare` deletes earlier prepared rows while step records remain. Sequence-scoped step names and sequence-filtered captures prevent a new prepare from reusing old evidence. Test this explicitly.
- **Tracker dependence:** issue fallback may require a configured tracker or an unavailable service. Record that path as unresolved and continue; the feature may have no audit in the summary. A canonical branch still works without tracker access.
- **Capture latency:** resolving every prepared path and reading all gate events happens before cleanup. Measure with multiple rows; if the existing budget is exhausted, return a continuation before removal rather than breaking the barrier.
- **Attribution and escaping:** two features can have similar paths, issue numbers, or gate text. Deduplicate only by exact `feature_key` and escape untrusted finding/position text. Test two features, duplicate worktrees, and Markdown metacharacters.
- **Fake completeness:** existing wrapup fixtures use fake `feat/a` branches and a partial store. Extend those fakes for `refFor`, tracker fallback, gate events, and capture operations; keep the established no-record assertions. Seed real gate events in a temporary store for the persistence test. Include capture-before-removal, escalation, unchanged no-record text, no cross-attribution, cursor/retry idempotence, issue fallback, and the kickoff chain. Use `npm run test:file -- test/session/wrapup.test.ts test/session/kickoff.test.ts` and then `npm run test:quiet` during implementation.
