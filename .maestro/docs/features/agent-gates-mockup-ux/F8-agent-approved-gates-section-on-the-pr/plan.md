# Plan: Agent-approved gates section on the PR

**Status:** Approved
**Feature:** F8 Agent-approved gates section on the PR (#269)
**PRD:** .maestro/docs/prd/2026-11-13-agent-gates-mockup-ux.md@1bb4452
**Architecture:** .maestro/docs/features/agent-gates-mockup-ux/F8-agent-approved-gates-section-on-the-pr/architecture.md@410e3e0
**UX:** .maestro/docs/features/agent-gates-mockup-ux/F8-agent-approved-gates-section-on-the-pr/ux.md@c9a7f91
**QA plan:** .maestro/docs/features/agent-gates-mockup-ux/F8-agent-approved-gates-section-on-the-pr/qa-plan.md@3e875e8

## Global constraints

- Work test first. Task 1 is alone in wave 1 and writes failing tests for every automated QA scenario S1–S10 before production changes. Later implementation tasks must make those assertions pass without weakening them. Preserve the approved PRD, architecture, UX, mockups, and QA plan. The F6 `FeatureAudit` projection is the sole PR audit input; F2 event records remain authoritative.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), relative imports ending in `.ts`, and no new dependencies or native modules. Only `src/config/` and `src/runner/` may read `process.env`, except the documented OpenCode plugin entry point. Pass environment, clock, and probe through existing interfaces. No migration is required.
- Keep the exact whole-line PR markers and validate zero or one correctly ordered pair before editing. Preserve bytes outside an existing managed interior. Insert after caller prose and before a final `Closes #N`; remove a valid stale block for confirmed absence only. An unavailable or corrupt audit is unknown: validate markers, leave the supplied body byte-for-byte unchanged by audit enrichment, and emit a safe diagnostic; the existing missing-`Closes` append still applies afterward. Never infer a feature from a linked issue number without its PRD marker. Do not fetch or merge the remote PR body.
- Test with disposable Git repositories, temporary checkout-local SQLite stores, seeded F2 gate events, `fakeGh`, and fake tracker responses. Never call a real GitHub API, tracker, model CLI, or cmux session. The sign-off seed must use a temporary SQLite file inside a script-created temp directory marked as its own fixture root; refuse any store path outside that directory, and never touch a user's shared database or credentials. Each run starts fresh, and `--reset` removes only its marked disposable artifacts. No sign-off accounts, flags, services, or ports are needed.
- Run targeted tests with `npm run test:file -- <files>`; never use bare `node --test`. After implementation, run `npm run typecheck` and `npm run test:quiet` and read their output. Acquire and release a Maestro lease around heavy commands. The controller dispatches `qa` for the pre-PR full-suite gate and reviews each diff with `git diff` and the `reviewer` role. Do not use approval or sandbox bypass flags. Commits require the AGENTS.md trailers.
- `Tier: pool` means omit the tier override. Tasks in the same wave own disjoint files. Task 2 owns the pure editor; Task 3 owns PR integration, so their dependency controls readiness. Task 5 may proceed with Task 2 because its only file is `docs/setup.md`.

## Waves

Wave 1 contains Task 1 alone: establish red tests for S1–S10. Wave 2 contains Tasks 2 and 5 on disjoint files: implement the pure renderer/editor and document the PR body behavior. Wave 3 contains Task 3: connect feature resolution, F6 audit reading, and the editor to `prCreate`. Wave 4 contains Task 4: provide and exercise the disposable sign-off seed against the completed integration. After wave 4, run targeted tests, typecheck, and the leased full suite; resolve concrete failures before reviewer, QA, and sign-off handoff.

### Task 1. Write failing tests for every automated PR audit scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/pr/agent-gates.test.ts (new), test/pr/create.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10

Write `F8 S<n>` tests for each QA row before editing `src/`. In the pure-module tests, exercise one complete section, exact marker lines, insertion before a final caller-supplied `Closes`, replacement with byte-exact surrounding prose, identical rerender, complete removal, and every malformed structure: unmatched, reversed, nested, and duplicate markers. Test `validateAgentGatesMarkers` directly: valid input returns without changing content, and each malformed structure throws. Marker-looking substrings in ordinary prose remain ordinary text. Seed `FeatureAudit` objects covering approved and blocked rounds, findings and reasons, failure reason, strongest objection, both same-runtime values, escalation positions/open findings, and a final human verdict. Assert only F6 fields appear, Markdown/newline and marker-looking stored text cannot create a heading, closing line, or delimiter, and no run ID or revision hash is fabricated.

Extend `test/pr/create.test.ts` using `fakeGh`, its existing linked-issue worktree state, and a temporary store with F2 gate events. Cover initial POST, PATCH with changed audit, missing-`Closes` append order, no-record/non-feature/no-feature removals, a canonical feature branch that does not query the tracker, and an issue-numbered branch resolved only through a linked fake issue's `PRD: <path>@<sha> F<n>` marker. Both branch fixtures need a real PRD Markdown file with a Sub-features table and the matching feature folder on disk in the disposable repository: `refFor`/`currentRef`/`featuresIn` resolve from those files (`src/feature/ref.ts`). Separately assert no-marker issue, missing PRD, tracker failure, feature-resolution failure, store-read failure, and corrupt/unsupported events; unknown failures preserve the supplied body and produce a diagnostic without stored text. For both store and tracker failure, explicitly test the intersection with body validation: malformed existing markers cause no POST/PATCH, while a valid existing section reaches POST/PATCH byte-for-byte unchanged, including its markers and interior. Assert malformed markers cause neither POST nor PATCH on the normal path too. Keep absent-module imports inside test callbacks if needed so the red test inventory remains collectible. Run `npm run test:file -- test/pr/agent-gates.test.ts test/pr/create.test.ts` and record the actual red failures. Do not edit production or run the full suite in this task.

