# Plan: In-flight UX keeps the path it started

**Status:** Approved
**Feature:** F13 In-flight UX keeps the path it started (#274)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d5407b4e75928d59f9d552ab0489cf89e0b2
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F13-in-flight-ux-keeps-the-path-it-started/architecture.md@40978795b6a1df014425fe21b7837c2ce93ceb58
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F13-in-flight-ux-keeps-the-path-it-started/qa-plan.md@e6b9078ebf04e06aa67c095d04983ee5c2d4ab60

## Global constraints

- Work test first. Task 1 alone adds the automated assertions for S1–S9. Later tasks make their own scenarios pass without weakening those assertions or existing F10 coverage. This feature has no `ux.md`. User-visible is no, so there is no sign-off seed, account, flag, or service. Setup is `npm install`. Tests use temporary feature folders, the existing fake gate-event store, and temporary Git repositories. Do not add a seed script.
- Preserve the approved PRD, architecture, and QA plan. Do not edit them. Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), relative imports ending in `.ts`, and no new dependencies or native modules. Do not read `process.env` outside `src/config/` and `src/runner/`. Tests never call a real model CLI or a real cmux session, and never pass approval or sandbox bypass flags. No database migration and no new schema. The classifier applies only to feature UX, not the F11 ux-review settlement path or plan gates.
- Use `npm run test:file -- <files>` for targeted runs, never bare `node --test`. Run `npm run typecheck` after each source task. The controller dispatches `qa` to run `npm run test:quiet` once before the PR, under a CPU lease, and reads the output. The controller reviews each diff with `git diff` and the reviewer role. `Tier: pool` means no tier override. Commits use the two trailers required by AGENTS.md.
- Keep F10's rendered contract for a feature classified `rendered` or `new`: `gate_start`, `ux_approval` with the exact renderable digest and file set, idempotent first start timestamp, incomplete-approval blocking, and mockup drift. A prose approval never writes those events and never hashes renderables. Do not rewrite or reconstruct an existing approval commit for UX or any other stage.
- Wave peers are file-disjoint and do not depend on each other. No task may edit another task's Files within the same wave; a later corrective task lists the files it re-opens. Reuse `hashRenderables` from `src/ux/renderables.ts` for the strict renderable probe, `store.gateEvents.forGate`, and the existing `startUx`, `recordUxApproval`, and `uxReadiness` functions. Do not use `listRenderables` to decide that a mockups tree is unsafe: it returns `[]` for a symlinked or non-directory root, skips nested symlinks, and swallows `EACCES`/`EPERM`. Do not edit `src/ux/renderables.ts`.

## Waves

Wave 1 is Task 1 alone. Wave 2 lands the pure classifier, the feature-start branch, and the setup note in disjoint files. Wave 3 wires the three callers that must share that classifier: UX start, approval, and `deriveStage`. Those callers are file-disjoint and depend only on the classifier. Wave 4 is Task 8 alone. It puts the path branches back under the six standard stage headings after `test/skills.test.ts` rejected top-level `## Prose` and `## Rendered`.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/feature/ux-gate-store.test.ts, test/feature/stage.test.ts, test/feature/approve.test.ts, test/feature/feature-approval.test.ts, test/feature/ux-prompt.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9

`test/skills/f2-ux.test.ts` is not in the tree. The feature UX prompt test is `test/feature/ux-prompt.test.ts`, which reads `plugin/skills/feature-start/stages/f2-ux.md`. Extend that file for S8. Do not add `test/skills/f2-ux.test.ts`. CLI UX start already has a new-feature case in `test/cli/feature.test.ts`, and MCP has one in `test/mcp/feature.test.ts`. Leave those files alone. Put the new CLI and MCP `path` assertions in `test/feature/feature-approval.test.ts`, as the QA plan names.

Add separate `F13 S<n>` tests so one scenario can fail without hiding another. Import `uxPath` and `classifyUxPath` from `src/feature/ux-gate.ts` with a dynamic `import()` inside the test callback, because those exports do not exist yet. Keep existing top-level imports. Do not change production code or docs.

