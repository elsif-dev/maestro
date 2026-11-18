# In-flight plan gates switch at the next gate
**Status:** Approved
**Feature:** F12 In-flight plan gates switch at the next gate (#273)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@9f18d2e328527ea17c1751cefbc33a4ebceade67
**User-visible:** yes — `feature gate` directs an already-open plan gate to a person, and `feature approve` accepts that person's verdict; CLI/MCP output and the controller's ask change.

The approved PRD's F12 acceptance criteria and its F1, F2, F4, F5, and F13 sections set the behavior. The approved F12 [UX document](ux.md) and its terminal mockups settle the human ask, CLI labels, error code, and audit presentation used below. Verified project facts: F1 parses `workflow.auto_approve`; F2 stores gate events by feature, stage, and document path, hashes documents without Status and the generated audit, and already exposes a `preOptInClassification` approval seam; F4's shared `critic-gate.md` routes `GateResult` actions. `feature gate` currently launches the critic for any listed stage, and `recordHumanVerdict` currently refuses a gate without escalation or `human_path`. `checkPath` reads the working tree, so it cannot validate a historical commit. The choices below define new behavior, not present implementation.

For sign-off, use a disposable git repository and isolated SQLite store. Seed valid Draft HLD, QA-plan, and plan documents and matching sibling inputs; create commits with controlled commit dates on either side of a committed config opt-in. Also exercise an uncommitted config opt-in using an injected clock, a persisted load event, and a simulated restart. Stub reviewer dispatch so a pre-opt-in gate proves it launched no critic, then let the next gate launch one. Supply a throwaway human decision through `feature gate-verdict`. No account, external service, port, or model CLI is needed. The config setting is the flag. Reset by deleting the temporary repo and store. Include an already Approved document to confirm its approval commit is retained.

## Decisions

### Classify from git history and one persisted first-load observation

Add a shared `src/feature/opt-in.ts` classifier for `hld`, `qa-plan`, and `plan`. Recompute on every gate, verdict, and approval call; do not persist a per-gate classification. For the resolved config source checkout, inspect reachable commit history of `.maestro/config.yml` and find the earliest commit whose *committed contents* parse successfully and list that stage. Use that commit's committer timestamp as its opt-in moment. If the effective config lists the stage but that listing is not committed in the source checkout, capture the first successful config load that listed it with an append-once `opt_in_load` event and injected `Clock` time. Persist the observation before the loaded config can drive a gate; a failed append must fail the gated operation. Compare all available committed listing and load evidence by timestamp and use the earliest. A later removal and re-addition does not reset the first opt-in moment. Do not infer opt-in from a local override that cannot legally set this key; classify the same effective value that F1 loads.

Store the load observation in F2 `gate_events` under a project-scoped config identity: stable main-checkout project key, stage, and `.maestro/config.yml` path. Use a stage-specific unique key (`opt-in-load:<stage>`), event type `opt_in_load`, version 1, `at` equal to first load time, and payload containing the config source and content digest for audit. It has no document revision hash. The identity must be shared by worktrees of the same project but not by unrelated projects using one store. An event is evidence of first load, not permission to gate a stage after the current config removes it. The config loader should expose a narrow post-validation observer with injected store/clock at runtime composition; preserve a pure loader for callers without a store, but gate entry points must ensure the observation is recorded before using uncommitted opt-in. `featureApprove`'s second config load and the CLI's gate config load must not create later duplicate moments. This is a new integration requirement; the current `loadConfig` has no such observer.

Rejected: a cached boolean on the feature, config file mtime, or a one-time startup scan. Those cannot reconstruct the boundary across restarts and can take an already-open ask away after a reload.

### Read the earliest ready-form stage commit from its own snapshot

For the normalized feature document path, walk reachable git commits that change the document in chronological ancestry order. Read the document with `git show <sha>:<path>` and run a text-based `checkDoc(parseDoc(path, text), context)` API that supplies the same roles and existence/scenario inputs as `checkPath`, but from that same commit. In particular, a plan's `qa-plan.md` scenarios and referenced sibling files must come from the candidate commit, not the current working tree; missing sibling content fails that candidate. A candidate is ready only if the check has no findings and Status is Draft (the PRD's “not Approved” under the existing Draft/Approved schema). Take the earliest ready candidate's committer timestamp. Scan later commits only until the earliest is found; do not let a later edit move the ready time. Git failures, unavailable objects, invalid historical config, or an unreadable store must return a structured classification failure and block critic dispatch and approval rather than silently choose the critic path.

