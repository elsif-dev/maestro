# Graded model rotation
**Status:** Approved

## Problem

Model rotation is blind to outcomes. A model that does poor work for a role keeps its place in that role's rotation; the only way anyone notices is through redo work and escalations they happen to catch. `/maestro:tune` balances subscription budgets across runtimes, but nothing tells a user which model is the best value for a role within those budgets. Spend is visible in `maestro costs`; spend per unit of good work is not. Providers also ship updates that quietly shift a model's quality up or down, and new models arrive, so a fixed rotation can't keep up even if it were tuned correctly once.

This repo is itself a heavy multi-runtime, multi-model user of its own rotation (`src/routing/pick.ts`, `src/routing/rotate.ts`), so the gap is concrete here: `rotate()` currently returns a total order and `pick()` takes its head, ranked by 24-hour load and, inside the prepaid class, by budget-share reordering (`rotate.ts:62-176`); it has no notion of which model is doing good work for a role, and it never assigns a literal percentage to anything. The approved concept and the 2026-12-16 discovery interview (notes at `.maestro/docs/prd/2026-12-16-graded-model-rotation.notes.md`) settle the shape of a fix; this PRD turns that into deliverable slices that fit how `pick()`, `rotate()`, and the budget code actually work.

## Who it serves

- **Maestro users running several runtimes and models per role** (starting with this repo's own rotation): they want rotation to move toward the models that do good, cost-effective work for each role, without manually re-tuning every time a provider ships an update. They read the GPA report and benefit from reweighting once it is on.
- **Operators who configure the rollout**: grading is opt-in and off by default (`grading.enabled`), reweighting is a second, separate switch (`grading.reweight`), and the built-in `grader` role, its cheap-tier placement, and its spend on `maestro costs` are things an operator sets up and watches before trusting the rest.
- **Controllers and session users**: they see drift notices at session kickoff and wrapup, so a quality regression or a newly strong model surfaces in the course of normal work instead of requiring a dashboard check.

## Outcomes

1. **Grading coverage is observable, with no silent gaps.** Once grading is enabled, every eligible concluded run (role is not `grader`; last attempt's runtime is `claude`, `codex`, `opencode`, or `grok` — today that excludes `pr-watch`'s `watch`/`gh`) ends with exactly one grade row. Runs skipped for being ineligible, or because no other runtime was usable (`no_other_runtime`), are counted in a separate exclusion total rather than silently missing. A grader run that errors or fails to parse leaves a visible `failed` grade job, not a gap. *Verify:* over a week of runs, the sum of (graded + excluded + failed) equals the count of concluded runs; spot-check evidence on a sample of grades against the run's actual report.
2. **Shadow mode changes nothing about routing.** With grading enabled and reweighting off (the default once a user opts in), `rotate()`'s ranking for every role is identical to today's, because grader-role attempts are excluded from the usage `rotate()` and `sustainableRate()`/`tune` read. *Verify:* run `rotate()`'s existing unit tests and a side-by-side diff of ranking output over one usage snapshot that includes grader attempts, comparing grading-enabled against grading-disabled; the rankings must match.
3. **A degraded model is caught within about a week, in shadow mode first.** With a role seeded past the 20-graded-runs/7-day gate, injecting a consistently low grade pattern for one model produces a drift notice (GPA move ≥ 0.5) within 7 simulated days, visible in the GPA report and at kickoff/wrapup — in shadow mode this is GPA movement alone, since no share has moved yet. Once reweighting is switched on for that role, the same model's applied share moves toward its GPA-proportional target under the probation/floor/step rules, and the drift notice's text gains the share clause. *Verify:* a seeded-data test that injects the degrading pattern over a simulated week and checks (a) a drift notice exists within 7 simulated days in shadow mode, and (b) with reweighting on, the GPA report shows the applied share change. Detection speed against a real provider regression can only be confirmed after live use.
4. **Users can see GPA, applied share, and real cost per model, per role.** The GPA report (CLI and MCP) shows, for any role with graded history, each model's rolling 7-day GPA, letter grade, graded-run count, its applied share (or "not reweighted" when the role hasn't crossed the gate or reweighting is off), and that window's cost and tokens. *Verify:* run the report for a role with seeded grade history and check the figures against the underlying `grades`, amendment, and run/attempt rows.

## Grade math

### Component scores

Rubric, outcome, and efficiency are each a number from 0 to 1.