Cover S1 and S9 in `test/feature/ux-gate-store.test.ts`. Call pure `uxPath({rows, hasUxDoc, hasRenderables})` for the decision table, and `classifyUxPath({root, ref, docPath, reader})` for the adapter. `gate_start` and a lone `ux_approval` each return `path: 'rendered'` even with a stray mockup. With no event, an existing `ux.md` returns `path: 'prose'` in Draft or Approved. A nested lowercase `.html`, `.htm`, `.txt`, or `.ansi` under a real `mockups/` directory returns `path: 'prose'`. `logo.png` alone, an empty feature, and a missing `mockups/` directory (`ENOENT`) return `path: 'new'` when `ux.md` is also absent, and the missing directory does not throw. `assert.throws` on `classifyUxPath` for a symlinked `mockups` root, a non-directory `mockups` root, a nested symlink, and `EACCES` or `EPERM` while reading the tree. Those cases must not return `prose` or `new`. Do not assert that `listRenderables` throws; it returns `[]` for those unsafe roots and swallows the permission errors. The pure decision performs no writes. The adapter returns `{path, rows}`, uses the normalized repository-relative `ux.md` path, and resolves the folder from `FeatureRef` plus `root`. Event rows outrank artifacts. A throwing reader propagates and is not classified from files.

Cover S2 in that same file and in `test/feature/feature-approval.test.ts`. Prose UX start returns `{feature, stage:'ux', path:'prose', created:false}` with no `startedAt` key, writes no event, and repeats with that same shape. A new feature writes `gate_start` and returns `path:'rendered'` with ISO `startedAt`; a repeat keeps the first timestamp. A lone prior `ux_approval` stays `rendered` and gains the idempotent start marker. Drive the CLI through `src/cli/main.ts` and the MCP tool through the existing test client pattern, and assert the same prose and rendered objects, including omitted `startedAt` on prose.

Cover S3, S4, S6's approval case, and S7 in `test/feature/approve.test.ts`, with S7's commit identity also in `test/feature/feature-approval.test.ts`. Prose approval checks and commits `ux.md` without hashing, `gate_start`, or `ux_approval`. Reopening that document and approving it again creates only a new plain approval commit. An unchanged valid prose approval stays on its existing commit. Rendered approval, including a feature that entered through UX start and therefore has `gate_start`, still records the exact digest and file set. An event-free existing `ux.md` is prose, not new. A throwing reader returns `{error:'store_unavailable', stage:'ux'}` before any document write, commit, or event. Record approval SHAs for a prose `ux.md` and for another stage document, run stage derivation and approval, and assert those SHAs are unchanged.

Cover S5 and the throwing-reader half of S6 in `test/feature/stage.test.ts`. An unchanged Approved prose `ux.md` is ready without a hash record. Draft or changed prose returns to UX. Rendered paths still block incomplete approval and changed renderable bytes. A feature with no `ux.md`, no renderables, and no events stays at UX. A successful `[]` read is empty history, not an outage. A throwing reader returns stage `ux`, `ready:false`, and reason `UX gate store unavailable`.

Cover S8 in `test/feature/ux-prompt.test.ts`. The skill calls UX start once and branches on the returned `path`. Prose keeps the document, check, pane, and `feature approve` flow and does not require a rendered page. Rendered keeps F10's `open_page` URL, pane ask, `ux-designer`, and live annotator. A failed start stops before dispatch and before the approval ask. The skill does not choose a path by inspecting `ux.md` or mockup filenames. Rescope the global `indexOf('ux-start') < indexOf('open_page') < indexOf('approval')` check. The word `approval` is not a stable marker: Enter when says "do not ask for approval", and a common Exit also says "approval", while the rendered question "Approve these UX flows and mockups?" does not contain it. Task 8 compares `open_page` with the literal `AskUserQuestion:` inside the concatenated Rendered text for both F10 S3 and F13 S8, with no whole-file fallback. The prose branch names the document, check, pane, and `feature approve` flow and does not contain `open_page`. Keep the other F10 checks (`ux-designer`, live annotator, `.htm`, `.ansi`, and no HTML approve button). Do not prescribe or slice top-level `## Prose` or `## Rendered` headings. Task 8 concatenates each `### Prose` and `### Rendered` subsection for these checks and keeps the six standard `##` headings.

S1–S6, S8, and S9 must fail on current code. S7 may already pass because commits are not rewritten today; keep the assertion and record its actual result. Run `npm run test:file -- test/feature/ux-gate-store.test.ts test/feature/stage.test.ts test/feature/approve.test.ts test/feature/feature-approval.test.ts test/feature/ux-prompt.test.ts` and record the failures. Do not weaken existing F10 tests.

### Task 2. Add the pure UX path classifier and read-only adapter

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/feature/ux-gate.ts
**Covers:** S1, S6, S9

