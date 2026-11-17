# Plan: Feature UX approval on the rendered page

**Status:** Approved
**Feature:** F10 Feature UX approval on the rendered page (#271)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d54
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F10-feature-ux-approval-on-the-rendered-page/architecture.md@ebe8e4c
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F10-feature-ux-approval-on-the-rendered-page/ux.md@2377a17
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F10-feature-ux-approval-on-the-rendered-page/qa-plan.md@e0c8e2d

## Global constraints

- Work test first. Task 1 alone writes failing assertions for every automated QA scenario, S1–S12 and S15. Its store-dependent assertions S4–S6, S10, S11, and S15 exercise the narrow `UxGateEvents` port with an in-memory fake; they do not import F2's not-yet-merged store. The late F2 adapter adds a separate temp-SQLite integration test for restart durability. Later tasks make those assertions pass without weakening them. Manual S13 and S14 are verified at sign-off.
- Preserve the approved PRD, architecture, UX, and QA plan. Do not edit them. Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript, relative `.ts` imports, no new dependencies or native modules, no F10-authored migration, and no new `process.env` reads outside `src/config/` and `src/runner/`. Never use a real model CLI or cmux session in tests. Never pass approval or sandbox bypass flags.
- Use `npm run test:file -- <files>` for targeted tests, never bare `node --test`. Run `npm run typecheck` after source waves. The controller dispatches `qa` to run `npm run test:quiet` once before the PR, under a CPU lease, and reads the output. The controller reviews each diff with `git diff` and the reviewer role. `Tier: pool` means no tier override. Commits use the two trailers required by AGENTS.md.
- F2's reviewed store layer is committed at `9f69fe3` on `origin/feat/263-verdict-record-and-round-engine-agent-ga` but has not merged here. F10 owns a structural `UxGateEvents` port in `src/feature/ux-gate.ts`: `forGate(featureKey, stage, docPath): GateEvent[]` ordered by sequence and `appendOnce(event): GateEvent`, first-write-wins on `(gate, unique_key)`. Mirror F2's event fields exactly: `key`, `stage`, `path`, `version`, `type`, `unique_key`, `at`, `data`, and optional `revision_hash: string | null`. F2 accepts only `version: 1` and permits unknown event types. Its `gateIdentity` requires POSIX-normalized repository-relative paths: no leading `./`, backslashes, absolute paths, or `..` escape. F10 normalizes a valid caller path before any store call. Pure `startUx`, `recordUxApproval`, and `uxReadiness` use this port, keeping Task 11 a thin adapter. A production path must surface store failure, never silently omit its reader. Do not copy F2's schema or create an F10 sidecar.
- Land `src/ux/renderables.ts` and its frozen canonical digest fixture immediately after Task 1 so F11 (#272) can merge them. Keep the architecture's exact `listRenderables`, `hashRenderables`, `diffRenderables`, and `validateIndexRefs` API and length-prefixed digest encoding. Its `.html`, `.htm`, `.txt`, and `.ansi` set is recursive, lowercase-extension only, path sorted, and symlink safe. F11 consumes this module; it does not fork the digest algorithm.
- The approved `signoff-seed.sh` already exists at `e0c8e2d`. Do not rewrite it. After the listing implementation, run it only for a focused manual fixture smoke check, then `--reset`; never commit its generated disposable folders. The sign-off reviewer uses S13 and S14 with the QA plan's URLs and pane steps. No accounts, flags, external services, model CLI, or cmux are needed.
- Wave peers below are file-disjoint and independently implement fixed architecture contracts. No task may edit another task's Files. The controller stages merges at wave boundaries and checks the F11 shared-module handoff after Task 2.

## Waves

Wave 1 has Task 1 alone. Wave 2 contains Tasks 2–5 with disjoint files. Wave 3 contains Tasks 6–8 after the shared module, again with disjoint files. Wave 4 integrates gate logic into approval and stage. Wave 5 wires command and production callers after the served routes and gate logic exist. Wave 6 merges F2's concrete `9f69fe3` store commit and adapts the thin boundary as late as possible, so F10's PR includes F2 code only then. Full-suite QA and sign-off follow the final integration.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/ux/renderables.test.ts, test/feature/feature-approval.test.ts, test/serve/open.test.ts, test/serve/server.test.ts, test/feature/ux-prompt.test.ts, test/feature/approve.test.ts, test/feature/stage.test.ts, test/feature/check.test.ts, test/ux/check.test.ts, test/feature/ux-start.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S15

Read the approved QA scenario rows and existing test helpers before editing. Add `F10 S<n>` tests in the QA plan's named files. Keep absent-module imports inside test callbacks so the whole inventory remains collectible. Assert S1's nested hybrid exact-byte canonical fixture digest and artifact shapes; S2 feature-ref URL plus unchanged slug; S3 prompt order, pane decision, change routing and no HTML approval control; S7 symlink refusal; S8 same recursive list on both indexes with excluded assets; S9 `.htm` protections; and S12 each named bad reference through both checks. Cover the empty renderable set, traversal, absolute paths, unsafe symlink components, path sorting, URL encoding and escaping where those are relevant to their scenarios.

For S4–S6, S10, S11, and S15, construct an in-memory `UxGateEvents` fake that preserves `appendOnce`'s first event and timestamp for each `unique_key` and returns ordered `forGate` rows. Assert exact nested and unlinked bytes, repeated `unique_key` behavior, later approval, digest change during approval, sorted add/change/remove drift, `ux.md`-only drift, legacy prose approval without UX events, started-but-incomplete gate, repeated start timestamp, and unavailable-store refusal. Assert that a valid `./`-prefixed `ux.md` path is normalized before the fake sees it, and that S15's unavailable-store result uses `{error:'store_unavailable',stage:'ux',started:false}` with the architecture's stderr line. Keep these tests independent of F2's unmerged `src/store/*`. The later real-store integration test is additional coverage, not a replacement. Run the listed files with `npm run test:file -- <files>` and record their actual red results; do not change production or docs.

### Task 2. Implement the shared renderable set and frozen digest

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/ux/renderables.ts, test/fixtures/ux-renderables-digest.json
**Covers:** S1, S7, S10, S12

Implement the four architecture APIs exactly: sorted POSIX paths for recursively found lowercase renderables, exact SHA-256 byte hashes, versioned length-prefixed aggregate encoding, sorted `mockups/`-prefixed drift arrays, and path/line findings for every invalid index reference. Reject unsafe or unreadable trees for hashing and never follow symlinks. Freeze a nested hybrid fixture with expected file hashes and aggregate digest in the one canonical JSON fixture for both F10 and F11; coordinate its path and bytes with the F11 controller before handoff. Keep the validator independent of either check's metadata rules. Run `npm run test:file -- test/ux/renderables.test.ts`; announce the module commit SHA to F11 as soon as this task is reviewed and committed.

### Task 3. Open feature UX refs on their mockup index

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/serve/doc-url.ts, src/serve/open.ts
**Covers:** S2

For `kind: 'ux'`, distinguish a resolved feature ref from a UX slug. Map feature folders to `/mockups/<prd>/<feature>/` with the existing route guard and per-segment URL encoding; preserve `/ux/<slug>/` and its proxy behavior. Resolve feature refs through `refFor` before the feature case, including issue/key forms already supported by `openPage`. Use the regular docs server for features. Run `npm run test:file -- test/serve/open.test.ts test/serve/open-page.test.ts test/serve/doc-url.test.ts`.

### Task 4. Put the rendered-page decision in the feature UX prompt

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** plugin/skills/feature-start/stages/f2-ux.md
**Covers:** S3, S15

On UX entry call `feature ux-start [REF]` or `feature_ux_start {ref?}` before designer dispatch or `ux.md` creation, and stop before the approval ask if it fails. Brief the designer to provide HTML and/or static `.txt`/`.ansi` success and error frames, a short `ux.md` index, and snapshots under `versions/`. After check, call `open_page` for the feature ref with `kind: 'ux'`, print its returned URL, and ask for approval in the pane. Changes return to `ux-designer` and the live annotator; approval invokes `feature approve`. Keep all approval controls out of the served HTML. Read the file back and run `npm run test:file -- test/feature/ux-prompt.test.ts`.

### Task 5. Document the UX entry command and page approval

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** none

Add a concise feature-workflow note for `maestro feature ux-start [REF]`, the rendered `/mockups/<prd>/<feature>/` page, the pane approval ask, and the exact `.html`, `.htm`, `.txt`, `.ansi` set. Explain that any renderable add, byte change, or removal reopens UX and that `ux.md` remains the checked index. This role edits only `docs/setup.md`; read the changed section back. Do not claim that the page itself approves UX.

### Task 6. Serve the identical recursive set on both index routes

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/serve/server.ts, src/serve/ux-pages.ts
**Covers:** S1, S7, S8, S9

Use `listRenderables` for both `/mockups/<prd>/<feature>/` and `/ux/<slug>/`; include nested `.htm` and terminal frames, exclude assets/metadata, escape labels, and encode URL segments. Retain UX-slug versions/reference sections and safe path guards. Serve direct `.htm` as HTML with the normal HTML response protections, and keep F9 terminal rendering for `.txt` and `.ansi`. Unsafe entries are omitted from listings and never followed. Keep the empty-state guidance and no approval control. Run `npm run test:file -- test/serve/server.test.ts` plus existing UX route tests, then smoke the existing `signoff-seed.sh` fixture against the built listing and reset both disposable folders.

### Task 7. Validate the short UX index in both checks

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/feature/check.ts, src/ux/check.ts
**Covers:** S12

Call `validateIndexRefs` from both checks while retaining each check's existing sections and metadata rules. Return one finding per bad `mockups/...` reference with that reference as `path` and the source line; distinguish missing, escaping/absolute, symlinked and non-renderable paths. Preserve the existing feature approval findings-count refusal. Run `npm run test:file -- test/feature/check.test.ts test/ux/check.test.ts`.

### Task 8. Implement the narrow UX gate port and pure state logic

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1, Task 2
**Files:** src/feature/ux-gate.ts
**Covers:** S4, S5, S6, S10, S11, S15

Define `UxGateEvents` as the structural F2 shape: ordered `forGate(featureKey, stage, docPath): GateEvent[]` and `appendOnce(event): GateEvent`. The event has `key`, `stage`, `path`, `version: 1`, `type`, `unique_key`, `at`, `data`, and optional `revision_hash: string | null`. Add `startUx`, `recordUxApproval`, and `uxReadiness`. Use feature key, `ux`, and a POSIX `posix.normalize`d repository-relative `ux.md` path as the gate identity; strip a valid leading `./` before both `forGate` and `appendOnce`, reject backslashes, absolute paths and `..` escape, and never pass a non-normalized path to F2's `gateIdentity`. The `gate_start` event uses `unique_key: 'gate_start'`, `revision_hash: null`, an injected clock for `at`, and preserves the first timestamp. The `ux_approval` event uses `unique_key: 'ux_approval:<commit sha>'` and version-1 `data: {digest,files}`. The latest approval event controls readiness; legacy Approved prose with neither UX event keeps document behavior, while start without approval fails closed. Unknown approval payloads, unreadable trees, and store errors fail closed; F2 permits unknown event types but accepts only version 1. The functions accept the fake from Task 1 and do not import `src/store/*`. Run the port-dependent focused tests.

### Task 9. Integrate approval and stage with the UX gate logic

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 6, Task 7, Task 8
**Files:** src/feature/approve.ts, src/feature/stage.ts
**Covers:** S4, S5, S6, S10, S11, S12

Inject the narrow events port into approval and an optional reader into `deriveStage`; keep the optional reader's legacy direct-call behavior. For UX approval, check first, hash before Status write or commit, ensure start, commit through existing flow, rehash, then append evidence only for the unchanged digest and exact approval commit. A commit without an event remains incomplete until safe retry. Preserve mirror output and add `ux_approval:{digest,files:<count>}` on success. For stage, retain `changedSinceApproval`, compare current digest to the latest recorded approval, and return UX with `mockup drift`, sorted `mockupDrift`, and `ready:false` semantics when it differs. Run `npm run test:file -- test/feature/approve.test.ts test/feature/stage.test.ts test/feature/feature-approval.test.ts` and `npm run typecheck`.

### Task 10. Wire UX start, approval, and stage production surfaces

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 3, Task 4, Task 6, Task 9
**Files:** src/feature/surface.ts, src/cli/main.ts, src/cli/args.ts, src/mcp/tools.ts, src/feature/start.ts, src/feature/finish.ts, src/feature/tracker.ts, src/pr/gates.ts, src/serve/server.ts
**Covers:** S2, S3, S4, S10, S11, S15

Expose `feature ux-start [REF]` and `feature_ux_start {ref?}` through one feature surface returning `{feature,stage:'ux',startedAt,created}`. Validate ref and folder; report unavailable store with the architecture's stderr and structured error contracts. Pass the same narrow gate dependency into `featureApprove` and `featureStage`. Wire production stage callers in start, finish, tracker, PR gates, and serve status; reuse their existing store/context where available. Until F2 is merged, keep the port injectable and do not fake a successful production store read. After Task 6, edit `src/serve/server.ts` here only for stage wiring. Run focused CLI/MCP/surface and stage tests, `npm run typecheck`, and inspect output for any missing production caller.

### Task 11. Adapt F10 to F2's durable gate store

**Role:** dev
**Tier:** pool
**Wave:** 6
**Depends on:** Task 10; F2 store commit 9f69fe3 merged from origin/feat/263-verdict-record-and-round-engine-agent-ga
**Files:** src/feature/ux-gate.ts, src/feature/surface.ts, src/feature/approve.ts, src/feature/stage.ts, src/cli/main.ts, src/mcp/tools.ts, test/feature/ux-gate-store.test.ts
**Covers:** S4, S5, S6, S10, S11, S15

After Task 10, fetch and merge the reviewed F2 store commit with `git fetch origin && git merge 9f69fe3`. The merge brings F2's `2026-11-16-feature-gate-events` migration and its relaxed `test/store/migrations.test.ts` assertion; review both as inherited F2 changes, and do not author an F10 migration. Bind the structural port to `store.gateEvents.appendOnce(event)` and ordered `forGate`, preserving `version: 1`, `type`, `unique_key`, `at`, `data`, and `revision_hash`. F2's `GateErrorCode` has no `store_unavailable`: map `GateError` with `store_busy` and any other store-layer throw to F10's UX-start contract, stderr `maestro: feature UX start unavailable: …` and machine-readable `{error:'store_unavailable',stage:'ux',started:false}`. Do not reuse `serializeGateError`'s different response shape. Adapt only the thin boundary and affected callers. Add one integration test with a temp SQLite store proving UX start and approval replay after close/reopen, `unique_key` first timestamp, and stage drift; assert that a `./`-prefixed valid `ux.md` caller path reaches the store as its normalized repository-relative path, not as a rejected path. Assert S15's `store_unavailable` error mapping. Keep Task 1's fake-based tests unchanged. Verify CLI and MCP use the shared main-checkout store and surface store errors rather than omitting the reader. Run `npm run test:file -- test/feature/ux-gate-store.test.ts test/feature/approve.test.ts test/feature/stage.test.ts test/feature/ux-start.test.ts` and `npm run typecheck`. The controller then dispatches QA for the leased full suite and records S13/S14 sign-off readiness.