### Task 2. Render and edit the managed PR section

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/pr/agent-gates.ts (new)
**Covers:** S1, S2, S3, S4, S8, S9, S10

Implement `renderAgentGates(audit: FeatureAudit): string`, `validateAgentGatesMarkers(body: string): void`, and `applyAgentGatesSection(body: string, audit: FeatureAudit | undefined): string` as pure deterministic functions. The validator throws on malformed markers and never changes content; `applyAgentGatesSection` calls it internally. Render one `## Agent-approved gates` section with `###` HLD, QA plan, and plan headings as reported by F6, in its gate/round order. Include every available verdict, finding, blocking reason, strongest objection or failure reason, same-runtime evidence, escalation position/open finding, and human verdict/reason. Escape or normalize all stored strings as Markdown text, including newlines and delimiter-looking content. Do not parse F2's stage-document Markdown or display unavailable fields.

Use the architecture's exact whole-line start/end comments. Before editing, reject unmatched, reversed, nested, and duplicate markers with a clear body error. A single valid block keeps marker positions and replaces only its interior. With `undefined`, remove that block and its insertion-owned separators; with no block, insert after prose and before a final standalone `Closes #N`. Preserve all other caller bytes and make a repeated application byte-identical. Run `npm run test:file -- test/pr/agent-gates.test.ts` and read the result.

### Task 3. Enrich `prCreate` from the feature audit

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Tasks 1, 2
**Files:** src/pr/create.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S10

After the existing worktree and linked-issue lookup, try `refFor(o.cwd, ctx.env)` first. Only for `FeatureError('not_found')` and a linked issue, retry `refFor(o.cwd, ctx.env, '#N')`; rely on the existing tracker/PRD-marker resolution and never attribute the issue number alone. A branch-resolved non-feature ref takes precedence over fallback. For a feature, read `featureAudit(ctx.store, ref)`; for confirmed no feature or empty projection, pass `undefined` to the pure editor. Invoke the editor before `create.ts` appends a missing `Closes` line and before GitHub POST/PATCH.

For any other resolution, tracker, store, or corrupt-event error, call `validateAgentGatesMarkers(o.body)` without applying or removing a section, then pass the original supplied body byte-for-byte through the existing missing-`Closes` append and GitHub write path if validation succeeds. Emit a safe diagnostic through the existing logging path and continue PR creation. Do not turn unknown into absence. Malformed markers must fail before a GitHub body write even on this unknown path. Keep the existing caller-body ownership, push, create/update response, and linked-issue comment behavior. Run `npm run test:file -- test/pr/agent-gates.test.ts test/pr/create.test.ts` and `npm run typecheck`; inspect every failure.

### Task 4. Provide the disposable sign-off seed

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3
**Files:** .maestro/docs/features/agent-gates-mockup-ux/F8-agent-approved-gates-section-on-the-pr/signoff-seed.sh (new), .maestro/docs/features/agent-gates-mockup-ux/F8-agent-approved-gates-section-on-the-pr/signoff-seed.ts (new)
**Covers:** S1, S2, S3, S4, S5, S6, S9, S10

Add an executable, idempotent shell entry point and a small TypeScript fixture driver for the QA plan's setup command. Create only a disposable Git repository and temporary SQLite store, with canonical and issue-numbered branches, matching PRD/feature fixtures, fake GitHub/tracker state, and F2 round, escalation, same-runtime, failure, and human-verdict events for HLD, QA plan, and plan. Print labeled PR bodies for first creation with supplied and appended `Closes`, changed-audit rerun, unchanged rerun, no-record and non-feature removal, linked-issue fallback, no-marker/missing-PRD absence, escaped stored text, and verdict states. Include caller-authored prose and `Closes #269` where relevant. No real GitHub, tracker, model, or mux process may run.

Use a fresh temporary SQLite file and fake GitHub state on every seed run. Follow F6's `signoff-seed.sh` root guard: create a fixed-name fixture directory below the physically resolved temp base, place a unique marker file inside it, reject symlinked, unmarked, or misplaced roots, and refuse any store path outside that marked directory. `--reset` removes only that marked disposable repository/store root and is safe to repeat. Existing sibling branches have seed scripts but no dedicated seed-script test pattern in this checkout, so exercise this script twice for idempotence, inspect the labeled output, run `--reset` twice, and verify only the intended artifacts were removed. Run focused `npm run test:file -- test/pr/agent-gates.test.ts test/pr/create.test.ts` after the smoke check.

### Task 5. Document the generated PR body section

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** none

Add a concise note in the Pull requests section explaining that `pr_create` adds or refreshes the marked Agent-approved gates section when a feature has recorded gate audits, removes it for confirmed absence, and preserves caller prose and the closing issue line. State that each rerun supplies the full desired PR body, so edits made only on GitHub must be included by the caller to survive the next update. Read the changed section back; do not document unimplemented run IDs or revision hashes.