The architecture's `uxPath` interface row is this split: pure `uxPath` makes the priority decision from rows and artifact observations, and thin `classifyUxPath` is the adapter that reads the store and filesystem and then calls `uxPath`. The architecture already allows a thin uxPath adapter.

Export `uxPath(input: { rows: GateEvent[]; hasUxDoc: boolean; hasRenderables: boolean }): 'rendered' | 'prose' | 'new'`. Any `gate_start` or `ux_approval` row returns `rendered`, including a lone `ux_approval` and a stray mockup beside an event. Otherwise `hasUxDoc` or `hasRenderables` returns `prose`. Otherwise return `new`. Status is not an input. The function performs no reads and no writes.

Export `classifyUxPath(input: { root: string; ref: FeatureRef; docPath: string; reader: Pick<UxGateEvents, 'forGate'> }): { path: 'rendered' | 'prose' | 'new'; rows: GateEvent[] }`. `root` is the repository root. Resolve the feature folder as `join(root, ref.folder)` and reject a missing `ref.folder` instead of accepting an arbitrary external path. `docPath` is the repository-relative `ux.md` path. Normalize it the way gate identity already does: POSIX normalization, strip a valid leading `./`, and reject backslashes, absolute paths, and `..`. Call `reader.forGate` before any filesystem check. A throw from the reader propagates and must not fall through to artifact classification. Callers that have no gate-events capability return `store_unavailable` before calling `classifyUxPath`.

After a successful read, `hasUxDoc` is whether `<folder>/ux.md` exists. Do not call `listRenderables` for the renderable probe. Verified in `src/ux/renderables.ts`: `listRenderables` (lines 41–52) returns `[]` for a symlinked or non-directory mockups root, its non-strict walk skips nested symlinks, and that walk swallows `EACCES`/`EPERM`. `classifyUxPath` fails closed itself. `lstat` `<folder>/mockups`. `ENOENT` is an empty set (`hasRenderables: false`). Any other `lstat` error throws. A symlink or a non-directory throws. When the root is a real directory, probe with `hashRenderables`, which uses the strict walk, so a nested symlink and `EACCES`/`EPERM` throw. `hashRenderables` throws on `ENOENT`, so treat the missing directory before calling it. A nonempty `files` array sets `hasRenderables`. Return `{ path: uxPath({ rows, hasUxDoc, hasRenderables }), rows }`. Do not append events or write documents, and do not edit `src/ux/renderables.ts`. No new exported helper is needed, because `hashRenderables` is already the strict probe.

Export both functions. Do not change `startUx`, `recordUxApproval`, or `uxReadiness` behavior. Run `npm run test:file -- test/feature/ux-gate-store.test.ts` and `npm run typecheck`. Start-result assertions that call `featureUxStart` stay red until Task 5. Do not edit the tests.

### Task 3. Branch the feature-start UX skill on the reported path

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** plugin/skills/feature-start/stages/f2-ux.md
**Covers:** S8

Keep the skill short and inside the six standard stage headings. Do not add top-level `## Prose` or `## Rendered`. `## Enter when` calls `maestro feature ux-start <ref>` or `feature_ux_start {ref}` once, stops if that call fails, and branches on the returned `path`. `## Dispatch`, `## Gate`, and `## On changes` each contain a `### Prose` subsection and then a `### Rendered` subsection. `## Check` and `## Exit` stay common. Prose subsections do not contain `open_page` and do not require a rendered page or a mockup set. The rendered gate calls `open_page` with `kind: 'ux'` before the approval ask and keeps the F10 brief, `ux-designer`, and the live annotator. Do not tell the controller to detect `ux.md` or mockup files itself. Task 8 restores this layout in the committed skill, which used the top-level headings this paragraph no longer prescribes. Read the skill back and run `npm run test:file -- test/feature/ux-prompt.test.ts`.

### Task 4. Document the UX-start path field

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** none

Amend the existing feature UX paragraph for `maestro feature ux-start [REF]` and `feature_ux_start {ref}`. Success includes `path` of `prose` or `rendered`. Prose returns `created: false`, omits `startedAt`, and does not write `gate_start`. Rendered keeps `created` and the ISO `startedAt`, and a repeat keeps the first timestamp. Leave the unavailable-store stderr and `{error:"store_unavailable", stage:"ux", started:false}` contract in place. Do not add a flag, schema, or account. Do not say that the rendered page itself approves UX. This role edits only `docs/setup.md`. Read the changed paragraph back.

