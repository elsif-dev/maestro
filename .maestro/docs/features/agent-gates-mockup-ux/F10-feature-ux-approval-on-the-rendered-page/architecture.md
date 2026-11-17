# Feature UX approval on the rendered page
**Status:** Approved
**Feature:** F10 Feature UX approval on the rendered page (#271)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2
**User-visible:** yes — the controller's UX prompt, the served mockup indexes, and the `open_page` feature URL change what the person sees and approves.

The approved F10 [ux.md](ux.md) at `2377a17` and all frames in [mockups/](mockups/) define the visible command, page, and failure states. The approved F9 architecture and UX document establish the terminal-panel behavior; this design uses F9's served `.txt` and `.ansi` frames. Verified in this worktree: `deriveStage` checks the approval commit for `ux.md` but no mockup bytes; `approve` checks, stamps, and commits `ux.md`; feature mockup listing is flat, while the `/ux/<slug>/` listing comes from `ux.md`; `open_page` resolves `kind: 'ux'` only for a UX slug. F2's controller confirmed a nullable `revision_hash` column for every stage, a caller-supplied per-gate `op_key` on `appendOnce`, and ordered `store.gateEvents.forGate(featureKey, stage, docPath)` reads. These are agreed integration contracts; exact TypeScript signatures remain unverified until F2 Task 2 lands.

For sign-off, QA needs a disposable feature worktree with a valid architecture, a short `ux.md` index, nested HTML, `.txt`, and `.ansi` files including an error frame, and one non-renderable asset. Snapshot files live under `versions/` as ordinary UX history. Use a local `maestro serve` instance or the server test harness; a fake opener can capture the returned `open_page` URL. Seed an isolated shared SQLite store for a new UX approval and a separate legacy Approved `ux.md` without `ux_approval`. Exercise the pane ask from `f2-ux.md`, the hybrid listing on both routes, a nested file edit/add/remove, an invalid index reference, a repeated UX start, a locked-store error, and a digest change during approval. No test account, flag, external service, model CLI, or cmux session is needed. Reset by deleting the disposable worktree and database and stopping the local server.

## Decisions

### Define one recursive renderable set and a canonical digest

F10 adds `src/ux/renderables.ts` with `listRenderables(mockupsDir): string[]`, `hashRenderables(mockupsDir): { files: { path: string; sha256: string }[]; digest: string }`, `diffRenderables(recorded, current): { added: string[]; changed: string[]; removed: string[] }`, and `validateIndexRefs(...)` returning a finding for each bad reference with its source line and named path. `listRenderables` returns sorted, POSIX-style paths relative to `mockupsDir`, recursively including regular `.html`, `.htm`, `.txt`, and `.ansi` files only. Use lowercase extensions as the explicit contract; F9 already treats route extensions in lowercase. Reject or skip symlinked roots, directories, and files consistently with `src/ux/versions.ts` and `src/serve/server.ts`: approval and hashing fail closed on a symlink or unreadable tree, while served indexes omit unsafe entries and never follow them. The same file set drives both indexes and both F10/F11 hashes. `versions/`, `reference/`, CSS, images, and metadata are outside `mockups/`'s renderable set.

Hash each file's exact bytes with SHA-256. Build the aggregate SHA-256 from the sorted path/hash pairs using an unambiguous UTF-8 encoding (version marker plus length-prefixed path bytes and raw 32-byte hash per entry); define and freeze that encoding in a fixture shared with F11. The `files` array records lowercase hex hashes, and `digest` is lowercase hex. Path and file-set changes alter the digest even when bytes match another file. A missing `mockups/` directory is an error for approval, and a zero-file folder fails UX validation; it cannot become an approved empty gallery.

`diffRenderables` compares the recorded per-file `{path,sha256}` list with the current list by path, then sorts each output. It prefixes display paths with `mockups/`: only in current is `added`, in both with different hashes is `changed`, and only in recorded is `removed`. The digest detects drift; the per-file list explains it. An aggregate digest alone cannot produce the stage frame's named changes.

Rejected: hashing only links in `ux.md`, a Git tree hash, or a textual concatenation without length boundaries. Those would miss unlinked artifacts, depend on Git staging, or make the digest ambiguous.

### Validate every index reference before approval or settlement

`validateIndexRefs(...)` examines each `mockups/...` reference in the `## Screens and states` index, including malformed references that the current `MOCKUP_RE` silently misses. It returns `{path, line, message}` findings with `path` equal to the bad `mockups/...` reference, matching the approved check frame. It reports the precise path for missing files, traversal or an absolute/path-escaping form, a symlinked component, and a non-renderable extension. Validate path segments before joining, then check containment and regular-file status without following symlinks. Keep `ux.md` and the required `Flows`, `Screens and states`, and `Accessibility` sections; make it a short index of the rendered screens and frames. Wire this validator into both `src/feature/check.ts` and `src/ux/check.ts`, preserving each check's existing section and metadata rules. `feature approve` already runs the feature check first. The existing `MOCKUP_RE` may remain for labels, but cannot be the sole validation parser because its allowed-extension suffix prevents it from seeing an invalid reference.

Rejected: letting a valid reference regex define validity. It hides the exact invalid paths that F10 and F11 require checks to name.

### Store feature UX approval in F2's durable gate record

After `feature check` succeeds, `feature approve <folder>/ux.md` computes `hashRenderables` before any Status write or commit. It ensures the idempotent UX `gate_start` exists, including when called directly without the prompt, then stamps and commits `ux.md` through the existing flow. Rehash after the commit; only if the digest still matches, append one versioned `ux_approval` event with payload `{digest, files:[{path,sha256}]}` using F2's `store.gateEvents.appendOnce` with `op_key = ux_approval:<approval commit sha>`. `appendOnce` returns the first row for a repeated key and preserves its original timestamp. The gate identity uses `FeatureRef.key`, stage `ux`, and the normalized repository-relative `ux.md` path; F2's stage column is free TEXT validated in code, so `ux` is legal. The shared main-checkout `.maestro/maestro.db` makes the event survive worktree and controller restarts. F10 adds no migration. A repeated approval of the same commit and digest is idempotent; a later explicit approval after an artifact change appends a new event. The event is approval evidence, not a substitute for the explicit pane decision in `f2-ux.md`.

The feature approval surface opens or receives the shared `Store` and passes it into `approve`; a narrow gate-events dependency is sufficient for tests. Approval does not open a second store implicitly. The operation key binds one event to the approval commit, while the payload remains the F10 `{digest, files}` contract.

The approval operation rehashes immediately before committing and again before recording evidence; any difference refuses success. If the commit succeeds but event append fails, the `gate_start` marker makes the approval incomplete and readiness fails closed until retry records the event for that exact approval commit and unchanged digest. The latest `ux_approval` event, not an arbitrary matching old record, governs readiness after a new approval. Invalid or unknown payload versions fail closed for a recorded new-path gate.

Rejected: a sidecar approval JSON or `ux.md` prose marker. Neither shares F2's transaction and replay rules, and a Markdown edit would not be authoritative evidence.

### Reopen UX from the latest recorded digest

`deriveStage` retains the existing `ux.md` Approved and `changedSinceApproval` checks. Add an optional injected `GateEventsReader = { forGate(featureKey, stage, docPath) }` to it; absent reader preserves today's document-only behavior for direct legacy callers. When a reader finds a `ux_approval` record for `(featureKey, 'ux', uxDocPath)`, derive the current `hashRenderables` digest and compare it with the latest valid record. Any added, removed, or changed renderable makes UX not ready and returns stage `ux` with a `mockup drift` reason and `mockupDrift: {added, changed, removed}` from `diffRenderables(recorded.files, current.files)`. Paths in those arrays include the `mockups/` prefix and are sorted. An unreadable or symlinked renderable tree also fails readiness rather than advancing. The `docs` state can expose this as a UX blocking reason without pretending that `ux.md` itself changed.

A prose-path `ux.md` approval with neither `ux_approval` nor UX `gate_start` remains governed by the existing document-commit check; F13 owns the full in-flight path classifier and must not have its prior approvals retroactively rejected. An Approved document with a UX `gate_start` but no approval event is an incomplete new-path approval and returns to UX. Test both cases separately. Production entry points that report or enforce the stage must pass the reader: `featureStage` (CLI/MCP), serve status, PR gates, `finish`, `start`, and tracker projections. They should reuse an already opened `Store` or a narrow reader in their context, opening the shared store at the boundary when necessary. The optional-reader default is for existing direct callers and unit tests, not a silent fallback after a production store error. If F2's final API names differ, adapt this boundary when merging its store commit rather than making a second store.

Rejected: using `changedSinceApproval` alone or requiring a hash event for every historical Approved `ux.md`. The former misses artifact drift; the latter would undo existing approvals before F13 classifies them.

### Record UX stage start explicitly and idempotently

Add `maestro feature ux-start [REF]` and MCP `feature_ux_start {ref?}` through a shared feature surface. `f2-ux.md` calls it once on entry to the UX stage, before dispatching the designer or creating `ux.md`. It appends F2's versioned `gate_start` event for stage `ux` and the future repository-relative `ux.md` path via `appendOnce` with per-gate `op_key = gate_start` and injected clock time. F2 confirmed `revision_hash` is nullable for every stage; the UX start sets it to null because `ux.md` may not exist yet. Repeated calls, including after restart, return the stored first timestamp and `created: false`. This early event lets F13 recognize a started UX path even before artifacts exist. Validate a feature ref and its folder, and return a clear error if the shared store is unavailable; the controller must not ask for approval while the start record is missing.

Rejected: recording on every `deriveStage` read. Stage reads occur in server and status paths, so they would create false starts. Recording only at approval is too late for F13's in-progress path rule.

### Open and list the rendered page the person judges

For a resolved feature ref and `kind: 'ux'`, `refToUrlPath` returns `/mockups/<prd>/<feature>/` using the existing feature-folder mapping and route safety checks. `openPage` resolves feature refs through `refFor` and uses the ordinary docs server; UX slugs continue to use `/ux/<slug>/` and their proxy path. The controller prints the returned URL and asks in its pane. The served HTML contains links, not an approval control.

Both `/mockups/<prd>/<feature>/` and `/ux/<slug>/` list exactly `listRenderables(mockupsDir)`, including nested `.htm` and mixed HTML/terminal frames on the same page. Encode each URL path segment separately, escape labels, retain existing `ux.md` labels where safe, and keep version/reference sections on the UX-slug page. Update file serving so `.htm` follows the same HTML path as `.html`; F9's `.txt`/`.ansi` terminal rendering and non-renderable assets stay on their existing safe routes. The list excludes non-renderable assets even if `ux.md` names them; checks report such names.

Rejected: linking only top-level files or only `ux.md`-named screens. Both violate the whole-folder approval set and hide nested or unlinked renderables from the person.

## Reuse

- F2's gate identity, `gateEvents.appendOnce`, `gateEvents.forGate`, shared SQLite store, and migration are the authority; F10 adds only `ux` event variants and validation at the integration boundary.
- `src/feature/approve.ts`, `src/feature/history.ts`, `src/feature/stage.ts`, and `src/feature/surface.ts` retain their document, commit, ref, and stage flows.
- F9's ANSI terminal renderer, `src/serve/server.ts` path guards, and `src/ux/versions.ts` symlink refusal apply to the new recursive listing.
- F11 writes a committed `settled.json` beside its ux-review `ux.md` as its own approval record. It consumes only F10's renderable `{files:[{path,sha256}], digest}` payload shape and canonical digest encoding. F11 owns settle, `ux check` changed reporting, UX-slug `open_page`, and the ux-review skill; F10 owns the shared index validator and both served listings.

## Interfaces

| Surface | Contract |
| --- | --- |
| `src/ux/renderables.ts` | `listRenderables(mockupsDir)`, `hashRenderables(mockupsDir)`, `diffRenderables(recorded, current)`, `validateIndexRefs(...)`; sorted POSIX relative paths, exact byte hashes, sorted drift paths, and path-specific findings. |
| Gate events | `store.gateEvents.appendOnce` uses unique per-gate `op_key`: `gate_start` for UX entry, `ux_approval:<approval commit sha>` for approval. `store.gateEvents.forGate(featureKey, 'ux', uxDocPath)` returns ordered events. `gate_start.revision_hash = null`; `ux_approval` payload is `{digest,files:[{path,sha256}]}`. |
| UX start | `feature ux-start [REF]` / `feature_ux_start {ref?}` returns `{feature, stage:'ux', startedAt, created}`; first call has `created:true`, repeat has `created:false` and the original `startedAt`. Store failure prints `maestro: feature UX start unavailable: …` to stderr and returns structured `{error:'store_unavailable', stage:'ux', started:false}` on the machine-readable surface. |
| UX approval | `feature approve <folder>/ux.md` retains `{commit,type,key,mirror}` and adds `ux_approval:{digest,files:<count>}` on success. A check failure preserves the existing `maestro: <n> findings; run maestro feature check <path>` refusal. A changed digest refuses with `maestro: mockup drift during UX approval: renderable digest changed before approval evidence was recorded`; it returns no success envelope. |
| UX check | `feature check <folder>/ux.md` returns `findings:[{path,line,message}]`; each bad `path` is the named `mockups/...` reference, with separate missing, escaping, and non-renderable messages. |
| UX stage | `feature stage REF` returns stage `ux`, `ready:false`, a reason beginning `mockup drift`, and `mockupDrift:{added,changed,removed}` with sorted `mockups/...` paths when files differ. The recorded per-file list is required to calculate this; the digest alone is insufficient. |
| Stage dependency | `deriveStage(..., reader?: GateEventsReader)` accepts a narrow `{forGate}` reader. Omitted reader keeps the old document-only behavior; stage-producing production entry points pass the reader, and store failures are surfaced rather than converted into a missing reader. |
| Page opener | `open_page {ref: <feature>, kind: 'ux'}` returns `<serve-origin>/mockups/<prd>/<feature>/`; a UX slug still returns `/ux/<slug>/`. |
| Served indexes | Both routes link the same recursive renderable set; individual `.html`/`.htm` and F9 terminal frames remain safely served. The empty page says no renderables are available and tells the author to add one and rerun the check; UX-slug versions and reference sections remain. Neither page embeds an approval control. |

Files expected to change: `src/ux/renderables.ts`, `src/ux/check.ts`, `src/feature/check.ts`, `src/feature/approve.ts`, `src/feature/stage.ts`, `src/feature/surface.ts`, `src/serve/doc-url.ts`, `src/serve/open.ts`, `src/serve/server.ts`, `src/serve/ux-pages.ts`, CLI and MCP feature-tool adapters, `plugin/skills/feature-start/stages/f2-ux.md`, and focused tests. F2's `src/store/*` may need an additive event-type registration after its implementation lands; it is not a new F10 migration.

### PRD F10 traceability

| Acceptance requirement | Decision and interface |
| --- | --- |
| UI HTML, CLI/MCP output and error frames, hybrid feature, snapshots | Recursive renderable set; F9 terminal reuse; `versions/` retained; both served listings. |
| Feature `open_page` URL and pane ask | Open and list decision; Page opener interface; `f2-ux.md` flow. |
| Durable hash of exact bytes of every nested renderable | Canonical digest and F2 event decision; Gate events and UX approval interfaces. |
| Page lists exactly the renderable set | Shared `listRenderables`; Served indexes interface. |
| Add, byte change, or removal reopens UX; `ux.md` edits still count | Reopen UX decision; `diffRenderables`; UX stage interface plus `changedSinceApproval`. |
| `ux.md` remains a short checked index | Index validation decision; existing required sections. |
| Missing, escaping, or non-renderable index path fails check | `validateIndexRefs`; UX check and UX approval refusal interfaces. |
| UX prompt opens page, asks in pane, routes changes to designer/annotator | Open and list decision; Data flow step 3; `f2-ux.md` owner. |
| UX entry records a durable start event | Explicit idempotent start decision; UX start and Gate events interfaces. |

## Data flow

1. Controller enters UX and calls `feature ux-start`; shared surface resolves the feature and appends one `gate_start` event in the shared store.
2. Designer creates short `ux.md`, static HTML and/or terminal frames, and snapshots under `versions/`. Controller runs `feature check`; index references are validated with path-specific findings.
3. `open_page` opens the feature mockup index. Both index routes enumerate the recursive renderable set. The controller prints the returned URL and asks in the pane; change requests return to `ux-designer` and the live annotator, then repeat check and ask.
4. After explicit approval, `feature approve` checks the index, hashes exact renderable bytes, ensures `gate_start`, stamps and commits `ux.md`, rehashes, then appends `ux_approval` for that commit. Subsequent `deriveStage` calls compare the current digest with the latest event plus the existing document-commit check.

## Failure handling

- Missing, escaping, symlinked, or non-renderable index paths produce one `{path,line,message}` finding per reference with the path named; approval prints the findings-count refusal and stops before any write.
- An absent, unreadable, or unsafe `mockups/` tree blocks a new approval and makes an approved recorded gate return to UX. A concurrent file mutation during hashing or commit fails closed; rerun check and ask against the resulting page.
- Gate-store open, append, or replay failure prevents a new-path approval or start record. UX start uses the documented `store_unavailable` structured error and stderr line; stage-producing entry points surface the store failure and never omit their reader as a recovery tactic. No fallback file is written. Unknown `ux_approval` payload versions cannot authorize readiness.
- A Git commit failure leaves no new approval event. An event failure after a successful commit leaves `gate_start` without matching approval evidence; retry can record evidence only for the same commit and digest. A different digest needs a new explicit approval. A stale event never authorizes a newer artifact set.
- `open_page` resolution or browser navigation failure returns the existing URL/error behavior; the controller can print the URL and keep the approval ask in the pane only when the rendered route is reachable.

## Risks

- **F2 integration timing:** The F2 branch currently has an approved plan but no `gateEvents` implementation. Build the renderables module, both listings, feature URL, checks, and `f2-ux.md` prose first. Merge F2's store commit when available, then wire `ux_approval`, `gate_start`, `approve`, and `deriveStage`. If method names or event schemas change, reconcile at the shared adapter and update the contract fixture before implementing dependent code.
- **Approval atomicity:** SQLite append and Git commit are separate operations. The start marker, commit-first evidence order, idempotent event keys, and pre/post-commit rehash prevent a failed commit or racing edit from being mistaken for a fresh approval. Test each interruption point with a disposable store.
- **Legacy ambiguity:** Absence of both UX event types is treated as a prose-path approval for F13 compatibility. F13 must classify path start from `ux.md`, renderables, or `gate_start` and test that historical Approved docs stay approved without rewriting commits.
- **Shared-set drift:** F11 must use the exact same path sorting, extension rule, and digest encoding for `settled.json`; keep a cross-slice fixture for nested, hybrid, add/remove, and byte-change cases.
- **Tests and operations:** Write failing targeted tests first, using fake opener, server harness, temp Git repo/store, and no real model CLI or cmux. Cover route safety, hybrid nested listing, index diagnostics, start idempotency, approval durability, legacy exemption, and all three digest drift forms. Run `npm run test:file -- <files>`, `npm run typecheck`, and one leased `npm run test:quiet` during implementation; no new dependency, environment read outside config/runner, or migration is planned.
