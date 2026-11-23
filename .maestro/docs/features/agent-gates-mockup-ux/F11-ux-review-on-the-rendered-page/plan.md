# Plan: ux-review on the rendered page

**Status:** Approved
**Feature:** F11 ux-review on the rendered page (#272)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@7223d54
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page/architecture.md@0c53c3a
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page/ux.md@0653a9f
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page/qa-plan.md@80d5b43

## Global constraints

- Work test first. Task 1 alone writes failing assertions for **every** automated QA scenario, S3–S14, before production, skill, seed, or setup documentation changes. S1 and S2 are manual sign-off scenarios. Keep the approved PRD, architecture, UX, mockups, and QA plan unchanged. Tests use temporary roots and fake or injected failures; never call a real model CLI or real cmux/herdr session.
- F10 (#271, sibling branch `feat/271-feature-ux-approval-on-the-rendered-page`) owns `src/ux/renderables.ts` (`listRenderables`, `hashRenderables`, `validateIndexRefs`), the index validation in `src/ux/check.ts`, and the `/ux/<slug>/` and `/mockups/` listing filter. F11 must not implement or edit those. **Controller merge gate:** obtain the F10 commit SHA when its controller sends it, merge that commit into this branch **before Tasks 6–8** (all work importing or verifying `renderables.ts`), inspect its API and shared digest fixture against `architecture.md`, and resolve any contract mismatch with the controller before continuing. S12 is verified after that merge; it is not implemented in F11. Wave 2 can proceed while F10 is in flight.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), relative imports ending `.ts`, and no new dependencies or native modules. Runtime dependencies stay `yaml`, `zod`, `@modelcontextprotocol/server`; dev dependencies stay `typescript`, `@types/node`. No new `process.env` reads outside `src/config/` or `src/runner/`; pass environment, clock, and probe as arguments. Migrations are untouched; this feature needs none.
- Use `npm run test:file -- <files>` for targeted tests, never bare `node --test`. Once implementation is integrated, run `npm run test:quiet` and read its output; before the PR the controller dispatches `qa` on the cheapest cloud tier to run the full suite once. Do not use approval/sandbox bypass flags. `Tier: pool` means no explicit tier override. The controller reviews each diff with `git diff` and the reviewer role, then commits with the AGENTS.md trailers. Tasks sharing a wave have disjoint Files lists and no inter-task dependencies.
- The existing `signoff-seed.sh` is the **single idempotent setup command** in `qa-plan.md`. Task 4 finishes it for the four renderable files, CSS exclusion, real ANSI error bytes, worktree-local path safety, and `--reset`; generated `.maestro/docs/ux/f11-rendered-review/` content is throwaway and never committed. No accounts, flags, database, or external services are needed. Use the configured docs server for manual S1–S2 sign-off.
- Preserve `check(root, slug, { settling })` as the structural helper, including F10's pending index validation. `checkReview(root, slug)` in new `src/ux/settled.ts` is the public review check; its exact state, manifest, finding, and CLI/MCP contracts are in `architecture.md`. CLI/MCP tasks may import that declared interface in wave 2; typechecking of those imports waits for Task 6.

## Waves

Wave 1 contains Task 1 alone. Wave 2 contains Tasks 2–5; they touch separate files and need only Task 1's failing tests, not F10. The controller then merges F10's commit. Wave 3 contains Tasks 6–8; their files are disjoint, and each needs Task 1 plus the F10 merge, but none depends on another wave 3 task. Run the integrated test and typecheck gate after all three tasks land.

### Task 1. Write failing tests for every automated QA scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/ux/settle.test.ts, test/ux/settled.test.ts, test/cli/ux.test.ts, test/mcp/ux-tools.test.ts, test/serve/open-page.test.ts, test/serve/ux-routes.test.ts, test/ux/check.test.ts, test/skills/ux-review.test.ts
**Covers:** S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14

Write the QA plan's assertions before changing behavior. In `settle.test.ts`, cover deterministic manifest bytes, full nested and unindexed set, exact byte hashes, commit contents, replacement on re-settle, fail-before-mutation, and injected git commit failure with status and prior-manifest rollback (S3, S7, S8). In new `settled.test.ts`, cover sorted added/changed/removed findings, missing hashed path, byte-only changes, index-only edits, legacy `unhashed`, every malformed/duplicate/unsorted/inconsistent/unreadable/symlinked record case, Draft ignoring stale records, bad status, and missing/empty/unsafe mockups (S4–S7). Include a matching approved case and stable path/line/message assertions. Use F10's public hash contract in fixtures without writing a second production walker or digest.

Assert CLI human findings then final `settled: <state>`, JSON with exactly `findings` and `settled`, and exit codes across all states in `test/cli/ux.test.ts` (S9). Assert MCP structured results and successful tool invocation for validation findings in `test/mcp/ux-tools.test.ts` (S10). Add a focused configured-origin UX `open_page` assertion in `test/serve/open-page.test.ts` if its existing route assertion does not prove the full result (S11). Write F10 integration assertions for exact recursive listing with asset omission and named missing/escaping/unsupported references in `test/serve/ux-routes.test.ts` and `test/ux/check.test.ts` (S12); do not implement F10 behavior. Add `test/skills/ux-review.test.ts` assertions for rendered page pane ask, approval-before-settle, check-after-settle, drift iteration, no direct artifact edits, CLI/MCP success and error frames, and hybrid guidance (S13–S14). For a not-yet-existing `settled.ts`, import dynamically inside tests where needed so the rest of the inventory still runs. Assert the current red failures and read the output with `npm run test:file -- <files above>`; existing S11 behavior may already pass.

### Task 2. Update the ux-review controller flow

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** plugin/skills/ux-review/SKILL.md
**Covers:** S13, S14

Edit the skill prose only. Have U3 open `open_page({ ref: slug, kind: 'ux' })`, print the returned serve-origin `/ux/<slug>/` URL, ask for explicit approval in the pane, call `ux_settle` only after yes, then call `ux_check`; proceed to `/prd` only on `settled: settled` and empty findings. Return “More changes first” or later `changed` to U2 through `ux-designer`, recheck, re-review, and re-settle. Handle `unhashed` by new rendered-page approval and `invalid` by repair before approval. Preserve snapshots, versions, annotator, and the rule that the controller never edits `ux.md` or `mockups/`. Tell the designer to supply HTML for UI, `.txt`/`.ansi` command, success, and error frames for CLI/MCP, and both for hybrid reviews. Run `npm run test:file -- test/skills/ux-review.test.ts` and read results.

### Task 3. Expose the review result through CLI and MCP

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/cli/ux.ts, src/mcp/ux-tools.ts
**Covers:** S9, S10

Route public `ux check` and `ux_check` through the declared `checkReview(root, slug): { findings, settled }` interface in `src/ux/settled.ts`; leave structural `check` for settlement and F10. Human CLI output is existing finding lines (or `No findings.`) followed by `settled: <state>`; JSON is exactly `{ findings, settled }` with no trailing human line. CLI exits 0 only for empty findings with `draft` or `settled`, otherwise 1. MCP returns the same structured fields without turning validation findings into a tool error. Update tool descriptions to mention settlement. Run `npm run test:file -- test/cli/ux.test.ts test/mcp/ux-tools.test.ts`; the unresolved `settled.ts` import is expected until Task 6, so do not change the declared contract to make an incomplete wave appear green.

### Task 4. Finish the worktree-local sign-off seed and verify open_page

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** .maestro/docs/features/agent-gates-mockup-ux/F11-ux-review-on-the-rendered-page/signoff-seed.sh, test/serve/open-page.test.ts
**Covers:** S11

Keep `signoff-seed.sh` as the QA plan's one setup command. It must recreate only `.maestro/docs/ux/f11-rendered-review/` in the current worktree, guard against symlink/path escape before deleting or writing, remain idempotent, and remove only that slug on `--reset`. Seed the required-section Draft index; `checkout.html`, `output.txt`, `errors/failure.ansi` with **actual ANSI escape bytes**, and `nested/confirmation.htm`; plus nonrenderable `style.css` and an in-slug `.gitignore` containing `*`. Keep it executable and avoid a network or model dependency. Run setup twice, verify the same fixture bytes and the four-file renderable inventory, run `--reset`, and verify cleanup and git status. Use the Task 1 `open_page` test to confirm `{ ref: slug, kind: 'ux' }` returns the configured origin and `/ux/<slug>/`; run `npm run test:file -- test/serve/open-page.test.ts`. Do not alter F10's serving code.

### Task 5. Document ux-review settlement for operators

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** none

Edit only `docs/setup.md` (the `tech-writer` role is confined to `docs/**`). Near the existing serve and UX review guidance, document `maestro ux check <slug>` human and `--json` results, the `draft`/`settled`/`changed`/`unhashed`/`invalid` states, nonzero exit on findings or unsettled Approved reviews, and `ux_settle` committing `settled.json` with `ux.md` and the complete renderable tree after pane approval. Clarify that `.txt`/`.ansi` command and error frames share the served review page with HTML mockups. Keep the existing F9 terminal-panel and F10 listing descriptions accurate; do not edit skill or feature docs. Read back the edited section for consistency.

### Task 6. Implement settlement-state checks using F10 hashes

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1
**Files:** src/ux/settled.ts
**Covers:** S4, S5, S6, S7, S9, S10

Start only after the controller merges F10. Add `checkReview` and `SettlementState`/`UxCheckResult` in this new file. Run F10's structural/index `check` first; Draft ignores any record and returns `draft` plus structural findings. Approved loads and schema-validates a non-symlinked `settled.json`, then compares it with `hashRenderables(paths.mockups)` over the full recursive set. Match gives `settled`; missing record gives `unhashed`; path/byte differences yield one sorted `review changed: added|changed|removed mockups/<path>` finding per file and `changed`; malformed, duplicate, unsorted, inconsistent, symlinked, unreadable, missing/empty/unsafe tree cases yield `invalid` with path-specific findings. Preserve structural findings in every result, report a digest-only mismatch as invalid, and never let a walker error claim success or throw past CLI/MCP. Use repo-relative manifest finding path and line 1 as specified in the HLD. Do not edit F10's `check.ts` or `renderables.ts`. Run `npm run test:file -- test/ux/settled.test.ts test/cli/ux.test.ts test/mcp/ux-tools.test.ts` and `npm run typecheck` after Task 3's import is present; read failures and fix root causes in this task's file.

### Task 7. Commit the exact renderable snapshot on approval

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1
**Files:** src/ux/settle.ts, src/ux/paths.ts
**Covers:** S3, S7, S8

Start only after the controller merges F10. Before changing status, validate the safe review directory and reject a symlinked manifest; run strict structural/index `check`, then F10's `hashRenderables` on the full set. Write deterministic `{ digest, files }` JSON with final newline, replace a previous record on re-settlement, and include `ux.md`, `mockups/` including deletions, and `settled.json` in the existing `git add` and `git commit --only` approval transaction. Add a settled path to `uxPaths` if useful. Rehash after commit and refuse a successful result if bytes changed across approval. On preflight refusal, mutate nothing. On commit failure, restore the old status and old manifest bytes (or remove a newly created record), surface the original git error, and avoid claiming approval. Do not implement F10's hashing or index parser. Run `npm run test:file -- test/ux/settle.test.ts` and `npm run typecheck`; inspect the commit-path and rollback assertions.

### Task 8. Verify F10 integration on the F11 branch

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 1
**Files:** test/serve/ux-routes.test.ts, test/ux/check.test.ts
**Covers:** S12

Start only after the controller merges F10. Run `npm run test:file -- test/serve/ux-routes.test.ts test/ux/check.test.ts` and inspect the Task 1 integration assertions: `/ux/<slug>/` lists the exact recursive `.html`/`.htm`/`.txt`/`.ansi` set, omits assets and unsafe entries; the feature mockup listing follows F10's filter; and bad index references name missing, escaped, or unsupported paths. Validate the shared digest fixture and exported API against F11's architecture before Tasks 6–7 finish. This is a verification task: do not implement or edit F10-owned `src/ux/renderables.ts`, `src/ux/check.ts`, or listing routes. If F10's merged behavior fails, report the precise contract mismatch to the controller for integration resolution. Re-run the two integration files after any F10 resolution.