- **Rubric:** the grader's parsed `rubric: <0-1 number>` line (F2).
- **Outcome:** each directional signal present scores 1 (approve, pass, accept) or 0 (changes-requested, reject, redo, failed QA, or an escalation/fallback error). The outcome term is the mean of the directional signals present for that run. `sandbox`/`inconclusive` reviewer results and `resumed` runs are not directional and never enter this term; with no directional signal present, the outcome term does not exist (F3).
- **Efficiency:** the mean of two peer-percentile scores — cost and tokens — among eligible concluded runs of the same role in the trailing 7 days, excluding the run itself. Each score is 1 minus that run's percentile in that peer set (cheaper, or fewer tokens, scores higher). With fewer than 5 peers, or with neither cost nor tokens available, efficiency does not exist for that run. Efficiency is computed once, at first grade, and is never recomputed by a later amendment.

### Blend and letters

Blended score = (0.5 × rubric + 0.3 × outcome + 0.2 × efficiency) × 4, giving a 0–4 scale. When outcome has no signal, its 0.3 weight folds onto rubric; when efficiency doesn't exist, its 0.2 weight folds onto rubric the same way; both can fold at once. Weights are configurable (`grading.weights`); the fold rule holds whatever the configured weights are.

Letters, for a single grade and for a GPA average alike: **A ≥ 3.2, B ≥ 2.4, C ≥ 1.6, D ≥ 0.8, otherwise F.**

**Worked example.** A `dev` run is graded at conclusion with rubric 0.80. No outcome signal exists yet, so its 0.3 weight folds into rubric (effective weights: rubric 0.8, efficiency 0.2). Efficiency comes out to 0.60.

```
blended = (0.8 × 0.80 + 0.2 × 0.60) × 4
        = (0.64 + 0.12) × 4
        = 0.76 × 4 = 3.04  →  B
```

A day later a reviewer approves the related PR — a positive outcome signal. The amendment recomputes with the full weights restored and the frozen efficiency score:

```
blended = (0.5 × 0.80 + 0.3 × 1.0 + 0.2 × 0.60) × 4
        = (0.40 + 0.30 + 0.12) × 4
        = 0.82 × 4 = 3.28  →  A
```

The grade row's rubric score (0.80) and initial evidence are unchanged. The amendment stores the prior blend (3.04, B), the new blend (3.28, A), and the full signal set that produced it (one approve).

### Share ledger

Reweighting (F7) keeps a persisted per-(role, model) share, applied **only within the candidate class that already supplies today's head** — the prepaid class (free or subscription) when it has a usable candidate, otherwise the API class (`rotate()`, `rotate.ts:57-58, 141-172`). It never moves a model across that boundary, never writes `budget_overrides`, and never changes `sustainableRate()`.

Each UTC day, for a role's eligible class:

1. A model with fewer than 10 grades in the trailing 7 days (probation) targets a fixed 10% share.
2. A model with 10 or more grades (graduated) targets a GPA-proportional split of the remaining share (100% minus the probation total), subject to a 5% floor.
3. If probation targets alone sum past 100%, scale them down to sum to 100% and give every graduated model 0% that day.
4. Normalize so all targets in the class sum to exactly 100%.
5. Move each model's applied share toward its target by at most 10 percentage points that day (the damping cap); a model already within 10 points of its target reaches it exactly.

**Worked example.** A role's prepaid class has three models. Yesterday's applied shares: A 30%, B 10%, C 60%. B is on probation (8 grades/7d) and targets a fixed 10%. A and C are graduated with GPAs 3.6 and 2.0; they split the remaining 90% by GPA: A targets 90% × 3.6/5.6 ≈ 57.86%, C targets 90% × 2.0/5.6 ≈ 32.14%. Both clear the 5% floor, and 10 + 57.86 + 32.14 = 100, so no further normalization is needed.

Applying the capped step: A's gap is +27.86 points, capped to +10 → A moves to 40%. C's gap is −27.86 points, capped to −10 → C moves to 50%. B's gap is 0 → B stays at 10%. Applied shares after the step: 40 + 10 + 50 = 100%, the same total as before the step (30 + 10 + 60 = 100%).

### Agreement (F6)

Per grader model, a graded run counts as **disagreement** when its rubric score is ≥ 0.6 and its resolved outcome term is negative (0), or when its rubric score is < 0.4 and its resolved outcome term is positive (1). The reverse pairings count as **agreement**. A rubric score from 0.4 up to 0.6, or a run whose outcome term never resolved (no directional signal recorded), is excluded from the denominator entirely.