### Task 5. Return the UX-start path from the surface and adapters

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/feature/surface.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S2, S6

`featureUxStart` calls `classifyUxPath` before `startUx` and branches on the returned `path`. A store failure, including a reader throw from `classifyUxPath`, returns today's wrapper: stderr `maestro: feature UX start unavailable: …` and `{error:'store_unavailable', stage:'ux', started:false}`, with no `path` and no write. An injected events object that throws takes this same path. Do not inspect artifacts when the event read fails. An unsafe mockups tree is the throw from `classifyUxPath`; fail before `startUx` and write nothing. Do not label that failure as an empty set.

On `prose`, return `{feature, stage:'ux', path:'prose', created:false}` and omit `startedAt`. Do not call `startUx`. A repeat stays prose and stores no timestamp. On `new` or `rendered`, call the existing idempotent `startUx`, then return `path:'rendered'` with the existing `created` flag and ISO `startedAt`. A lone `ux_approval` therefore gains its idempotent `gate_start`, and a repeat preserves the first stored time.

The architecture's "print the path in CLI text" is satisfied by `path` on the object `src/cli/main.ts` already prints. Do not add a second text format. `src/mcp/tools.ts` already returns `featureUxStart`; keep that pass-through so MCP structured content matches that same object, including a missing `startedAt` key on prose rather than `startedAt: null`. In `featureApprove`, when the gate-events capability is absent, return `{error:'store_unavailable', stage:'ux'}` before calling `approve`. In `src/cli/main.ts`, treat an approval result with that error like a failed command: print the object and exit non-zero. Do not use `serializeGateError`.

Do not edit `test/cli/feature.test.ts`, `test/mcp/feature.test.ts`, or `test/feature/ux-start.test.ts`. A feature with no `ux.md` and no renderables must still record `gate_start` and return ISO `startedAt`, so those tests stay green. Run `npm run test:file -- test/feature/ux-gate-store.test.ts test/feature/feature-approval.test.ts test/feature/ux-start.test.ts test/cli/feature.test.ts test/mcp/feature.test.ts` and `npm run typecheck`. S2 assertions in those files must pass. S7 commit-identity assertions in `test/feature/feature-approval.test.ts`, and the approval-branch assertions in `test/feature/approve.test.ts`, stay red until Task 6.

### Task 6. Branch feature UX approval on the classified path

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/feature/approve.ts
**Covers:** S3, S4, S6, S7

For feature `ux.md`, call `classifyUxPath` and branch on its `path` before `hashRenderables`, `startUx`, the status write, or the commit. If the reader throws, return `{error:'store_unavailable', stage:'ux'}` and leave the document, Git history, and event rows untouched. If the mockups probe throws, do not approve and do not treat the tree as empty. Do not choose prose from files after a failed read.

`prose` uses the existing document check, Status change, and approval commit. Do not hash renderables, call `startUx`, or append `ux_approval`, even when an events object was passed. An already Approved prose document with an unchanged valid approval commit returns that commit and does not create another one. Reapproving after the document returns to Draft, or after an edit, creates one new plain approval commit and still no UX event.

`rendered` and `new` keep F10's sequence: hash, idempotent start, commit, rehash, and `ux_approval` whose payload and operation key stay as they are. An event-free `ux.md` classifies as prose because the document exists; do not send that case through the hash path. A feature that already has `gate_start` or `ux_approval` is rendered and keeps the digest. Approval of any other stage document stays on its current path. Never amend, replace, or reconstruct an existing approval commit.

Run `npm run test:file -- test/feature/approve.test.ts test/feature/feature-approval.test.ts` and `npm run typecheck`. Do not edit the tests.

### Task 7. Gate deriveStage on the same classification

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** src/feature/stage.ts
**Covers:** S5, S6, S7

Keep the optional reader argument. When a user-visible feature reader is supplied, call `classifyUxPath` and use its `path` and `rows` instead of a private event check. A throwing reader returns stage `ux`, `ready:false`, and reason `UX gate store unavailable`. Do not advance, and do not treat the throw as `[]`. A successful `rows: []` is empty history: classify from artifacts. An unsafe mockups tree stays a UX block and is not an empty set. An omitted reader stays the direct unit-test and absent-capability path. The production test where `gateEvents` is missing must still allow an Approved legacy `ux.md` to advance. Do not rewire `src/feature/tracker.ts`, `surface.ts`, `finish.ts`, `start.ts`, `src/pr/gates.ts`, or `src/serve/server.ts`.

