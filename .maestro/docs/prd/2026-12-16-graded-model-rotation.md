# Graded model rotation
**Status:** Draft

## Problem

Model rotation is blind to outcomes. A model that does poor work for a role keeps its share of that role's runs; the only way anyone notices is through redo work and escalations they happen to catch. `/maestro:tune` balances subscription budgets across runtimes, but nothing tells a user which model is the best value for a role within those budgets. Spend is visible in `maestro costs`; spend per unit of good work is not. Providers also ship updates that quietly shift a model's quality up or down, and new models arrive, so a fixed rotation can't keep up even if it were tuned correctly once.

This repo is itself a heavy multi-runtime, multi-model user of its own rotation (`src/routing/pick.ts`, `src/routing/rotate.ts`), so the gap is concrete here: `rotate()` currently ranks candidates by 24-hour load and, for prepaid runtimes, by budget share (`rotate.ts:62-163`); it has no notion of which model is doing good work for a role. The approved concept and the 2026-12-16 discovery interview (notes at `.maestro/docs/prd/2026-12-16-graded-model-rotation.notes.md`) settle the shape of a fix; this PRD turns that into deliverable slices.

## Who it serves

- **Maestro users running several runtimes and models per role** (starting with this repo's own rotation): they want rotation to move toward the models that do good, cost-effective work for each role, without manually re-tuning every time a provider ships an update.
- **Controllers and session users**: they see drift notices at session kickoff and wrapup, so a quality regression or a newly strong model surfaces in the course of normal work instead of requiring a dashboard check.
- **Operators who configure the rollout**: grading is opt-in and off by default, and starts in shadow mode; an operator decides when to enable it and when to switch reweighting on for a role.

## Outcomes

1. **Grading coverage is observable and evidenced.** Once grading is enabled, every eligible finished run (excluding grader runs and non-LLM-runtime runs such as `pr-watch`'s `gh`) produces a stored grade with evidence within one grader dispatch of its conclusion. *Verify:* over a week of live or replayed runs, compare the count of eligible concluded runs against stored grades; spot-check evidence on a sample against the run's actual report and diff.
2. **Shadow mode changes nothing about routing.** With grading enabled and reweighting off (the default state after opt-in), `rotate()`'s ranking for every role is identical to today's. *Verify:* run the existing `rotate()` unit tests and a side-by-side diff of ranking output, with and without grading enabled, over the same usage snapshot.
3. **A degraded model is caught within about a week, in shadow mode first.** Seeded with a role that has at least 20 graded runs in 7 days, injecting consistently low grades for one model drops its computed GPA-proportional target and produces a drift notice within 7 days of the injected degradation; with reweighting switched on, the model's actual share moves toward that target under the damping cap. *Verify:* a seeded-data test that injects a degrading grade pattern over a simulated week and checks that (a) a drift notice exists within 7 simulated days, and (b) once reweighting is on, the share change is visible in the GPA report. This is a shadow-mode and test-level acceptance criterion; detection speed against a real provider regression can only be confirmed after live use.
4. **Users can see GPA and real cost per model, per role.** The GPA report (CLI and MCP) shows, for any role with graded history, each model's rolling 7-day GPA, letter grade, graded-run count, and cost/token efficiency. *Verify:* run the report for a role with seeded grade history and check the figures against the underlying `runs`/`attempts`/grade rows.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Grade storage and migration | Grading | Maestro users | — | |
| F2 | Grader role and finish trigger | Grading | Maestro users | F1 | |
| F3 | Outcome signal capture and amendment | Grading | Maestro users | F1, F2 | |
| F4 | GPA computation and report | Reporting | Maestro users | F1 | |
| F5 | Shadow-mode reweighting inside rotate() | Rotation | Maestro users; operators | F4 | |
| F6 | Probation, floor and damping | Rotation | Maestro users | F5 | |
| F7 | Drift notices in kickoff, wrapup and the report | Reporting | Maestro users; controllers/session users | F4, F6 | |
| F8 | Grader agreement metric | Reporting | Maestro users; operators | F3, F4 | |

### F1. Grade storage and migration

As Maestro, I want a durable per-(role, model) grade record with evidence and an amendment history, so later signals can revise a grade without a second LLM call and without losing the original evidence.

- Given the per-checkout `.maestro/maestro.db` has no grade tables, When an append-only migration runs (following the repo's append-only migration rule in `src/store/migrations.ts`), Then it adds a grades table (run id, role, model, runtime, rubric score, outcome score, efficiency score, blended score, letter grade, evidence, created_at) and a grade-amendments table (grade id, triggering signal, prior score, new score, evidence, amended_at).
- Given a grade exists for a run, When a later outcome signal arrives (F3), Then Maestro appends a new amendment row linked to that grade; the original grade row's rubric score and initial evidence are never rewritten, so the full history stays readable.
- Given grading is disabled in configuration, When any run concludes, Then no grade or amendment row is written for it.

### F2. Grader role and finish trigger

As a Maestro user with grading enabled, I want every eligible finished run graded automatically on a cheap, cross-runtime tier, so quality is measured without an added workflow step.

- Given a run concludes (`concludeRun()` in `src/dispatch/conclude.ts`, called from `wait()` in `src/dispatch/wait.ts`) and grading is enabled, When that run is not itself a `grader`-role run and did not run on a non-LLM runtime (for example `pr-watch`'s `gh`), Then Maestro dispatches a `grader` role run on its configured cheap tier, carrying a `reviews:`-style tag that forces it onto a runtime different from the graded run (reusing the mechanism at `src/dispatch/launch.ts:615-629` and `src/routing/pick.ts:91-98`), and passes it the graded run's task, report, and diff.
- Given the grader run finishes with a rubric score, When Maestro stores the grade (F1), Then it blends that rubric score with whatever outcome and efficiency signals are already available at that moment, using the configured 50/30/20 (rubric/outcome/efficiency) weights, with the outcome weight folded into the rubric weight when no outcome signal is yet available.
- Given a concluding run is itself a `grader`-role run, or ran on a non-LLM runtime, When Maestro evaluates it for grading, Then it skips grading entirely and dispatches no grader run for it.

### F3. Outcome signal capture and amendment

As a Maestro user, I want a run's real outcome — redo, rejection, reviewer verdict, escalation, or test result — folded into its grade as it becomes known, so the grade reflects what actually happened, without another LLM call.

- Given a controller redoes or rejects a run's work, When it records that verdict through an explicit verdict tool or CLI command (new surface; exact shape open, see Risks), Then Maestro stores that outcome signal against the run it concerns.
- Given a run has a stored grade and a new outcome signal becomes available afterward (a reviewer verdict via `reviewerVerdict()` in `src/queue/member-removal.ts`, a QA result in `run_qa_results`, or an escalation/fallback reason from `after()` in `src/routing/after.ts`), When Maestro detects it, Then it recomputes the blended score and letter grade arithmetically (no LLM call), appends an amendment row (F1) recording the prior score, the new score, and which signal triggered the change, and leaves the original rubric score untouched.
- Given no outcome signal ever arrives for a run's grade, When that grade is read, Then its 30% outcome weight is attributed to the rubric score, per the configured blend.

### F4. GPA computation and report

As a Maestro user, I want a rolling 7-day GPA per (role, model), with its evidence and cost, visible from the CLI and MCP, so I can see which models are doing well without reading raw grade rows.

- Given stored grades (with any amendments applied) for a role and model within the trailing 7 days, When GPA is computed, Then it averages their current blended scores into a 0–4 GPA and letter grade, recomputed daily.
- Given a user runs the GPA report from the CLI or the equivalent MCP tool, When it renders for a role, Then it lists each model's GPA, letter grade, graded-run count in the window, and cost/token efficiency, drawn from the grade and run/attempt data.
- Given a role or model has zero grades in the trailing 7 days, When the report renders that cell, Then it is shown as ungraded, not as a zero GPA.

### F5. Shadow-mode reweighting inside rotate()

As a Maestro user, I want to turn grading on and watch GPA and shares before any routing changes, so I can trust the data before it drives rotation.

- Given grading is enabled but reweighting is off for a role (shadow mode, the default once a user opts in), When `pick()`/`rotate()` choose a model for that role, Then the resulting ranking is identical to today's: GPA data is computed and reported (F4) but never read inside `rotate()`.
- Given a user switches reweighting on for a role, When `rotate()` ranks that role's candidates, Then it applies a per-(role, model) weight derived from GPA inside the existing budget-share ordering produced by `/maestro:tune` (`src/budget/tune.ts`, `sustainableRate()` in `src/budget/effective.ts`), without changing which tiers or models are candidates and without touching the escalation/fallback logic in `after()`.
- Given reweighting is switched on for one role, When another role has not had it switched on, Then that other role's ranking is unaffected.

### F6. Probation, floor and damping

As a Maestro user, I want new models protected by a small floor share and GPA weight changes to move gradually, so one bad or lucky week can't starve or dominate a model.

- Given a model has fewer than 10 grades in the rolling 7-day window for a role, When reweighting is on for that role, Then it keeps a fixed 10% share (configurable) regardless of its partial GPA.
- Given daily recompute runs for a role with reweighting on, When a model's GPA-proportional target share differs from its current share, Then the share moves toward that target by at most a capped step (default 10 percentage points per day, configurable), never jumping directly to the target.
- Given any graded model's computed target share would fall below 5%, When daily recompute applies it, Then its share is raised to a 5% floor so it keeps enough work to recover.
- Given a role has fewer than 20 graded runs in the trailing 7 days, When daily recompute runs, Then reweighting stays off for that role and its configured rotation is used unchanged, even though every run in that role is still graded and reported (F2, F4).

### F7. Drift notices in kickoff, wrapup and the report

As a Maestro user, I want to be told in plain language when a model's grade or share moves sharply, so I notice a regression or a newly strong model without watching a dashboard.

- Given daily recompute finds a role/model's GPA or share has moved beyond a configured threshold, When it completes, Then Maestro stores a drift notice with plain-language text (for example, "codex-x dev GPA 3.6 → 2.4 this week; share cut 30% → 12%") referencing the role, model, and period.
- Given unread drift notices exist, When a session runs kickoff or wrapup (`src/session/kickoff.ts`, `src/session/wrapup.ts`), Then they are shown in that summary, and they remain unread until the user acknowledges them, not merely because a session ended.
- Given unread drift notices exist, When a user runs the GPA report (CLI or MCP), Then the same notices appear there, and acknowledging a notice through either surface marks it read everywhere.
- Given a daily recompute finds no threshold crossed, When it completes, Then no drift notice is created.

### F8. Grader agreement metric

As a Maestro user, I want to know how often a grader model's rubric score agreed with what later actually happened, so I can judge whether to trust a particular grader model.

- Given a grade has a rubric score and a later outcome signal (F3) that resolves to a clear direction (for example, a high rubric score followed by rejection is disagreement), When agreement is computed, Then it is tallied per grader model as a directional agreement percentage, using only signals already stored, with no additional LLM call.
- Given a user reads the GPA report, When grader agreement is shown, Then it appears per grader model, listed separately from the GPA of the roles that model grades.
- Given a grade's outcome signal is ambiguous or absent, When agreement is computed, Then that grade is excluded from the agreement denominator rather than counted toward either side.

## Out of scope

- **Overriding `/maestro:tune` budget shares.** Reweighting acts inside the shares `/maestro:tune` sets; it never changes them.
- **Bandit or other learning-router maths.** The probation share (F6) covers exploration simply.
- **League tables or relegation views.** The GPA report is a plain listing, not a competitive presentation.
- **Grading the grader beyond the agreement metric (F8).** No second-order grading layer.
- **Grading per task type, finer than per role.** Grades and GPA stay at (role, model) granularity.
- **Grading a sample of runs instead of every eligible run.** Sampling is not in scope; every eligible run is graded (F2).
- **Changing tiers or escalation logic.** Reweighting never alters which tiers exist, which models are candidates, or `after()`'s fallback behavior.

## Risks and open questions

- **Controller redo/reject capture mechanism (open).** F3 assumes a new explicit verdict surface (a CLI command or MCP tool a controller calls when it redoes or rejects work). Neither the exact shape nor controller adoption is settled; design should confirm the surface and whether it will reliably be used before relying on it as a primary outcome signal.
- **Per-role rubric content (open, kept short here).** Each graded role needs its own short quality rubric for the 50% rubric weight. This PRD does not draft rubric text per role; design/HLD should write one short rubric per role (dev, reviewer, qa, architect, and so on) and expect to iterate after seeing real grader output.
- **Grader cost cap (open).** The grader role already runs on a cheap tier, which bounds most of its cost, but there is no numeric cap yet on grader spend or tokens per run or per week. Design should set one (for example, a per-run token/cost ceiling and a weekly grader-spend ceiling visible in `maestro costs`) before rollout, and decide what happens when it is hit — skip grading that run, or queue it.
- **Noisy or gameable grades, and feedback loops (carried from the concept).** LLM grading inconsistency and sparse outcome signals could move routing on bad data; a demoted model could get too few further grades to recover, or weights could swing week to week. Shadow mode (F5) and the agreement metric (F8) are the planned mitigations; whether they are enough can only be judged after running shadow mode in this repo for a real period.
- **GPA report exact shape (open, kept to data contents here).** F4 specifies what the report must show (GPA, letter, graded-run count, efficiency, per model and role); the literal CLI/MCP output format — table columns, flags, pagination — is left to implementation.
- **Amendment ordering under concurrent signals (open).** If two outcome signals for the same run arrive close together (for example a redo and a reviewer verdict), F3 does not specify whether each amendment recomputes from the prior amended state or from the full available signal set each time. Implementation should pick one approach and document it, since it affects the amendment history's meaning.
- **Drift threshold tuning (open).** F7's "moved sharply" threshold needs a numeric default for rollout; the right value is unknown until shadow-mode data from this repo's own rotation is available, and should be revisited after the first few weeks of use.