Also inspect every `gate_start` event for this feature/stage/document and take its earliest `at`. The gate is open before opt-in if either earliest ready commit or earliest start event is strictly earlier than the opt-in moment. Preserve both candidate timestamps so F5 can later take the earlier pre-opt-in ready time. Equal timestamps are not “before”; test that boundary. For a committed opt-in use the commit's timestamp, not the time a process later loads it. For a load event use its stored millisecond time. Avoid changing Git's committer dates in production; controlled dates are only a fixture technique.

Rejected: `checkPath` on the live document, the first document commit regardless of validity, or current working-tree existence. All three can misclassify a draft that was made ready only after opt-in.

### Route the old ask before reserving a critic

`stepFeatureGate` validates stage, document path, and current document shape, then classifies before acquiring a critic attempt or dispatching. For open-before-opt-in return a new action `pre_opt_in_ask` with the existing envelope plus `entry_reason:'pre-opt-in ask'`, `ready_at`, `opted_in_at`, and current `revision_hash`. Serialize the two timestamps as UTC ISO 8601 strings, matching the approved [gate mockup](mockups/pre-opt-in-gate.txt); keep millisecond instants internally for comparison. It launches no critic, consumes no round, and is stable on repeated calls. This distinct action prevents F4's ordinary `human_path` wording from implying a failed critic. After a matching human approval, the gate can return `approved`; after a change request it keeps returning `pre_opt_in_ask` for each revised hash until the person approves. Existing `escalation`/`human_path` state takes precedence if a critic already took this gate, so adoption cannot interrupt an active review. An already Approved unchanged stage short-circuits without a new verdict, audit rewrite, or approval commit. The next stage is classified independently and, absent pre-opt-in evidence for that stage, uses F2/F4.

For new listed gates, `feature gate` must append a revision-bound `gate_start` when accepting the ready submission, before the first critic reservation. Use a unique key derived from stage path and F2 revision hash; a repeated submission of the same hash retains its first time. This is required by the PRD's F5 readiness contract even though F5's recorder does not exist yet. For a pre-opt-in ask, an existing earlier event is read, not replaced; if no event exists, its historical ready commit supplies F5's start. Do not backdate a new event to a commit timestamp.

Rejected: returning ordinary `human_path` without source data, or asking the critic first and switching after its result. Both obscure the adoption reason and violate the already-open ask rule.

### Admit only a classified pre-opt-in human verdict and bind it to the current revision

Pass the same classifier into `recordHumanVerdict` and the `preOptInClassification` seam in `requireGateEvidence`; `featureGateVerdict`, `featureApprove`, and `featureGate` must use identical current config and history semantics. `recordHumanVerdict` accepts a fresh human verdict without F2 escalation only when the classifier says open-before-opt-in. Store `human_verdict` with `source:'pre-opt-in ask'`, `path_reason:'pre-opt-in ask'`, `reason` containing the person's actual rationale, `ready_at` and `opted_in_at` from the classifier, and `revision_hash` from the current `revisionHash`. Do not overwrite the person's rationale with the path reason. Keep the existing mandatory rationale for `changes-requested`. For an ordinary listed critic gate, a direct human verdict still returns `verdict_not_eligible`. `requireGateEvidence` must require the classified path *and* the matching source and current hash; a forged source string by itself is insufficient. A later doc edit invalidates approval for the old hash and returns the revised document to the same person. Extend the F2 audit projection for this source to show human verdict, source, path reason, person's reason, matching hash, `Ready at`, `Opted in at`, and `Critic rounds: none`, as in the approved [audit mockup](mockups/pre-opt-in-audit.txt). The audit block stays outside the F2 revision hash.