## Sub-features

| Id | Sub-feature | Epic | Serves | Depends on | Issue |
| --- | --- | --- | --- | --- | --- |
| F1 | Config switches and built-in grader role | Rollout | Operators | — | #468 |
| F2 | Grade a finished run and show it | Grading | Maestro users | F1 | #469 |
| F3 | Amend grades from later signals | Grading | Maestro users | F2 | #470 |
| F4 | GPA report | Reporting | Maestro users | F2, F3 | #472 |
| F5 | Drift notices and acknowledgement | Reporting | Controllers; session users | F4 | #473 |
| F6 | Grader agreement | Reporting | Operators; Maestro users | F3, F4 | #474 |
| F7 | Reweight a role inside its budget shares | Rotation | Maestro users; operators | F4, F5 | #475 |

### F1. Config switches and built-in grader role

As an operator, I want grading off by default behind explicit switches, and a built-in cheap, cross-runtime grader role, so enabling grading is a deliberate, reversible choice and grading has somewhere to run.

- Given a config with no `grading` key, When a run concludes, Then no grader is dispatched, no grade row is written, and `rotate()`'s ranking is unchanged (defaults: `grading.enabled` false, `grading.reweight` false).
- Given an operator sets `grading.enabled: true`, When Maestro loads config, Then `ConfigSchema`/`LocalConfigSchema` (`src/config/schema.ts:322-348, 441-455`) accept `grading.weights` (default 0.5/0.3/0.2), `grading.probation.grades` (10), `grading.probation.share` (0.10), `grading.floor` (0.05), `grading.step` (0.10), `grading.minGradedRuns` (20), and `grading.drift.gpaDelta`/`shareDelta` (0.5 / 0.10); an invalid value fails config load with a clear diagnostic rather than silently defaulting.
- Given `grading.enabled` is true, When Maestro resolves the `grader` role, Then it is a built-in role (`agents/agents.yml` plus a new `agents/grader.md`) whose candidate list is cheap tiers only, with no `default_tier`, declaring `weight` and `prompt_file` like other built-in roles (`src/config/builtin.ts:11-14`). Its prompt's rubric is one short, generic rubric shared by every graded role for now; per-role rubric text stays a later follow-up and is not a dependency here. The prompt ends its report with a single `rubric: <0-1 number>` line; a report Maestro cannot parse that way fails the grader job (F2) rather than storing a guessed score, and is retried once.

### F2. Grade a finished run and show it

As a Maestro user, I want every eligible finished run graded on a cheap, cross-runtime grader as soon as it concludes, and I want to read that grade back by run id, so grading produces a visible, checkable result from day one.

