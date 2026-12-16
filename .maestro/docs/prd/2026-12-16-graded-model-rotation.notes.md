# Graded model rotation — PRD discovery notes

Source: approved concept from `maestro:idea` (2026-12-16), interview decisions supplied in the brief, and codebase observations checked against this worktree at base `2107f51`.

## Concept (from maestro:idea)
**Pitch:** A cheap grader grades every finished run from A to F, blending a quality rubric, the run's real outcomes and its cost and token efficiency. Each role's model rotation then follows a rolling one-week GPA, so Maestro notices a model getting worse, or a new one getting good, before you do.

### Problem
Model rotation is blind to outcomes:
- **Weak models keep their share.** A model that does poor work for a role keeps getting work. You only notice through redo work and escalations.
- **Tuning is guesswork.** `/maestro:tune` balances subscription budgets, but nobody knows which model is the best value for each role.
- **Value per result is invisible.** Spend is visible, but spend per unit of good work is not.
- **Models change.** Providers ship updates that shift quality up or down, and new models arrive. A fixed rotation can't keep up.

### Who it's for
Maestro users running several runtimes and models across roles, starting with this repo's own heavy multi-runtime use. Anyone whose rotation spans models of uneven or changing quality.

### The idea
- A new **`grader` role** runs on a cheap tier, always on a different runtime from the run it grades. When any run finishes, the grader receives the task, the report and the diff, and scores execution quality against a rubric.
- **Hybrid grade.** The rubric score is blended with:
  - **Outcome signals:** whether the controller redid or rejected the work, the reviewer's verdict, whether the run was escalated or resumed, and test results.
  - **Computed efficiency:** cost and tokens used, relative to that role's peer runs.

  The result is a letter grade, A to F, stored per (role, model) with its evidence.
- **Rolling GPA routing.** A seven-day GPA per (role, model) reweights that role's model rotation inside the existing budget shares. Damping keeps the weights from swinging.
- **Probation for new models.** A new or ungraded model gets a small fixed share (around 10%) until it has enough grades to compete on GPA.
- **Drift notices.** When a model's GPA or share moves sharply, Maestro says so in plain language, e.g. "codex-x dev GPA 3.6 → 2.4 this week; share cut 30% → 12%."

### What makes it remarkable
**"It noticed before I did."** A provider update quietly degrades a model. Within days its GPA drops, its share shrinks and Maestro tells you, with no manual tuning. The same mechanism lets a strong new model earn its way in.

### Smallest valuable version
- The `grader` role on a cheap tier, cross-runtime, grading every finished run.
- A quality rubric blended with outcome signals and computed cost and token efficiency into a grade from A to F, stored with evidence.
- A rolling seven-day GPA per (role, model) that reweights the rotation inside budget shares, with damping.
- A probation share for new or ungraded models.
- Drift notices on sharp GPA or share changes.
- A CLI and MCP report of GPA by role and model.

### Outcomes
- Work for each role moves to the models that do it well, at good value, without manual tuning.
- Quality regressions and new strong models are detected within about a week.
- Users can see a model's GPA and what its good work costs, per role.

### Not doing
- Overriding `/maestro:tune` budget shares.
- Bandit or other learning-router maths.
- League tables or relegation views.
- Grading the grader beyond a simple agreement metric.
- Grading per task type, finer than per role.
- Grading a sample of runs instead of every run.
- Changing tiers or escalation logic.

### Directions considered
- **Report card (LLM rubric only):** simplest, but noisy and swayed by confident reports. Outcome signals make the hybrid harder to fool.
- **Consequences only:** nearly free, but downstream signals are sparse and miss runs that weren't reviewed.
- **Model league:** fun to watch, but presentation, not substance. It could become a report view later.
- **Bandit router:** tidy exploration maths, but opaque and harder to explain. The probation share covers exploration simply.

### Risks
1. **Noisy or gameable grades.** LLM grading inconsistency and sparse outcome signals could move routing on bad data.
2. **Feedback loops.** A demoted model gets fewer runs and grades and can't recover, or the weights swing back and forth week to week.
3. **Grading cost and latency.** Grading every run adds spend and delay that could eat the savings.

### Settled vs. open for P1
**Settled:**
- Hybrid grading (rubric, outcomes and computed efficiency).
- Letter grades A to F, stored per (role, model).
- Rolling seven-day GPA.
- The grader is a cheap tier on a different runtime from the graded run.
- Every run is graded.
- Reweighting happens inside budget shares, with damping.
- Probation share for new or ungraded models.
- Drift notices are the headline outcome.

**Open:**
- Rubric definition and the blend weights for quality, outcomes and efficiency.
- Which outcome signals are available, and when (some arrive after grading).
- The minimum number of grades before leaving probation, and the probation share size.
- The damping and reweighting formula, and a floor that prevents a demoted model from starving.
- Where grades are stored (migration).
- How drift notices reach users.
- The grader agreement metric.
- How the grader is configured (role or tier).
- What happens to roles with too few runs to grade meaningfully.

## Decisions from discovery interview