F5 can consume the event's human-path source, gate identity, hash, and F12's historical ready timestamp, then subtract that from the approval commit time. F12 need not compute or persist wait duration. If no pre-opt-in classification exists and no `gate_start` exists, F5 omits that gate rather than reporting zero.

Rejected: treating any `human_verdict` with `source:'pre-opt-in ask'` as sufficient evidence. Without independent classification, a caller could bypass the critic on a newly opened gate.

### Teach the controller the explicit human action

Update `plugin/skills/feature-start/critic-gate.md` to handle `pre_opt_in_ask`: open the existing stage document page, then state “This plan was ready before this stage was opted in for critic review. Its existing ask stays with you.” and ask “Approve this plan, or request changes?” with “Approve (Recommended)” and “Request changes” options for the plan stage. Use the corresponding document name for HLD and QA plan. On approval, call `feature gate-verdict` with the person's reason, then `feature approve` only after a matching verdict. On changes, resume the author with the feedback, re-check, and state “This revised plan is ready for your decision. The critic was not dispatched.” before repeating the same choice for the revised hash. Do not dispatch a critic. These words and sequence follow the approved [approval](mockups/pre-opt-in-approval.txt) and [revision](mockups/request-changes-loop.txt) mockups. The HLD, QA-plan, and plan stage files can continue delegating all listed actions to this shared file if their `Gate` sections already do so; edit a stage file only where needed to make the new action reachable and preserve the unlisted fallback and the plan's existing feedback wording. Keep the prompt's stage headings and pinned opt-out questions intact.

Rejected: three independent copies of the new flow in stage prompts. They would drift from the one CLI/MCP action contract and increase the chance of a critic launch on one stage.

## Reuse

- F1's schema and `loadConfig` result provide the authoritative current list; the new observer is attached after validation.
- F2's `gate_events`, `appendOnce`/`forGate`, `revisionHash`, `recordHumanVerdict`, and audit renderer hold durable evidence. No new table or migration is needed.
- `parseDoc`, `checkDoc`, and `checkPath` provide the document rules; the historical adapter supplies snapshot inputs rather than duplicating validation.
- `featureApprove` in `surface.ts`, `requireGateEvidence` in `approve.ts`, and F4's shared `critic-gate.md` are the existing wiring points.
- `history.ts` shows the project's `git` invocation pattern; the new scan belongs in a focused helper with injectable git and clock inputs for tests.

## Interfaces

| Surface | Contract |
| --- | --- |
| `classifyPreOptIn` | Inputs: repo root/config source, feature key, stage, normalized doc path, current list, event reader, roles, git adapter. Returns `{kind:'pre_opt_in', readyAt, optedInAt, source}` or `{kind:'normal'}`; errors fail closed. Recomputed per call. |
| Config load observation | After successful validation of an uncommitted listed stage, append one `opt_in_load` event per project/stage with injected time. A gate operation may not use that config until persistence succeeds. |
| `feature gate` / `feature_gate` | Adds `action:'pre_opt_in_ask'` with current hash, `entry_reason`, and ISO UTC `ready_at`/`opted_in_at`. CLI labels are `ACTION`, `ENTRY REASON`, `READY AT`, `OPTED IN AT`, `REVISION HASH`, `CRITIC: not started`, and `NEXT: show the plan to the person and ask for approval or changes` (with the stage name substituted). No `critic_run_id`; no reviewer dispatch. Existing actions retain their meanings. |
| `feature gate-verdict` / `feature_gate_verdict` | Existing command and fields. A classified pre-opt-in ask accepts a human verdict and stores source/path reason `pre-opt-in ask` plus current revision hash. Fresh critic gates still refuse it. |
| `feature approve` | Calls the same classifier through `preOptInClassification`; requires a matching human verdict or normal F2 evidence. Existing Approved commits remain unchanged. |
| Classification error | New `GateError` code `pre_opt_in_classification` for unavailable git history, historical snapshot, config observation, or gate store. CLI prints `ERROR [pre_opt_in_classification]` and the cause, plus that no critic or human verdict proceeded; MCP retains the structured code. |
| F5 handoff | `gate_start` for each new submitted revision, or historical ready commit for a pre-opt-in ask; `human_verdict.source` and its ready/opt-in instants identify the human-path cohort. |