- Given grading is enabled and a run concludes (the compare-and-set that wins in `concludeRun()`, `src/dispatch/conclude.ts:6-13`, called from `wait.ts`, `stop.ts`'s `concludeEnded`, `launch.ts`'s `concludeHostFailure`, or `lease/wait.ts`), When that run's role is not `grader` and its last attempt's runtime is one of `claude`, `codex`, `opencode`, or `grok` (today that excludes `pr-watch`'s `watch`/`gh`, `src/pr/watch.ts:83-89`), Then the same transaction inserts one `grade_jobs` row, unique on `run_id`, with status `pending`.
- Given a `grade_jobs` row is pending, When that transaction commits, or Maestro starts a `dispatch` or `wait` call afterward, Then Maestro drains pending jobs by launching a detached `grader` run tagged `reviews:<graded run id>`, so `launch.ts` passes `reviewsRuntime` and `pick()` prefers a different runtime (`launch.ts:615-622`, `pick.ts:91-97`); the drain never runs inside `concludeRun()`'s own transaction, and a job already `dispatched` is not launched twice.
- Given every usable grader candidate shares the graded run's own runtime, When Maestro would otherwise dispatch, Then it does not; the job's status becomes `skipped` with reason `no_other_runtime`, and no grade is written for that run.
- Given a grader run finishes and its last line parses as `rubric: <0-1 number>`, When Maestro stores the grade, Then it writes one row in a new `grades` table (migration appended to the main-checkout `.maestro/maestro.db`, `src/store/migrations.ts`, after `2026-12-02-merge-queue-lock-waiting-on`) keyed by `run_id`, holding role, the graded run's last attempt's runtime/tier/model/attempt number, the rubric score, the component scores and weights used, the initial blended score and letter, evidence (the grader's report excerpt and paths, not a diff blob), `grader_run_id`, and the grader's model; earlier attempts of a fallen-back run are not separately graded.
- Given the grader's report does not parse as a `rubric:` line, When Maestro processes its conclusion, Then the job is retried once more; if that also fails, the job's status becomes `failed` and no grade row is written — a visible failed job, not a silent gap.
- Given the graded run's working tree is still a git worktree whose current `HEAD` equals the attempt's recorded `head`, When Maestro builds the grader's brief, Then it may include a `git diff` against that head, truncated to a fixed byte cap; otherwise the brief states the diff is unavailable. The brief always carries the graded run's task brief, report, attempt metadata, and any outcome signals already stored.
- Given grader-role attempts exist, When Maestro computes `modelUsage()` for `rotate()`'s load order or for `sustainableRate()`/`tune` (`sqlite.ts:739-751`, `src/budget/effective.ts:23-51`), Then those grader attempts are excluded, so grading traffic alone never changes which model `pick()` returns; grader tokens and `cost_usd` remain visible in `maestro costs`, grouped separately by role.
- Given a user asks for a specific run's grade through the CLI or the equivalent MCP tool, When Maestro responds, Then it returns the letter, the three component scores, the blended score, the stored evidence, and any amendments (F3), or a clear "ungraded" result (including the skip/failure reason) when no grade exists.

### F3. Amend grades from later signals

As a Maestro user, I want a run's grade to pick up its real outcome as that becomes known — without a second LLM call — so the grade reflects what actually happened.

- Given a graded run's reviewer run concludes with `tags.reviews` pointing at it, When `classifyReviewerResult()` (`src/pr/gates.ts:54-64`) resolves to `approve` or `changes`, Then Maestro records that as a directional outcome signal (1 or 0) against the graded run; `sandbox` and `inconclusive` are not directional and are not recorded as a signal.
- Given a graded run gets a `run_qa_results` row, or a later attempt on the same run records an `error_kind`/`fallback_reason` through `after()` (`src/routing/after.ts`), When that row is written, Then Maestro records the corresponding directional signal (pass/fail, or escalation/fallback as negative) against the graded run.
- Given a controller wants to record that it redid or rejected a run's work, When it calls a new CLI command and the matching MCP tool naming that run id, Then Maestro stores `{run id, redo|reject, time}` as a directional negative signal; `parent_run_id` from `resume()` is not treated as a redo/reject signal on its own.
- Given any of these signals lands after a grade already exists, When Maestro processes it, Then it recomputes the blended score and letter from the stored rubric score, the frozen efficiency score, and the full signal set now on record (not just the new one), appends one amendment row with the prior blend, the new blend, and that full signal set, and leaves the rubric score and initial evidence untouched. Because each amendment recomputes from the complete stored signal set, the order in which signals arrive does not change the resulting score.
- Given a run's grade has no directional outcome signal at all, When its blended score is read, Then the 0.3 outcome weight stays folded into rubric, as at first grade.

### F4. GPA report

As a Maestro user, I want a rolling 7-day GPA per (role, model), with its evidence-backed grades, applied share, and real cost, visible from the CLI and the equivalent MCP tool, so I can see which models are doing well without reading raw rows.

- Given stored grades and their amendments (F2, F3) for a role and model within the trailing 7 days, When the report is read, Then GPA is computed on that read — a pure function of current blended scores, with no separate daily GPA job — as their mean, with a letter using the same cut-points as a single grade.
- Given a user runs the GPA report (CLI and MCP), When it renders a role, Then each model's row shows GPA, letter, graded-run count in the window, its applied share if reweighting is on for that role or "not reweighted" otherwise (F7), and that window's cost and tokens for that model in that role.
- Given a role or model has zero grades in the trailing 7 days, When the report renders that cell, Then it is shown as ungraded, distinct from a GPA of 0.

### F5. Drift notices and acknowledgement

As a Maestro user, I want to be told in plain language when a model's GPA or applied share moves sharply, so I notice a regression or a newly strong model in the course of normal work.

- Given the share ledger's once-per-UTC-day step (F7) runs for a role with reweighting on — or, for a role without reweighting on, the same lazy once-per-day check runs against GPA alone, on the first `pick` or report call of that day — When a role/model's GPA moves by at least 0.5, or its applied share moves by at least 10 percentage points (both configurable via `grading.drift`), against the previous day's stored values, Then Maestro stores a drift notice with plain-language text (for example, "codex-x dev GPA 3.6 → 2.4 this week") naming the role, model, and period; before reweighting is on for that role, the notice reports GPA movement only, and the share clause is added once F7 is switched on there.
- Given no threshold is crossed on a given day's check, When it completes, Then no drift notice is created; a day with no `pick`/report call at all takes no step, and missed days do not stack.
- Given unread drift notices exist, When a session runs `session kickoff` or builds its wrapup summary (`src/session/kickoff.ts:20-56`'s result, and `buildSummary()` in `src/session/summary.ts`), Then both surfaces list the unread notices, and the GPA report lists the same notices. Showing a notice on any of these surfaces does not mark it read.
- Given a user runs `maestro grades ack <id>` or the matching MCP tool, When it completes, Then that notice is marked acknowledged and no longer appears as unread on kickoff, wrapup, or the report. Notices are never pushed through inbox or a mux finish notice; they wait to be read.

### F6. Grader agreement

As a Maestro user, I want to know how often a grader model's rubric score agreed with what later actually happened, so I can judge whether to trust a particular grader model.

- Given a grade has a rubric score and a resolved directional outcome term (F3), When agreement is computed for that grader model, Then a rubric score ≥ 0.6 paired with a negative outcome, or a rubric score < 0.4 paired with a positive outcome, counts as disagreement; the reverse pairings count as agreement; a rubric score between 0.4 and 0.6, or a run whose outcome term is still folded (no directional signal recorded), is excluded from the denominator.
- Given a user reads the GPA report, When grader agreement is shown, Then it is listed per grader model, as a percentage, separate from the GPA of the roles that model grades, using only signals already stored and no additional model call.

### F7. Reweight a role inside its budget shares

As a Maestro user, I want a role's rotation to move toward its best-value models once there is enough grading history, inside the budget shares `/maestro:tune` already set, so quality steers rotation without fighting subscription budgeting.

- Given a role has fewer than 20 graded runs in the trailing 7 days, When the daily share step runs for that role, Then it applies no shares and `rotate()`'s ranking for that role is unchanged.
- Given a role has at least 20 graded runs in the trailing 7 days and `grading.reweight` is on for it, When the daily step runs, Then it computes each eligible-class model's target share (probation 10% below 10 grades/7d, GPA-proportional split of the remainder above that, 5% floor, scaled down together if probation alone exceeds 100%, normalized to sum to 100%) and moves each model's applied share toward that target by at most 10 percentage points for the day (Grade math, "Share ledger").
- Given reweighting is on and `pick()` hands `rotate()` its usual candidate list, When `rotate()` ranks the class that supplies today's head (prepaid if it has a usable candidate, else API; `rotate.ts:57-58, 141-172`), Then it ranks that class's models by deficit against their applied share — the model furthest below its share, by observed picks in the current window, goes first — with today's existing load order breaking ties. Models outside that class keep a reported GPA and a stored share of 0 until they enter it. `budget_overrides` and `sustainableRate()` are never written or changed.
- Given a role uses an explicit `--tier` request or has `default_tier` set (for example `merge-queue`), When `pick()` resolves it, Then it returns through `settle()` before reaching `rotate()` (`pick.ts:55-59`) exactly as it does today; reweighting never applies to those paths.

## Supporting tasks

- **Fake grader harness** (before F2): a stub runtime that returns a configured rubric number, with an injectable clock and outcome rows, so every acceptance test grades without starting a real model CLI.
- **Grading config schema and `docs/setup.md`** (before F1): add the `grading.*` keys to `src/config/schema.ts` and document them beside the rotation section, including the shadow-then-reweight sequence and the grader-attempt usage exclusion.
- **Grader role prompt and config entry** (with F1, depends on the schema task): the `grader` role, its cheap-tier candidates, `agents/grader.md`, and the `reviews:`-tag dispatch, including the documented `no_other_runtime` skip.
- **Daily snapshot** (before F4, depends on F2): one clock-injected, lazy once-per-UTC-day recompute that the GPA report, drift notices, and reweighting all read from; it is not a background job.
- **Notice acknowledgement** (with F5): `maestro grades ack` and the matching MCP tool, shared by kickoff, wrapup, and the GPA report.
- **Grader spend on `maestro costs`** (with F2): group `maestro costs` by role so grader tokens and dollars are visible on their own, ahead of the still-open numeric grader-spend cap.

## Out of scope

- **Overriding `/maestro:tune` budget shares, `budget_overrides`, or `sustainableRate()`.** Reweighting reads today's ordering and applies only inside it; it never changes what `/maestro:tune` sets.
- **GPA moving a model across the prepaid/API boundary.** Reweighting (F7) acts only within the candidate class that already supplies today's head (prepaid if usable, else API); a model never gains or loses rank by crossing that boundary.
- **Bandit or other learning-router maths.** The probation share (F7) covers exploration simply.
- **League tables or relegation views.** The GPA report is a plain listing, not a competitive presentation.
- **Grading the grader beyond the agreement metric (F6).** No second-order grading layer.
- **Grading per task type, finer than per role.** Grades and GPA stay at (role, model) granularity.
- **Grading a sample of runs instead of every eligible run.** Every eligible run is graded (F2); skipped and failed jobs are counted, not substituted with sampling.
- **Changing tiers or escalation logic, including the explicit-`--tier` and role-`default_tier` paths** (for example `merge-queue`), which continue to bypass reweighting entirely through `settle()` (`pick.ts:55-59`).
- **Live interrupts for drift notices.** They wait in kickoff, wrapup, and the report until acknowledged (F5); there is no push notification.
- **Treating a `resumed` run as an outcome signal.** Only the late signals named in F3 (reviewer verdict, QA result, escalation/fallback, and the new redo/reject record) move a grade; `parent_run_id` alone does not.

## Risks and open questions

- **Grading latency.** The grader dispatch in F2 is detached and runs after `concludeRun()`'s transaction commits, so grading never holds up the graded run's own conclusion; but a run's grade, and any routing signal derived from it, lags the run itself by however long the grader takes to run and drain.
- **Same-runtime skip.** When every usable grader candidate shares the graded run's runtime, F2 skips grading (`no_other_runtime`) rather than grading on the same runtime. A setup with only one usable grader runtime will accumulate `skipped` jobs and under-grade; this is counted in Outcome 1's exclusion total but is a real coverage gap worth watching.
- **Worktree vs. main-store grading.** Every worktree in this repo reads and writes the main checkout's `.maestro/maestro.db` (`src/config/load.ts:190-193`), so the `grades` table and its 7-day window are shared across worktrees, not split per worktree; this is deliberate so the window stays coherent, but it means grading activity in one worktree affects GPA read anywhere.
- **Last-attempt attribution.** A run that fell back through `after()` ran on more than one model; F2 grades and attributes the whole run to its last attempt only. Earlier attempts of that run are not separately graded and do not enter any model's GPA, which slightly understates how often an earlier, discarded model was tried.
- **Feedback-loop mitigation is the four reweighting rules, not shadow mode alone.** The concept's risk of a demoted model being unable to recover, or weights swinging week to week, is mitigated specifically by the 5% floor, the 10-point daily step cap, the 10%-until-10-grades probation, and the 20-graded-runs/7-day gate (F7) — not by shadow mode or the agreement metric, which address noisy grading and trust, not feedback loops. Whether these four are enough can only be judged after running shadow mode, then reweighting, in this repo for a real period.
- **API-model GPA that can't move anything.** Under the within-class rule (Out of scope), an API-tier model's GPA is still computed and shown in the report even on roles where a prepaid candidate is always usable, so its share can never move from 0%. This is intentional — it keeps GPA visible for comparison — but a user watching that model's GPA climb may expect it to eventually get more work, and it will not unless the prepaid class becomes unusable.
- **Per-role rubric text (open).** F1 ships one short, generic rubric for every graded role. Writing a distinct short rubric per role (dev, reviewer, qa, architect, and so on) is left to a later follow-up, informed by real grader output.
- **Numeric grader-spend cap (open).** F2 excludes grader attempts from rotation usage and reports them separately in `maestro costs`, but sets no numeric ceiling on grader spend or tokens, and no behavior for when one is hit (skip grading that run, or queue it). This needs a decision before wide rollout.
- **Literal GPA report layout (open).** F4 and F6 specify the data the report must show; the exact CLI/MCP output format — columns, flags, pagination — is left to implementation.
- **Drift threshold tuning (open).** F5's defaults (GPA move ≥ 0.5, share move ≥ 10 points) are provisional; the right values are unknown until shadow-mode data from this repo's own rotation is available, and should be revisited after the first few weeks of use.
