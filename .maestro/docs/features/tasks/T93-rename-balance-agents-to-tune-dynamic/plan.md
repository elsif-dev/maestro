# Plan: rename balance-agents to tune and refresh budgets dynamically
**Status:** Approved
**Task:** T93 Rename balance-agents to tune and refresh budgets dynamically (#93)
**PRD:** .maestro/docs/features/tasks/T93-rename-balance-agents-to-tune-dynamic/architecture.md@4e185600d28cfbb4d81ae146a9cc86d2238551fa

## Global constraints

- Follow `AGENTS.md`: Node >=24.16, ESM, erasable TypeScript, `.ts` relative imports, no new dependencies. Only `src/config/` and `src/runner/` read `process.env`. `src/budget/` receives `env`, paths, a clock, and the grok spawn as arguments. Do not add a migration or edit `src/store/migrations.ts`. Tests never exec a real `grok` or any other model CLI, and never open a real cmux or herdr session.
- Work test first. Task 1 writes every automated QA test and the redacted grok fixture. New tests must load, then fail because the behavior is missing. Use dynamic `import()` inside the test for modules that do not exist yet (`src/budget/sources/grok.ts`, `src/budget/refresh.ts`, `src/budget/tune.ts`); do not add production stubs. Later workers make their assigned assertions pass without weakening them. A shared test file may still fail on another task's assertions; leave those assertions alone.
- Target files with `npm run test:file -- <files>` and finish with `npm run test:quiet`. Read the totals and failures. Never use bare `node --test`.
- Every task's tier is `pool`. Omit `tier` when dispatching.
- Workers do not commit. The controller reviews each diff and commits per task with a `Task N:` subject and the required `AGENTS.md` trailers.
- Follow approved `architecture.md@4e185600d28cfbb4d81ae146a9cc86d2238551fa` and `qa-plan.md@7f185b4e198c242de56e9cc7c45be8ccb3d1350f`. `capture` returns `Promise<BudgetSnapshot | null>`. `pick` sees the snapshot map copied before `kick`. `record` stays synchronous and does not await a probe. A snapshot with `at` older than six hours does not change budgeted order. No new configure report field. S15 is the manual sign-off; Task 9 builds its setup, and the controller judges it.
- Each wave leaves tests that Task 1 did not rewrite no worse than they were at the start of that wave. A signature change that would make an existing caller treat a Promise as a snapshot updates every existing caller in the same task.

## Waves

- **Wave 1:** Task 1 alone. Confirm failures are missing behavior, not syntax, imports, or a bad fixture.
- **Wave 2:** Tasks 2 and 3 in parallel. Task 2 owns the budget sources, `effective.ts`, and every current `capture` and `balance` caller: `src/budget/balance.ts`, `src/dispatch/wait.ts`, `src/cli/main.ts`, and `src/mcp/tools.ts`. Task 3 owns only `src/configure/manifest.ts` and `src/configure/check.ts`. Those sets do not overlap. The rule rename does not need async `capture`. After Task 2, `balance-agents` still awaits a snapshot and `record` still stores one.
- **Wave 3:** Tasks 4 and 5 in parallel. The refresher, dispatch, wait, context, and `rotate` do not touch `AGENTS.md`. Regenerating the managed block needs only the renamed rule from Task 3.
- **Wave 4:** Task 6 alone. `tune` calls the refresher and awaits async `capture`, so it follows Tasks 2 and 4. It is the only writer of the CLI and MCP command surface in this wave. Task 2 only made the existing `balance` calls await; Task 6 replaces those calls and deletes `balance.ts`. Task 4 already replaced the fire-and-forget `capture` in `record`.
- **Wave 5:** Tasks 7, 8, and 9 in parallel. The skill, `docs/setup.md`, and `scripts/qa-tune.ts` do not share files. Skill prose is `dev` because this repo's `docs_paths` is `docs/**` (verified in `.maestro/config.yml`). `tech-writer` writes only `docs/setup.md`.
- **Wave 6:** Task 10 runs the integrated suite. The controller runs manual S15 after that.

### Task 1. Write failing automated tests and the redacted grok fixture

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/budget/sources.test.ts, test/budget/effective.test.ts, test/budget/grok.test.ts, test/budget/refresh.test.ts, test/budget/table.test.ts, test/routing/rotate.test.ts, test/dispatch/launch-wait.test.ts, test/cli/cli.test.ts, test/cli/mcp.test.ts, test/mcp/server.test.ts, test/skills.test.ts, test/configure/check.test.ts, test/fixtures/budget/grok-billing.jsonl
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14

Write one failing assertion group per automated scenario, in separate `test()` blocks so later tasks can turn their own block green. Retarget the existing balance-agents CLI, MCP, skill, configure, table, and equal-rate rotation assertions to the tune contract. Leave routing invariants that this task does not change green: free/API order, `reviews:` preference, load-order slots, cooldown order, stable ties, positive finite weights, and model-unavailable or context fallback.

- **S1.** `maestro tune` and MCP `tune` are the names under test. `maestro balance-agents` and MCP `balance_agents` return the same stdout or result and add `balance-agents is deprecated; use maestro tune` on stderr, or `warning: "balance_agents is deprecated; use tune"`. Tool-name lists include both. `tune` has no `warning`.
- **S2.** `plugin/skills/tune/SKILL.md` has `name: tune`, calls `tune`, and `plugin/skills/balance-agents/` is absent. The rendered configure rule contains `/maestro:tune`. This repo's `AGENTS.md` managed stamp contains `rules=` with `tune`.
- **S3.** A stamp that lists `balance-agents` is `outdated`, `missing` does not include `tune`, `removed` does not include `balance-agents`, and `proposed` contains the tune rule. A project with no subscription mode does not render `tune`.
- **S4, S5.** Refresher TTL is per runtime, overlapping kicks capture once, a failed attempt suppresses another kick inside the TTL, and a throw on one runtime still lets the other snapshot persist. `kick` returns before a deferred probe resolves. The map passed to `pick` does not contain that late snapshot. `record` calls `kick([runtime], now)` synchronously for the concluded subscription runtime.
- **S6.** A one-shot CLI `dispatch` with a fake grok probe that never completes exits within about 1s. The fake records `unref` on the child and on stdin and stdout.
- **S7, S8.** Claude `at` stays the supplying attempt's `ended_at` when capture runs an hour later. Codex `at` is the matched rollout `timestamp`, or `ended_at` when that timestamp is missing or unparseable. Configured and grok `at` are observation time. `sustainableRate` returns null when `at` is older than six hours, and still returns null when a young snapshot's windows are all past `resetsAt`. A cooldown on a stale snapshot still returns `rate_limited`.
- **S9, S10.** The equal-rate case includes `; budget R:`. Cover measured age, `rate-limited`, `stale (<age>)`, `reset`, and `no data`. Assert the preserved routing invariants above. An unpinned dispatch stores the suffix on `tier_reason`; `status` and the concluded report return it. `--tier` and a role `default_tier` omit it.
- **S11, S12.** Fake spawn expects argv `[binary, "agent", "--no-leader", "stdio"]` and the three request lines. Fixture notifications and a foreign id are ignored. `48.0` becomes `usedPct` `0.48`, window `7d`, `resetsAt` from `currentPeriod.end`. Timeout calls `kill`. A failed probe with `billing.grok.budget` returns `source: "configured"`; without it, capture returns null and the previous row is still there. CLI `tune` does not spawn. MCP `tune` probes when due. The CLI table shows the stored or configured grok row and stderr contains `grok: live probe skipped; dispatch and maestro mcp refresh it`, including the note outside `--json` stdout. `--dry-run` applies `--set`/`--clear` in memory and writes nothing; without `--dry-run` they persist.
- **S13.** `docs/setup.md` names `maestro tune`, the grok live probe and configured fallback, the six-hour staleness rule, and the `budget R:` suffix.
- **S14.** Every grok test injects the fake spawn. The full-suite proof is Task 10.

Copy `/tmp/claude-1000/-home-fugufish-Code-maestro--maestro-worktrees-feat-tune-dynamic-routing/ee1f3376-599a-42ae-b7b6-2ad9f88d2fe0/scratchpad/grok-billing-probe.jsonl` to `test/fixtures/budget/grok-billing.jsonl`. Remove the `email` and `team_id` fields. Trim the huge initialize result and the `_x.ai/models` payload to small JSON. Keep one `_x.ai/...` notification and one non-matching id between the authenticate result and the id 3 billing result, and keep that id 3 body (`creditUsagePercent` 48.0, `USAGE_PERIOD_TYPE_WEEKLY`). If the scratchpad file is gone, write a minimal fixture with those three responses plus one notification and one foreign id. Run the targeted files and record that each new assertion fails on missing behavior.

### Task 2. Make capture async, record observation time, and read grok

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/budget/source.ts, src/budget/sources/claude.ts, src/budget/sources/codex.ts, src/budget/sources/configured.ts, src/budget/sources/grok.ts, src/budget/registry.ts, src/budget/effective.ts, src/budget/balance.ts, src/dispatch/wait.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S6, S7, S8, S11

`BudgetSource.capture` returns `Promise<BudgetSnapshot | null>`. Claude, codex, and configured stay synchronous internally and resolve that promise. Claude stores the supplying attempt's `ended_at`. Codex stores `Date.parse` of the matched rollout `timestamp`, otherwise that attempt's `ended_at`. Configured and grok store `now`. Capture still walks concluded attempts newest first. `budgetSourceFor(runtime, billing, deps?)` returns the grok source for `"grok"` and passes `deps.spawn` and `deps.binary` (default `"grok"`). Other runtimes stay claude, codex, then `configured`. Export `STALE_MAX_AGE_MS` (six hours) and `ageLabel` (`12s`, `3m`, `7h`, `2d`). In `sustainableRate`, a cooldown still returns `{ ratePerHour: 0, source: "rate_limited" }` before the stale check. Otherwise `at` older than `STALE_MAX_AGE_MS` returns null. Then the existing reset filter still drops numeric `resetsAt <= now`, and a snapshot whose every window was dropped still returns null. Leave the rate formula unchanged.

`src/budget/sources/grok.ts` speaks newline-delimited JSON-RPC through an injected `SpawnLines`: initialize id 1, authenticate id 2 with `cached_token`, then `_x.ai/billing` id 3. Ignore non-JSON lines and lines whose id is not outstanding. `usedPct` is `clamp(creditUsagePercent / 100, 0, 1)`. Map `USAGE_PERIOD_TYPE_WEEKLY` to `7d`, `DAILY` to `1d`, `MONTHLY` to `30d`; any other type uses the existing duration grammar from `start` and `end`. `resetsAt` is `Date.parse(currentPeriod.end ?? billingPeriodEnd)`. `source` is `"cli"`. One 15s timer covers the exchange. Kill the child on success, timeout, or spawn error. Timeout, a matching error, a missing percent, or an unparseable end falls through to `configured("grok", billing)`, then null. Do not clear a stored row here. The production spawn uses `node:child_process` `spawn` with stderr ignored, and `unref()` covers the child, stdin, and stdout (or destroys those streams). `beforeExit` kills a child that is still running. Do not read `process.env`. Tests keep the fake spawn.

Update every existing production caller in this task so the tree still treats a snapshot as a snapshot. In `src/dispatch/wait.ts`, keep `record` synchronous. Replace the capture assignment with `void capture(...).then(s => { if (s) store.budget.setSnapshot(s); }).catch(() => {})`. Task 4 replaces that fire-and-forget with `kick`. Make `balance` in `src/budget/balance.ts` async and `await` each `capture`. `await balance(...)` at its callers in `src/cli/main.ts` (the `balance-agents` case; `main` is already async) and `src/mcp/tools.ts` (the `balance_agents` handler; `guarded` already accepts a Promise). Do not rename the command, the tool, or `balanceTable`. Task 6 does that. These four files do not overlap Task 3. Make the source, grok, and effective tests pass, and confirm tests Task 1 did not rewrite still pass, including conclude paths that read a stored snapshot after an awaited `wait` and the current `balance-agents` CLI and MCP behavior. The CLI exit assertion in S6 stays red until Task 4.

### Task 3. Canonicalize the balance-agents configure rule to tune

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** 1
**Files:** src/configure/manifest.ts, src/configure/check.ts
**Covers:** S2, S3

Export `RULE_RENAMES = { "balance-agents": "tune" }` from `src/configure/manifest.ts`. Change the rule id to `tune`, title to `Budget tuning`, and the sentence to tell the reader to run `/maestro:tune`. Keep `since` at `0.2.0`. The rule still renders only when a billing mode is `subscription`. In `checkInstructions`, map stamp ids through `RULE_RENAMES` before the missing/removed diff. A stamp that lists `balance-agents` does not report `tune` missing or `balance-agents` removed, and the block stays `outdated` because the heading, sentence, hash, and `rules=` list differ. `proposed` rewrites the managed region. Add no report field. When the project has no subscription billing, `tune` is absent from the rendered ids and the canonical id is `removed`. Make the configure canonicalization and proposed-block assertions pass. The on-disk `AGENTS.md` assertion stays red until Task 5.

### Task 4. Refresh after the pick and name every subscription budget

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 2
**Files:** src/budget/refresh.ts, src/dispatch/launch.ts, src/dispatch/wait.ts, src/cli/context.ts, src/routing/rotate.ts
**Covers:** S4, S5, S6, S9, S10

Add `createBudgetRefresher` with `REFRESH_TTL_MS` of 60 seconds. `kick` is synchronous, returns void, never throws, and schedules one promise per due runtime. A second kick for an in-flight runtime joins that promise. On settle, success or failure, store `now` in the process-local last-attempt map. A runtime is due when it is not in flight, the last attempt is missing or older than the TTL, and the stored snapshot is missing or `now - snapshot.at >= REFRESH_TTL_MS`. `refresh` is what `tune` will call; `grok: "skip"` does not spawn, and `persist: false` does not call `setSnapshot`. Catch per runtime so one throw leaves the others intact. `buildCtx` sets optional `Ctx.budgetRefresh`. Hand-built `Ctx` literals leave it unset; `dispatch` and `wait` then build a refresher from the ctx they have.

`dispatch` copies `store.budget.snapshots()` into the map it passes to `pick`, then calls `kick` on `subscriptions(cfg.billing)` without awaiting. Do not call `kick` from inside `store.tx`. In `wait`, `record` stays synchronous. Replace Task 2's fire-and-forget `capture(...).then(...)` with `budgetRefresh.kick([runtime], now)` for a concluded subscription runtime. Do not call `capture` or `refresh` from `record`. The one-shot CLI dispatch with a pending fake probe exits within about 1s because the child and its stdin and stdout are unref'd. Do not edit `src/budget/sources/grok.ts` for that; if the exit test fails because `unref` is missing, report it against Task 2.

In `rotate`, when `budgets` is present and the prepaid list has at least one non-free subscription candidate, append `; budget R: …` even when nobody moved, including the single-candidate and equal-rate paths. This replaces today's `; budget:` clause. Subscription runtimes appear once, in first-seen order on the post-reorder prepaid list. Measured text is `<runtime> <R>%/day (<window>, <age> old)` with `R = ratePerHour * 24 * 100`, one decimal, after the override weight, and age from `ageLabel(now - snapshot.at)`. Also emit `rate-limited`, `stale (<age>)`, `reset`, and `no data` as the architecture specifies. Omit free tiers, API candidates, and anyone removed before `rotate`. Calls without `budgets` omit the suffix. `dispatch` already stores `place.why` on `tier_reason`; do not change `status` or the report. Make the refresh, rotate, launch-wait, and S6 CLI assertions pass. Tune and alias assertions in the CLI file stay red until Task 6.

### Task 5. Regenerate this repo's AGENTS.md managed block

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** 1, 3
**Files:** AGENTS.md
**Covers:** S2

Replace only the managed region with the `proposed` text from `checkInstructions` for this repo, after Task 3's rule. The stamp's `rules=` list contains `tune`. The sentence tells the reader to run `/maestro:tune`. The heading is `Budget tuning` and `since` stays `0.2.0`. Leave every line outside the managed region unchanged. Confirm the on-disk assertion passes. Do not hand-write a hash that disagrees with the renderer.

### Task 6. Replace balance with tune on the CLI and MCP

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** 1, 2, 4
**Files:** src/budget/tune.ts, src/budget/balance.ts, src/budget/table.ts, src/cli/args.ts, src/cli/main.ts, src/mcp/tools.ts
**Covers:** S1, S11, S12

Delete `src/budget/balance.ts`. Replace the `await balance(...)` calls Task 2 added in `src/cli/main.ts` and `src/mcp/tools.ts`. Add async `tune(cfg, store, refresh, o)` returning `{ runtimes, excluded }`. CLI `maestro tune` calls `refresh(..., { grok: "skip", persist: !dryRun })` and does not spawn grok. MCP `tune` calls `refresh(..., { grok: "probe", persist: !dryRun })` and awaits it. `--dry-run` still applies `--set` and `--clear` to the computation and does not call `setSnapshot`, `setOverride`, or `clearOverride`. A capture that returns null keeps the stored snapshot in the row. A stale snapshot is `source: "stale"`, keeps the binding window's name, `usedPct`, and `resetsAt`, and has `newShare: null`. A young snapshot whose windows have all reset stays `source: "none"`. The JSON union gains `"stale"`. The table footnote that already covers `none` also covers `stale`. Rename `balanceTable` to `tuneTable`.

`maestro tune` and `maestro balance-agents` share the same flags. The alias prints the same stdout, including `--json`, and writes `balance-agents is deprecated; use maestro tune` to stderr. `maestro tune` writes `grok: live probe skipped; dispatch and maestro mcp refresh it` to stderr when grok is a configured subscription runtime, and does not put that line in `--json` stdout. Exit codes stay `0` / `2` / `1`. No subscription runtimes, and a bad `--set` or `--clear`, still throw `UsageError` before capture. Register MCP `tune` and keep `balance_agents` with the same input schema, a description that says it is a deprecated alias, and a result that is the tune object plus `warning: "balance_agents is deprecated; use tune"`. `guarded` already accepts a Promise. Make the CLI, MCP, and table assertions pass.

### Task 7. Replace the balance-agents skill with tune

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** 1, 6
**Files:** plugin/skills/tune/SKILL.md, plugin/skills/balance-agents/SKILL.md
**Covers:** S2

`tech-writer` cannot write this file: `docs_paths` is `docs/**`. Add `plugin/skills/tune/SKILL.md` with frontmatter `name: tune` and delete `plugin/skills/balance-agents/`. The body calls MCP `tune` and `maestro tune`, keeps the dry-run review, the table columns, `AskUserQuestion` before a persisting apply, the configured-budget hint, the no-subscription case, and `source: none`. Describe grok as a live probe on dispatch and `maestro mcp`, with CLI tune showing the stored snapshot or the configured fallback. Describe a stale row as excluded from the proposed share. Verified: `plugin/skills/start/SKILL.md` does not name `balance-agents`; leave it unchanged. Make the skill assertions pass. The setup-doc assertions in the same file stay red until Task 8.

### Task 8. Document tune, the grok probe, staleness, and the budget suffix

**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** 2, 4, 6
**Files:** docs/setup.md
**Covers:** S13

Update the section "Balancing subscription runtimes by budget" and the plugin-list sentence that names `balance-agents`. Document `maestro tune`, the deprecated `maestro balance-agents` alias (same stdout, deprecation on stderr), MCP `tune` and `balance_agents`, the grok live probe on dispatch and `maestro mcp`, the CLI skip note, the configured fallback, six-hour staleness, and the `budget R:` suffix that replaced the old moved-only clause. Keep the worked rate example. Point implementation links at `src/budget/tune.ts` and `src/budget/sources/grok.ts`. Make the S13 assertion pass.

### Task 9. Add the isolated tune sign-off setup

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** 1, 2, 4, 6
**Files:** scripts/qa-tune.ts, scripts/qa-balance-agents.ts
**Covers:** S15

Replace `scripts/qa-balance-agents.ts` with `node scripts/qa-tune.ts`. Wipe and recreate only its own OS temp directory, then `git init` that directory, as the current script does. Seed a scratch config and sqlite database with Claude, Codex, and Grok on `subscription`, `billing.grok.budget` of `{ tokens, window: "7d" }`, and an API runtime. Copy `test/fixtures/budget/codex.jsonl` under a throwaway `CODEX_HOME` and point a concluded Claude attempt's `log_path` at a copy of `test/fixtures/budget/claude.jsonl`. Shift fixture reset times into the future so the sign-off rows are not already `reset`. Print the commands to run in that directory: `maestro tune --dry-run --json`, `maestro balance-agents --dry-run --json`, and `maestro tune --dry-run`, with `CODEX_HOME` set, invoking `src/cli/bin.ts` through `process.execPath`. The script is idempotent, touches no user checkout or database, and execs no model CLI. Run it and confirm the printed tune dry-run reaches the table. The controller judges S15.

### Task 10. Verify the integrated automated suite

**Role:** qa
**Tier:** pool
**Wave:** 6
**Depends on:** 1, 2, 3, 4, 5, 6, 7, 8, 9
**Files:** none
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14

Run the targeted files with `npm run test:file -- <files>` and the full suite once with `npm run test:quiet`. Read the totals and failures. Confirm fixture and temp isolation, fake grok spawn, no real model CLI, the `process.env` boundary, and that no migration was added. Report any failure to the controller for the owning task to fix, without weakening assertions. S15 stays a manual review.