The `gate_events` schema and CLI/MCP command names stay unchanged. Normalize the stage path once at the surface boundary, and reject absolute or escaping paths before history access. The config-load event uses a project identity; plan gate events use their existing feature identity. A pre-opt-in classification is permission for the human path only while the current config still lists that stage.

## Data flow

1. Load validated config. If an effective listed stage is not yet committed, append or read its first `opt_in_load` event before gate use.
2. On `feature gate`, resolve and check the current stage document. Read the earliest committed config listing and persisted load moment, the earliest ready-form document commit with same-snapshot siblings, and any `gate_start`. Classify this stage.
3. If pre-opt-in, return `pre_opt_in_ask` and preserve the existing ask. Record the person's verdict against the current revision hash; an approval allows `feature approve` to stamp and commit. Changes return to the person after revision.
4. Otherwise append the revision's `gate_start`, run F2's critic engine, and follow F4's usual actions. Reclassify at verdict and approval; do not trust the controller's prior action alone.
5. F5 later reads the source and ready evidence to report approval-commit minus ready time in the human-path cohort. The next listed stage starts with its own classification.

Invariants: a pre-opt-in gate consumes zero critic rounds; a direct human verdict cannot unlock a normal critic gate; timestamps and first-load events do not move on retries; no current prose edit can rewrite historical readiness; every approval verdict matches the document's F2 hash; already Approved commits remain intact.

## Failure handling

- Git scan, snapshot check, config parse, or event-read failure: return `pre_opt_in_classification` with a concrete cause before critic dispatch or human verdict. The controller reports that neither action proceeded, restores the source, then retries `feature gate`; it must not guess from the working tree. The approved [error mockup](mockups/errors.txt) gives the CLI form.
- First-load append failure: refuse use of an uncommitted opt-in until the event is persisted. A retry with the same unique key recovers the original time.
- A ready-form document committed with equal timestamp to opt-in: classify as normal, since the PRD requires strictly before. Tests should cover timestamp ordering and equality.
- Document changes between classification and verdict/approval: reclassify and recompute `revisionHash`; a stale verdict returns `stale_hash` or `gate_evidence` and never approves the newer text.
- An already running critic attempt when an earlier ask is discovered: retain the recorded critic/human-path state for that gate and surface it; do not launch another critic or silently discard its record. Flag this exceptional history for operator review.

## Risks

- Git commit timestamps can be nonmonotonic or equal. The PRD defines a dated boundary, so tests must freeze committer times and cover equal times; implementation should expose both evidence timestamps for diagnosis.
- A force push, shallow clone, or missing historical sibling can remove evidence. Fail closed on incomplete history rather than treating missing data as proof that the gate opened later; document the need for sufficient local history in setup guidance if encountered.
- Config can be loaded through several entry points. An observer attached only to `featureApprove` would miss the first load; map all production `loadConfig` sites that can use this setting, then test first load, repeated load, and restart against the shared store.
- `checkDoc`'s historical context must faithfully resolve roles, references, and plan scenarios at the candidate commit. Test a plan that becomes valid only after `qa-plan.md` changes; a live-file lookup would falsely backdate readiness.
- `requireGateEvidence` currently accepts a pre-opt-in source string without requiring classification. Close that bypass in F12 and cover a forged-source normal gate in tests.
- F5 has not shipped. The `gate_start` event key, timestamp, identity, and human verdict source are the minimum contract it needs; test their persistence even though wait reporting is deferred.
