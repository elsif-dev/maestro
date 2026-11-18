# In-flight UX keeps the path it started
**Status:** Approved
**Feature:** F13 In-flight UX keeps the path it started (#274)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2
**User-visible:** no — this preserves the existing approval path for work in flight and adds a path field to existing CLI/MCP UX-start output; it adds no screen or new user decision.

F13 implements the approved PRD's adoption rule without a new persisted path marker. Verified in this worktree: F10's `startUx` always writes `gate_start`; feature UX approval always hashes renderables when events are available; `deriveStage` checks F10 evidence only when an event exists; `f2-ux.md` calls UX start unconditionally. F10's approved [architecture](../F10-feature-ux-approval-on-the-rendered-page/architecture.md) and [UX document](../F10-feature-ux-approval-on-the-rendered-page/ux.md) define the rendered route. The F13 folder has no UX document. The exact classification of an event and a stray renderable together follows the chosen approach below; it is an architectural rule, not a fact of today's code.

## Decisions

### Derive one stable UX path from durable evidence and existing artifacts

Add one shared `uxPath` classifier in `src/feature/ux-gate.ts` returning `'rendered' | 'prose' | 'new'`. For the normalized repository-relative `ux.md` path, read `store.gateEvents.forGate(featureKey, 'ux', docPath)` first. Any `gate_start` or `ux_approval` event wins and returns `rendered`; otherwise, an existing `ux.md` or a nonempty recursive `listRenderables(<folder>/mockups)` returns `prose`; otherwise return `new`. An `ux_approval` without `gate_start` still proves rendered approval. The event-first rule means a stray mockup added after a rendered start cannot switch that feature to prose. A feature with mockups but no `ux.md` is prose and remains at UX until it creates and approves `ux.md` under the prose flow. A prose feature reopened by changing `ux.md` to Draft remains prose because the document still exists.

Keep the classification logic pure by separating acquisition of `rows`, `hasUxDoc`, and `hasRenderables` from the priority decision; a thin `uxPath` adapter can read the store and filesystem. Reuse the same acquisition and pure decision at UX start, approval, and stage derivation. The helper must not append events or write documents. Normalize paths exactly as the gate identity does; resolve the feature folder from `FeatureRef`, not an arbitrary external path. `listRenderables` includes only lowercase `.html`, `.htm`, `.txt`, and `.ansi` files recursively. A missing mockups folder is an empty set; a symlinked or unreadable tree should be treated as an error when it prevents reliable classification, rather than as proof of an empty set.

Rejected: a new path column, sidecar marker, or separate heuristics in each caller. They add state or let callers disagree about a feature's path.

### Fail closed when path evidence cannot be read

The event read is mandatory before any filesystem-based classification. If the store is unavailable, `forGate` throws, or the gate-events capability is absent, return a structured `store_unavailable` error from UX start and approval without recording a start or approval. In `deriveStage`, a throwing reader blocks at stage `ux` with `ready:false` and reason `UX gate store unavailable`; it must not advance or treat the failure as an empty event list. A successful read returning `[]` is a valid empty event history. Keep `deriveStage`'s optional reader parameter for direct unit tests. Verified production callers already pass `gateReaderFromStore(...)`: `src/feature/tracker.ts`, `surface.ts`, `finish.ts`, `start.ts`, `src/pr/gates.ts`, and `src/serve/server.ts`. F13 needs no caller rewiring for stage reads; it changes the handling of a throwing reader inside `deriveStage`. Preserve F10's rule that an unreadable rendered tree blocks readiness.

Rejected: catching a store error and choosing prose from `ux.md` or mockups. That could change a rendered feature's approval semantics during an outage.

### Make UX start report the selected path

`feature ux-start` and MCP `feature_ux_start` return `path: 'prose' | 'rendered'` in the success result and print the path in CLI text. If classification is `prose`, return the path with no `gate_start` write; repeated calls remain prose and need no timestamp. Model the prose result as `{feature, stage:'ux', path:'prose', created:false}` with no `startedAt`, keeping the existing rendered timestamp contract only where an event exists. If classification is `new`, call the existing idempotent `startUx`, then report `path:'rendered'`. If already `rendered`, reuse `startUx` so an existing `ux_approval` without a start gains its idempotent marker, and report `rendered`. Preserve the first stored start time on repeats. The CLI and MCP adapters expose the shared surface result, including the existing store-error shape.

Verified by searching `src/` and `plugin/`: no in-repo consumer reads `startedAt` from the UX-start result. `src/cli/main.ts` assigns that result to its generic output value; `src/mcp/tools.ts` passes it through; `f2-ux.md` calls UX start but reads no timestamp. The other `startedAt` references belong to session markers, throughput, or unrelated records. Preserve the rendered timestamp for external consumers and make its absence explicit on the prose shape.

Rejected: recording `gate_start` for prose on entry. That event is rendered-path evidence and is the current cause of in-flight prose work switching paths.

### Apply the appropriate approval contract without rewriting old commits

In `feature approve` for feature `ux.md`, classify before hashing or starting. The `rendered` and `new` paths retain F10's check, `hashRenderables`, idempotent start, commit, rehash, and `ux_approval` event. The `prose` path uses the existing document check, Status change and approval commit, with no renderable hash, UX start, or UX approval event. An already Approved prose document with an unchanged valid approval commit remains idempotent. If a prose `ux.md` is reopened to Draft or edited and later approved again, it gets a plain new approval commit and still no `ux_approval` event. Existing approval commits for UX or any other stage are never changed or reconstructed. Keep the stored `ux_approval` payload and operation key unchanged for rendered approvals.

Rejected: requiring every historical Approved `ux.md` to have a digest or silently backfilling one. Either would revoke or alter a legitimate prose approval.

### Gate stage readiness by the same classification

In `deriveStage`, retain the `ux.md` Approved and `changedSinceApproval` checks for every user-visible feature. On `prose`, an Approved, unchanged document is ready even without a hash event; a Draft or changed document returns to UX. On `rendered`, apply F10's incomplete approval, digest, and drift rules using the latest `ux_approval`, including an unreadable tree failure. On `new`, the missing `ux.md` leaves the feature at UX until it starts the rendered path. On a throwing reader, return stage `ux`, `ready:false`, and reason `UX gate store unavailable`. Existing production callers supply the reader; retain the optional parameter for unit tests.

Rejected: applying F10 readiness only when a hash exists, or applying it to every Approved UX document. The first could advance an incomplete rendered gate; the second would revoke prose approvals.

### Branch the feature-start UX instructions on the reported path

Keep `plugin/skills/feature-start/stages/f2-ux.md` short. On entry call UX start once and branch on its returned `path`. For `prose`, keep the existing `ux.md` authoring, check, pane approval, change-request, and `feature approve` flow; do not require a rendered page or mockup set. For `rendered`, follow F10's designer brief, `open_page` URL, pane question, and approval flow. A failed UX start stops dispatch and approval until the store is available. The skill should use the path field, not reimplement artifact detection.

Rejected: having the controller infer a path from file names. That would bypass the durable event precedence and diverge from CLI/MCP behavior.

## Reuse

- F10's `gate_start` and `ux_approval` events in `gate_events`, `store.gateEvents.forGate`, normalized gate identity, `startUx`, `recordUxApproval`, and `uxReadiness` remain the rendered authority.
- `src/ux/renderables.ts` supplies recursive `listRenderables` and existing exact-byte hashing. `src/feature/approve.ts` and `src/feature/history.ts` retain document checks and approval commits.
- `src/feature/surface.ts` is the common CLI/MCP boundary; `deriveStage` remains the readiness boundary; F10's rendered page and pane ask remain unchanged on that path.

## Interfaces

| Surface | Contract |
| --- | --- |
| `uxPath` | Given feature folder, normalized doc path, event reader, and artifact observations, returns `rendered`, `prose`, or `new`; event read errors propagate. No writes. |
| `feature ux-start` / `feature_ux_start` | Adds `path:'prose'|'rendered'`. Prose success has `created:false` and no `startedAt`; rendered success preserves `created` and ISO `startedAt`. Store failure keeps structured `store_unavailable` and no success path. |
| `feature approve <folder>/ux.md` | Prose returns the existing approval result without `ux_approval`; rendered/new returns F10's `ux_approval:{digest,files}` after durable evidence. |
| `feature stage` and consumers | The prose path uses document approval only; rendered uses F10's incomplete/drift reporting. Store failure blocks or errors and never appears as prose. |
| Feature-start skill | Branches on the UX-start `path` field; it has no independent classifier. |

No new configuration, database schema, or migration is needed. The only new machine-readable field is the UX-start path; callers should tolerate the absence of `startedAt` on a prose result. The gate event identity and payload formats stay as F10 defined them.

## Data flow

1. Resolve a feature ref and folder; compute the repository-relative `ux.md` path. Read ordered gate events. Observe `ux.md` existence and the recursive renderable set, then classify with event precedence.
2. UX start reports `prose` without a write, or starts/reuses F10's durable rendered gate and reports `rendered`. The controller follows that returned path.
3. UX approval classifies again, checks the document, and commits using either the prose document flow or F10's hash-and-event flow. The path can change from `new` to `rendered` only by the gate start created for that choice; prose artifacts never create that event.
4. Stage derivation reclassifies from durable evidence and current artifacts, then checks the appropriate approval contract. An existing prose approval remains valid when its document is unchanged. A rendered approval remains subject to mockup drift.

Invariants: event evidence outranks files; prose approval never creates a rendered event; rendered approval always has durable hash evidence; no stage advances on an unreadable store; no existing approval commit is rewritten. The classifier applies only to feature UX, not the separate F11 ux-review settlement path or plan gates.

## Failure handling

- Store open/read/capability failure: UX start and approval fail before mutation; a throwing stage reader blocks at UX with `ready:false` and reason `UX gate store unavailable`. Retry after the store recovers; no path guess is cached.
- Unreadable or unsafe `mockups/`: classification fails if it cannot establish whether renderables exist. On a rendered path, F10's hash/readiness failure remains a UX blocker. A genuinely absent folder counts as empty for classification.
- Renderable bytes change during rendered approval: F10 refuses success and does not record mismatched evidence. If the commit happened before event append failed, the durable start keeps stage at UX until a safe retry.
- A prose `ux.md` reopens to Draft or changes after approval: the document readiness check returns to UX, while path classification stays prose. A feature containing only renderables also stays prose and cannot advance until `ux.md` is approved.

## Risks

- **Artifact precedence is a policy assumption.** The approved F13 criterion calls existing artifacts a started path but does not distinguish a later stray file from the original start. The chosen event-first rule is necessary to keep F10 starts stable. Test an event plus a stray mockup and a lone `ux_approval` event.
- **Implicit prose classification depends on retained artifacts.** If someone deletes every prose artifact before any approval, the feature becomes `new` and enters F10. This follows the derived-state choice; there is no durable prose marker. Test this boundary and document it for maintainers if it proves surprising.
- **Store reliability becomes part of stage reads.** An unavailable reader may keep status and automation at UX during a database outage. Test `deriveStage` with a throwing reader and with a reader that returns `[]` to distinguish outage from no events; existing production reader wiring is sufficient.
- **Compatibility of UX-start output.** No in-repo consumer reads the UX-start `startedAt` field, but external callers may. Preserve it for rendered starts and cover the timestamp-free prose shape in CLI and MCP tests.

Key assumption tests: `test/feature/ux-gate-store.test.ts` covers event precedence, no-event prose from `ux.md` or nested renderable, empty/new, repeated starts, and store failure; `test/feature/stage.test.ts` covers Approved prose continuity, Draft/changed prose, incomplete rendered evidence, drift, and unavailable store; `test/feature/approve.test.ts` and `test/feature/feature-approval.test.ts` cover plain prose approval without hash/event, rendered approval with evidence, an existing approval commit left intact, and CLI/MCP path output. Use temporary feature folders and the existing fake store; no model CLI or cmux is needed.