On `prose`, an Approved unchanged `ux.md` is ready with no hash record. A Draft or changed prose document returns to UX through the existing document reason. On `rendered`, keep F10's incomplete-approval, digest, and drift rules, including an unreadable tree blocking readiness. On `new`, missing `ux.md` leaves the feature at UX. Mockups without `ux.md` are prose for classification and still not ready until `ux.md` is approved. `deriveStage` writes no events and no commits, so recorded approval SHAs stay in place.

Run `npm run test:file -- test/feature/stage.test.ts` and `npm run typecheck`. Do not edit the tests. S7's recorded-SHA comparisons live in the approval tests and are executed by Task 6; this task keeps `deriveStage` from writing events or commits so those SHAs stay valid.

### Task 8. Restore the standard stage headings in f2-ux.md

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 1, Task 2, Task 3, Task 4, Task 5, Task 6, Task 7
**Files:** plugin/skills/feature-start/stages/f2-ux.md, test/feature/ux-prompt.test.ts
**Covers:** S8

`test/skills.test.ts` asserts that every feature-start stage file's top-level `## ` headings are exactly `Enter when`, `Dispatch`, `Check`, `Gate`, `On changes`, and `Exit`, in that order, and that the trimmed file has fewer than 60 lines. Task 3's committed `f2-ux.md` uses top-level `## Prose` and `## Rendered`, and Task 1's S8 test slices those headings. Restore the six headings. Do not edit `test/skills.test.ts`.

Keep exactly those six `## ` headings, in that order, and no others. `## Enter when` holds the single `ux-start` call, the fail-stop, and the branch on returned `path`. `## Dispatch`, `## Gate`, and `## On changes` each contain a `### Prose` subsection and then a `### Rendered` subsection. `## Check` and `## Exit` stay common to both paths: check remains `maestro feature check <folder>/ux.md`, and exit remains `maestro feature approve <folder>/ux.md`, then `maestro feature stage`, then `stages/f3-hld.md`. Prose subsections never mention `open_page` and require no rendered page or mockup set. The prose dispatch goes to `ux-designer`. The rendered dispatch keeps the F10 brief, including `.html`, `.htm`, `.txt`, `.ansi`, `versions/`, and the `**Design:**` sentence: when the PRD header has that line, name the design folder so `ux-designer` copies its relevant settled mockups into `mockups/` as its starting point. The rendered gate keeps `open_page` with `kind: 'ux'` before the literal `AskUserQuestion:`. Both gates keep that `AskUserQuestion:` form. The rendered question stays “Approve these UX flows and mockups?”; do not insert the word `approval` there to satisfy an ordering check. The rendered on-changes path still names `ux-designer` and the live annotator. The skill still must not infer a path from `ux.md` or mockup filenames. Stay under 60 lines, counted the way `test/skills.test.ts` counts them: `trim().split("\n").length < 60`.

In `test/feature/ux-prompt.test.ts`, replace `##`-section slicing with a helper that concatenates every `### Prose` subsection body, and every `### Rendered` subsection body, taking each body up to the next `###` or `##` heading. Keep every S8 assertion and the F10 S3 checks. In both of those tests, assert `open_page` precedes the literal `AskUserQuestion:` inside the concatenated Rendered text. Do not search for the word `approval`, and delete the `?? prompt` whole-file fallback: Enter when contains "approval" before `open_page`, so that fallback fails, and a missing rendered section must fail the test rather than search the whole file. Keep `ux-start` before the first `open_page` on the whole file, because the start call lives in `## Enter when` and not inside a rendered subsection. Assert the single `ux-start`, the `path` branch, and the fail-stop on `## Enter when` rather than on a slice that ends at `## Prose`. Match `ux.md` and `pane`, and the absence of `open_page`, on the concatenated Prose text. Match `feature check` on the common `## Check` section and `feature approve` on the common `## Exit` section, since those headings are shared and are not inside `### Prose`. Assert the six top-level headings are unchanged. Do not drop the F10 checks for `ux-designer`, the live annotator, `.htm`, `.ansi`, or the absence of an HTML approve button; apply the ones that describe the rendered branch to the concatenated Rendered text.

Run `npm run test:file -- test/feature/ux-prompt.test.ts test/skills.test.ts`.