- **Grade blend:** quality rubric 50%, outcome signals 30%, efficiency 20%. If an outcome signal is missing, its weight moves to the rubric. These weights are configurable and tunable later.
- **Late signals:** grade at run finish using the evidence then available. When a later signal arrives (reviewer verdict, redo, escalation or QA result), recompute the grade without another LLM call. Keep an amendment history as evidence.
- **Probation:** fixed 10% share until a model has 10 grades in the rolling seven-day window for that role. Both values are configurable.
- **Damping and floor:** recompute daily. Move weights toward a GPA-proportional target by at most a capped step (for example, 10 percentage points per day). Each graded model keeps a 5% floor in its role so it can recover.
- **Drift notices:** store notices and show them in session kickoff and wrapup summaries and in the GPA report (CLI and MCP). Notices remain unread until acknowledged; there are no live interrupts.
- **Low-volume roles:** grade and report every run. Begin reweighting a role only after it has at least N graded runs (for example, 20) in the rolling seven-day window. Below that threshold, keep the configured rotation.
- **Grader agreement:** show directional agreement per grader model as a percentage, comparing rubric grades with later outcome signals (for example, a high rubric grade followed by rejection is disagreement). Make no extra LLM calls for this metric.
- **Rollout:** opt-in in config and off by default. Once enabled, start in shadow mode: compute and report grades/GPA while routing stays unchanged. The user then switches reweighting on. Never grade grader runs.

## Codebase facts (explorer run 20261216T165220-explorer-39e67f)

- **Rotation:** role `models` expand via `src/config/candidates.ts`. `pick()` in `src/routing/pick.ts` filters candidates, applies the `reviews:` other-runtime preference (`pick.ts:91-98`), then ranks through `rotate()` in `src/routing/rotate.ts:62-163`. Ranking uses 24-hour load ordering, then budget reordering by `sustainableRate` for prepaid subscription runtimes (`rotate.ts:143-160`), with rate-limit cooldown demotion afterward in `pick.ts`. Explicit tiers and role defaults bypass `rotate()` through `settle()`. A per-(role, model) weight could be applied inside `rotate()`; `pick()` currently passes neither role nor grade data into it.
- **Budget shares:** `budget_snapshots` and `budget_overrides` are defined in `src/store/migrations.ts`; `sustainableRate()` is in `src/budget/effective.ts`, and `/maestro:tune` logic is in `src/budget/tune.ts`. GPA reweighting must operate within these shares rather than override them.
- **Run records and storage:** `runs` and `attempts` in `src/store/store.ts:57-143` carry role, tags, tier, runtime, model, tokens, `cost_usd`, durations, `error_kind`, `fallback_reason`, `parent_run_id` and head. `run_qa_results` stores structured QA. The latest migration is `2026-12-02-merge-queue-lock-waiting-on` in `src/store/migrations.ts`. Grades need a new append-only migration in the per-checkout `.maestro/maestro.db`; worktree runs use the main checkout's store.
- **Outcome signals:** there is no structured reviewer verdict column. The merge queue classifies reviewer report text with `reviewerVerdict()` in `src/queue/member-removal.ts`. Escalation/fallback is represented through `after()` and attempt `fallback_reason`. There is no first-class controller redo/reject signal; that needs plumbing, such as `reviews:` tag linkage or an explicit controller verdict. QA results are structured in `run_qa_results` (`src/store/sqlite.ts`).
- **Run finish:** there is no run-finished hook. `concludeRun()` in `src/dispatch/conclude.ts` is a store transaction called from `wait()` (`src/dispatch/wait.ts:320-470`). A grader trigger needs new plumbing near wait's conclusion.
- **Cross-runtime grader:** reuse the `reviews:` tag mechanism to force a different runtime (`src/dispatch/launch.ts:615-629`, `src/routing/pick.ts:91-98`, and `src/dispatch/after.ts`). A cheap tier can use the role's `default_tier`/`models` configuration.
- **Surfaces:** relevant existing surfaces include `maestro costs`, `tune`, `report`, and `status`; MCP tools; inbox; session kickoff/wrapup (`src/session/*`); and mux finish notices. No drift-notice mechanism exists today.
- **Volume (main store, read-only):** weekly runs for 2026-W43 through W48 were 599, 424, 809, 970, 407 and 306; W49 had 27 and W50 had 2 (quiet). Last 35 days by role: reviewer 626, dev 485, qa 298, pr-watch 261, architect 202, merge-queue 143, tech-writer 63, explorer 32, pm 23, ux-designer 21, triager 4, po 4, analyst 2. `pr-watch` uses the non-LLM `gh` model and should not be graded; excluding non-model runtimes remains open.

## Still open for the PRD

- Define the rubric per role.
- Specify the exact reweighting formula.
- Decide where the grader is configured; a `grader` role with a cheap floor and cross-runtime `reviews:`-style linkage is proposed.
- Decide how controller redo/reject is captured.
- Define exclusions for non-LLM runs such as `gh`, and for grader runs.
- Set a grader cost cap.
- Define the GPA report shape for CLI and MCP.
