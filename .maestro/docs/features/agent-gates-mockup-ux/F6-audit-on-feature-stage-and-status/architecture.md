# Architecture: Audit on feature stage and status
**Status:** Approved
**Feature:** F6 Audit on feature stage and status (#267)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452eec8b275d18b0458274e72e970cb19c8b
**User-visible:** yes — `feature stage` and `status` expose stored plan-gate verdicts alongside the feature and its runs.

The F6 brief selects a structured projection shared by F6, F7, and F8. The approved F6 UX is `ux.md@465b37628feaeb04e52063449700ef7a892d965d`; its JSON frames freeze the field contract below. F2's approved `ux.md` defines the underlying audit vocabulary and source/rendered examples. For sign-off, QA needs a disposable feature worktree on a canonical `feat/<prd>-f<n>-<slug>` branch, a temporary SQLite store, three listed plan-gate documents, and seeded F2 events. Seed one approved round with findings and a same-runtime mark, one blocked/failed multi-round gate with escalation, and one human verdict. Create two runs with that feature cwd and one run with a plain repository cwd; give each an attempt so `status` includes it. Exercise CLI and MCP feature stage, filtered and unfiltered status, and a no-event reset. Use fake run records and events; no model CLI, cmux session, account, service, port, or new flag is needed. Reset by deleting the disposable worktree and temporary store, or by using a fresh store for the no-event case.

Verified project facts: `featureStage` calls `refFor` then synchronous `deriveStage` (`src/feature/surface.ts`, `src/feature/stage.ts`); CLI and MCP both use `featureStage`. `status` in `src/dispatch/status.ts` is synchronous, obtains runs from the store, and returns either an array for `ids`/`active` or `{runs, machine, throughput}`. A stored `Run` has `cwd`, but `StatusRow` omits it. F2 stores versioned events under `(feature_key, stage, doc_path)` through `gateEvents.forGate`; `renderGateAudit` currently derives display fields directly from those events. `refFor` is asynchronous and `currentRef` recognizes canonical feature/task branches, not issue-numbered `feat/<issue>-...` branches. Architectural assumptions: a gate has reportable audit evidence once it has a `round` or `human_verdict` event; an in-progress reservation alone is not a verdict audit. This must be checked against F2 fixtures during implementation.

## Decisions

### Project F2 events into one typed feature audit

Add `src/feature/audit.ts` with `featureAudit(store, ref)` returning `undefined` when the feature has no reportable events. For each plan gate `hld`, `qa-plan`, and `plan`, call `store.gateEvents.forGate(ref.key, stage, <feature folder>/<stage document>)`; `hld` maps to `architecture.md`. Return a typed object identified by `feature_key`, containing only gates with reportable records. Each gate carries the approved UX fields specified in Interfaces. Derive round verdict from `round.outcome` with the same `approve` → `approved` mapping as `renderGateAudit`; a later human verdict takes precedence for the current gate verdict. A failed round stays failed and must never appear approved. Keep historical rounds, not just the latest one. Author-revision events remain in F2's stage-document rendering; they are not a field in this frozen F6 projection. Never read or parse the generated Markdown audit as authority.

Move event normalization and verdict derivation to a shared pure helper used by both `featureAudit` and `renderGateAudit`. Keep the renderer's escaping and formatting in `gate-doc.ts`; the structured projection retains original text and typed values. This prevents the stage document and command outputs from disagreeing on outcome or same-runtime evidence. Order gates `hld`, `qa-plan`, `plan` and rounds by their stored event sequence. Do not invent missing fields or coerce an unknown event version into approval; F2's store read already rejects unsupported versions.

Rejected: parsing the stage-document audit, which is editable display text and may lag the store after a crash. Also rejected: separate event parsers in the three consumers, which would drift on outcome and human-verdict precedence.

### Add audit to feature stage only when it exists

In `featureStage`, resolve the ref once, derive the existing stage report, and append `audit` only when `featureAudit` returns a value. Open the same shared checkout store used by F2 and close it in `finally`. Keep `deriveStage` focused on workflow state. CLI and MCP both receive the same optional field through their existing `featureStage` call. If no reportable records exist, the returned object and serialized output must remain byte-for-byte the current shape; no empty `audit`, `null`, or extra field.

Rejected: adding store access to `deriveStage`, which is a synchronous workflow derivation and has unrelated callers/tests.

### Resolve status audits from each returned run's cwd

Use `refFor(run.cwd, ctx.env)` for runs that produce status rows. Cache resolution per cwd for the duration of one call and cache `featureAudit` per `FeatureRef.key`. A non-feature cwd, including `FeatureError('not_found')`, contributes no audit. A feature ref without reportable events contributes no audit. Do not infer a feature from run tags, worktree metadata, controller cwd, or row text; the run's cwd is the attribution boundary. In unfiltered mode, add one top-level `audits` entry per distinct feature key, in first-seen run order, only when at least one audit exists. In filtered mode (`ids` or `active`), attach `audit` only to the first returned row for each feature key. If no audit exists, preserve the exact existing result shape and all other fields. `StatusRow` itself need not expose `cwd`.

Because `refFor` is asynchronous, make `status` asynchronous and update its CLI and MCP callers to await it. Update direct status tests to await the result and preserve unknown-run error behavior as a rejection. Keep all existing lease, report, task, machine, and throughput calculations intact. Pass `ctx.env` to `refFor`; `status.ts` does not read `process.env`.

Rejected: duplicating `currentRef` or using branch string parsing inside status to keep a synchronous signature. That would diverge from the PRD's required resolution path. Also rejected: adding audit to every row, which repeats the same feature history for sibling runs.

## Reuse

- F2 `gateEvents.forGate`, event schema, `FeatureRef.key`, and gate-document path identity. No migration or new persistent table is required.
- `refFor` for feature resolution; `featureStage` and existing CLI/MCP adapters for one stage response shape.
- `renderGateAudit` for the established human-readable vocabulary, after factoring out shared event derivation.
- Existing `Ctx.store` in status and the configured shared store path in feature stage. No new dependency, environment read, model run, or service is required.

## Interfaces

`featureAudit(store, ref): FeatureAudit | undefined` is the read-only shared interface for F6, F7, and F8. Its frozen JSON fields are:

| Shape | Fields and values |
| --- | --- |
| Finding | F2 `GateFinding`: `{text, blocking, reason?}`. Preserve `text`, boolean `blocking`, and the optional blocking `reason` without converting them to display prose. |
| Round | `{round_number, findings, verdict, strongest_objection?, same_runtime?, failure_reason?}`. `verdict` is `approved`, `blocked`, or `failed`; stored `approve` maps to `approved`. A failed round has `failure_reason` and omits critic-only `strongest_objection` and `same_runtime`; its `findings` may be empty. `failure_reason` is absent for approved and blocked rounds. |
| Escalation | `{author_position, critic_position, open_blocking_findings, strongest_objection}`, with `open_blocking_findings: string[]`. |
| Gate | `{stage, path, rounds, verdict, escalation?, human_verdict?, human_reason?, human_path?}`. `stage` is `hld`, `qa-plan`, or `plan`; `path` is repository-relative. `rounds` stay in event order. Current `verdict` is the latest human verdict when present, else the latest round verdict, else `escalated` when an escalation exists. `human_verdict`, when present, is `approved` or `changes-requested`; `human_reason` is the stored reason. `human_path` is emitted only as `true` after the gate enters that path. |
| FeatureAudit | `{feature_key, gates}`. `gates` contains only reportable gates in `hld`, `qa-plan`, `plan` order. |

Use optional fields only where the table permits them; no placeholder `null`, empty audit, or invented critic evidence. Keep `feature_key` with the object so F7 can capture it before worktree removal and F8 can label the PR section without re-resolving a path. The renderer may continue to show event details such as author revisions that are outside this structured contract.

`feature stage` adds `audit?: FeatureAudit` to the existing `StageReport`. Its existing envelope order is `ref`, `track`, `stage`, `docs`, `userVisible`, `openTasks`, `blocking`, `reason`; append `audit` last only when present. `ref` remains the `FeatureRef` object and each `docs` entry retains `type`, `path`, `status`, and `changed`. CLI prints its existing JSON serialization; MCP returns the same structured report. `status` returns a promise of its existing union: the unfiltered object gains `audits?: FeatureAudit[]`, while filtered `StatusRow[]` gains `audit?: FeatureAudit` on the first row for each feature only. `ids: []` retains the existing unfiltered behavior; `active: true` remains filtered. No `audits` key or row `audit` key is serialized for a feature with no reportable records.

Boundaries and invariants: identity is the exact F2 `(feature_key, stage, doc_path)` tuple; use repository-relative paths under `ref.folder`. One feature audit appears once per status response even if many runs share a cwd or key. Historical evidence stays attached to its gate and in stored order. Audit reads are side-effect free, and an audit never authorizes `feature approve`; F2 still validates the current document revision hash. Issue-numbered branches such as this worktree's `feat/267-...` do not resolve through current `refFor` and therefore produce no audit. This is a known limitation of the chosen resolution rule, not an F6 branch-parser change.

Test-first implementation should cover `test/feature/audit.test.ts` for the exact frozen fields and omissions: approved, blocked, failed with `failure_reason` but no critic evidence, human verdict precedence, escalation, event order, and no-record projections, plus parity with `gate-doc.ts`; `test/feature/surface.test.ts` and CLI/MCP feature-stage tests for the full F6 field set, `audit` appended last, and byte-for-byte unchanged no-record output; and `test/dispatch/status.test.ts` for unfiltered deduplication, first-row-only filtered output, multiple features, non-feature cwd, no records, and all prior status fields. Seed with `test/helpers/gate.ts` and `test/fixtures/gate-verdict.json`. Run targeted files with `npm run test:file -- <files>` and the final suite with `npm run test:quiet`.

## Data flow

1. F2 appends round, revision, escalation, and human-path events to the shared store. Its stage document contains a readable rendering of those events.
2. `featureAudit` reads the three plan-gate identities for a resolved feature, uses shared pure derivation, and returns the ordered structured evidence or `undefined`.
3. `featureStage` resolves the requested/current feature through `refFor`, derives workflow state, reads the optional audit, and returns one report to CLI or MCP.
4. `status` builds its existing rows, uses each included run's cwd with `refFor`, and adds one audit per feature in the mode-specific location. F7 can later capture the same projection before worktree removal; F8 can render the same projection into its marked PR section.

## Failure handling

- Non-feature cwd or `refFor` `not_found`: omit audit for that run. A bad or missing worktree should not make ordinary status unavailable. Catch resolution failures at this optional-enrichment boundary; keep existing status calculations and errors unchanged.
- No reportable F2 events: return `undefined` from the projection and leave both commands' serialized output unchanged.
- Store unavailable, corrupt event, or unsupported event version: do not emit a misleading partial verdict. Surface the existing store error for an explicitly resolved feature-stage request; for status, omit audit for that feature and preserve the base status response. Tests should distinguish absence from corruption.
- A run with no attempts yields no status row today; it also yields no audit row. Duplicate cwd or feature keys use cached results for this call. Missing stage documents do not prevent projecting stored events because the record is keyed by known feature-folder paths.

## Risks

- **Async status signature:** direct callers and tests currently expect a synchronous return. CLI/MCP adapters and all test call sites must move together. Preserve output and unknown-id semantics in regression tests.
- **Shared derivation:** changing `gate-doc.ts` can alter the approved F2 audit text. Use F2 fixtures to verify renderer output before and after extraction, including `approve` mapping, same-runtime wording, and escalation.
- **Identity and attribution:** F2's exact document paths and `Run.cwd` must match the resolved feature folder. Tests need two features and sibling runs to catch cross-feature leakage and repeated audits.
- **Branch coverage:** canonical `feat/<prd>-f<n>-<slug>` resolves; issue-numbered branches do not. Broader branch resolution belongs in a separate change to `refFor` if the product later needs it.
