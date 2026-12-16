# Plan: Config feature toggles: disable the merge queue and/or auto-merge
**Status:** Draft
**Task:** T505 Config feature toggles: disable the merge queue and/or auto-merge (#505)
**QA Plan:** .maestro/docs/features/tasks/T505-config-feature-toggles-disable-the/qa-plan.md@eae7afa

## Global constraints

### Registry shape and resolution order
`src/config/features.ts` (new) is the single source of truth for toggles:

```ts
export type FeatureSource = "default" | "config.yml" | "config.local.yml" | "auto-detected";
export type DetectionFacts = Record<string, { value: boolean; note: string } | undefined>;
export type FeatureToggle = {
  name: string;
  default: boolean;
  description: string;
  /** Pure: maps already-gathered facts to an auto-detected value+note, or undefined for no opinion. */
  detect?: (facts: DetectionFacts) => { value: boolean; note: string } | undefined;
};
export type FeatureResolution = { name: string; value: boolean; source: FeatureSource; note?: string };
export const FEATURE_REGISTRY: FeatureToggle[];
export function resolveFeatures(registry: FeatureToggle[], committed: Partial<Record<string, boolean>>, local: Partial<Record<string, boolean>>, facts: DetectionFacts): FeatureResolution[];
export function listFeatures(resolutions: FeatureResolution[]): FeatureResolution[]; // identity today; the seam `features_list` and `maestro features` both call
```
`detect` is pure and takes a pre-gathered facts bag — it never shells out itself, so the registry stays synchronous and trivially unit-testable (S17's dummy-toggle test builds a throwaway registry array and calls `resolveFeatures` directly, asserting the dummy is listed and that `resolveFeatures`'s source has no `dummy_toggle`-shaped branch). Precedence is `default < auto-detected < config.yml < config.local.yml`, applied in that order inside `resolveFeatures` so explicit config always beats detection, and it is the **only** place that orders these four; `loadConfig` and the listing tool/CLI both call it, satisfying the "divergent precedence" risk note in the qa-plan.

`Config` gains two fields, computed once in `loadConfig`:
- `features: FeatureResolution[]` — in registry order, for `features_list`/`maestro features`.
- `featureFlags: Record<string, boolean>` — `Object.fromEntries(features.map(f => [f.name, f.value]))`, for call sites that just need a boolean (`ctx.cfg.featureFlags.merge_queue`, `ctx.cfg.featureFlags.auto_merge`). Existing `Config.merge_queue` (the `MergeQueueConfig` batch-size/eta object, schema.ts:49) is unrelated and unchanged; the boolean toggle lives only under `featureFlags`/`features` to avoid colliding names.
Rejected: a single `Config.features: Record<string, boolean>` with sources bolted on as a parallel map — rejected because two parallel structures invite the precedence to drift between them (exactly the risk note warns against); one resolved array plus a derived convenience map keeps one computation path.

### Config schema
Add to `ConfigSchema` and `LocalConfigSchema` (schema.ts): `features: z.strictObject({ merge_queue: z.boolean(BOOL_MSG).optional(), auto_merge: z.boolean(BOOL_MSG).optional() }).optional()`. An unknown key under `features` or a non-boolean value fails with the same path-qualified `ConfigError` shape every other boolean key uses (S2); `formatIssues`/`renderPath` already handle nested object paths generically, so no new formatting code is needed. `mergeConfig` (merge.ts) merges `local.features` onto `base.features` key by key (independent override of each flag), the same pattern as `workflow`. Two explicit `undefined`-safe raw maps (`committed.features`, `local.features`) are threaded into `resolveFeatures`; they are not stored on the final `Config` (only the resolved `features`/`featureFlags` are), so nothing downstream reads raw config shape.

### GitHub-native merge-queue detection: no network from normal loads
Detection (`src/configure/merge-queue-detect.ts`, new) runs **only** from `configureCheck`/`configure_check`, never from `loadConfig`:
1. `configureCheck(cwd)` first calls `loadConfig(cwd)` once to resolve `mainCheckout`/`dir`/repo, runs `detectMergeQueue({ repo, env, bin })` (branch protection via `gh api repos/<repo>/branches/<default>/protection`, falling back to rulesets via `gh api repos/<repo>/rulesets` when branch protection has no `merge_queue` rule — using the existing injectable `ghJson`/`ghApi` from `src/tracker/gh-api.ts`, so tests fake it with a `bin` pointing at a fake `gh` script exactly like `test/tracker/*` already does), writes the result to a gitignored cache file, then calls `loadConfig(cwd)` a second time so the returned `Config`/`Report` reflect the fresh detection. This keeps every other command's config load free of network calls (the qa-plan's explicit risk), at the cost of `configureCheck` doing two loads; `configureCheck` is not a hot path (run once per session-start hook and on demand), so the extra load is cheap and simpler than threading a "detect now" flag through `loadConfig`.
   Rejected: detecting inside `loadConfig` behind a flag — rejected because every call site of `loadConfig` would need to opt in or out correctly, and a missed opt-out reintroduces a network call on a hot path.
2. The cache file lives beside `config.local.yml`, at `<mainCheckout>/.maestro/merge-queue-detect.json` (`{ repo, detected: boolean, note: string, checked_at: epoch_ms }`), added to `.gitignore` next to the other `.maestro/` entries. `loadConfig` reads it synchronously (if present and `repo` matches the resolved repo; a mismatched or unreadable file is treated as "no detection") and passes `{ merge_queue: detected ? { value: false, note } : undefined }` into `resolveFeatures` as `DetectionFacts`.
   Rejected: a store row — rejected because `loadConfig(cwd, env)` has no `Store`/DB handle (it runs before `Ctx` exists in several CLI paths), so a store-backed cache would force a DB open on every config load; the migration-free gitignored file needs no schema change at all.
3. `configureCheck`'s `Report` (check.ts) gains an additive field `featureWarnings: string[]` (empty array when none) carrying the S12 "both active" warning: committed/local `features.merge_queue === true` explicitly *and* detection found GitHub's native queue active. No warning fires when Maestro's toggle is left at its auto-detected-off value or GitHub's queue is absent. `maestro configure check`'s text output appends these lines after its existing summary line; `--json` already round-trips the whole `Report`, so the new field appears automatically.

### Queue disable (`features.merge_queue: false`)
A single guard function `queueDisabledResult(ctx): { disabled: true; next_step: string } | undefined` in `src/queue/ops.ts` is called first by `queueEnqueue`, `queueStatus` (returning driver state `"disabled"` instead of calling `queueDriverHealth`), `queueDequeue`, and a new `queueResume` wrapper that `ensureQueueDriver`'s callers (the MCP tool and the CLI's `queue resume`) call instead of `ensureQueueDriver` directly. `queueWait` checks it too, before touching the store. None of these call `ensureQueueDriver`, claim the lock, or read `store.mergeQueue.*` when disabled (the qa-plan's explicit risk area). `next_step` text points at `pr_merge`/`pr merge` directly. This keeps the guard in one file reused by both the MCP tools and the CLI subcommands (`src/mcp/tools.ts` and `src/cli/main.ts` call the same `queue*` functions already), so S3 and S4 share one implementation and cannot drift.
Rejected: checking the flag inside `src/mcp/tools.ts` and `src/cli/main.ts` separately — rejected as exactly the kind of duplicated gate the risk notes warn could be forgotten on one of the two paths.

### `auto_merge` gate
`evaluateGates` (pr/gates.ts) gains an unconditional `auto_merge` entry in its `GateName` union and gate list, evaluated like every other gate (never a short-circuit before the others run, per the qa-plan's explicit risk note) using a new `userRequested: boolean` field on `GateDeps`. `prMerge` (pr/merge.ts) gains an `o.userRequested?: boolean` option, defaulting to `false`, threaded straight into `GateDeps`. The gate: `ctx.cfg.featureFlags.auto_merge || d.userRequested ? pass(...) : fail("auto_merge is disabled; hand off to a human to merge (a human may run pr merge --user-requested)")`. Because `userRequested` is a plain call-time argument (never read from config or stored), only a direct human-initiated CLI/tool call can set it; the merge-queue driver's own `prMerge(ctx, { cwd: member.worktree })` call (queue/driver.ts:761, inside `createMergeBoundary`) is left unchanged and so always defaults to `false`, satisfying the "never settable by the queue" risk note by construction rather than by a check that could be bypassed.

### Merge-queue drain under `auto_merge: false`: `awaiting_human_merge`
`QueueState` (store/store.ts) gains `"awaiting_human_merge"` as a plain new string value in the existing TEXT `state` column — no migration, since the column already stores an open string. `queue/queue.ts`'s `TRANSITIONS["merging"]` gains `"awaiting_human_merge"`, and it is added to `TERMINAL`/`settledStates` (queue.ts, driver.ts) alongside `merged`/`failed`/`dequeued`: once reached, the driver stops retrying that entry and the batch closes/moves on, exactly like a successful merge does for batch-advancement purposes. It is **not** added to `isLiveQueueState` (queue/ops.ts), so it stops accruing an ETA.
In `queue/batch-merge.ts`, where `prMerge`'s result currently becomes a `removalHandoff(..., { kind: "bounced", ... })` whenever `!result.merged` (around the `failed.map(...).join("; ")` reason text), a single added branch detects the case where the *only* failing gate is named `auto_merge` (`failed.length === 1 && failed[0].name === "auto_merge"`) and instead transitions the entry straight to `awaiting_human_merge` (no `reason`, no removal from the batch/stack) and returns `{ kind: "stop", reason: "awaiting_human_merge" }` so the drain halts without touching the stack. Every other combination of failing gates (including `auto_merge` failing alongside something else — which cannot happen here since `auto_merge` is the last evaluated gate and `pr_merge` already required every other gate to pass before reaching the real merge attempt, but is tested anyway per S8) still takes the existing bounced path.
`queueWait`/`queueStatus` (ops.ts) return `state: "awaiting_human_merge"` verbatim (it is a `QueueState`, so the existing entry-shaped responses already carry it) with a `next_step` of `"ready for human merge; wait with pr_watch {until: \"merged\"}"` the same text the driver uses when it reports to the entry's `report_to`/starter.
Explicit assumption (flagged for QA, not solved further here): once in `awaiting_human_merge`, nothing in this task auto-detects a human's out-of-band `gh pr merge`/GitHub-queue merge and flips the entry to `merged`; the owning session is expected to notice via its own `pr_watch {until: "merged"}` and `merge_queue_dequeue` once done, or re-run `merge_queue_update` by hand. A later task can close this loop (e.g. the driver polling `pr.merged` for `awaiting_human_merge` entries); S9's tests only assert the terminal-ish state and messaging, not that loop.
Rejected: treating `awaiting_human_merge` as a `RemovalOutcome` through `member-removal.ts` (like `bounced`/`dequeued`) — rejected because removal implies the member leaves the batch/stack for a retry, but here nothing needs fixing and the stacked diff is still valid; only the drain needs to stop.

### Kickoff/wrapup
`kickoff` (session/kickoff.ts) checks `ctx.cfg.featureFlags.merge_queue` before calling `deps.queueDriver.resume()`; when `false` it skips that call (and reports the driver as disabled in its summary via the same `queueStatus` the CLI reports) without touching the reopen/skip loop above it. `wrapup`'s finalize step (session/wrapup.ts:241's `step(ctx, o.sessionId, "queue-stop", ...)`) similarly short-circuits to a no-op `done` step when `features.merge_queue` is `false`, leaving every other per-worktree step untouched.

### Skills and docs
`docs/setup.md` (tech-writer) and five skills (`dev`, prose only — plugin skill text counts as product copy, not docs/, per `tech-writer-docs-only`) document: the `features:` block and defaults; the four `merge_queue`×`auto_merge` combinations; the human hand-off + `pr_watch {until: "merged"}` wording (never instructing the agent to set `user_requested` itself); GitHub-native-queue detection, its re-detection and "both active" warning; the `gh pr merge --auto` hand-off; and `maestro features [--json]`. A new `plugin/skills/features/SKILL.md` documents the `/maestro:features` skill itself.

### CLI and MCP surface additions
- MCP tool `features_list` (no args beyond nothing) returning `{ features: FeatureResolution[] }`.
- CLI `maestro features [--json]` (cli/args.ts USAGE gains a line; cli/main.ts a new `case "features"`).
- `pr_merge` tool gains `user_requested: z.boolean().optional()`; CLI `pr merge` gains `--user-requested`; both default `false`/absent.
- `queue resume` (CLI) and `merge_queue_resume` (tool) call the new `queueResume(ctx)` wrapper instead of calling `ensureQueueDriver` directly.

### S20 (manual)
No seed data, accounts, or services beyond editing this worktree's own `.maestro/config.local.yml`, as qa-plan.md's sign-off readiness table already specifies; no task below needs to prepare anything for it.

## Waves

### Task 1. Write failing tests for every automated scenario
**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** `test/config/schema.test.ts`, `test/config/merge.test.ts`, `test/config/load.test.ts`, `test/configure/check.test.ts`, `test/feature/features-registry.test.ts` (new), `test/mcp/server.test.ts`, `test/queue/ops.test.ts`, `test/queue/status.test.ts`, `test/queue/driver.test.ts`, `test/cli/queue.test.ts`, `test/cli/cli.test.ts`, `test/session/kickoff.test.ts`, `test/session/wrapup.test.ts`, `test/pr/merge.test.ts`, `test/pr/gates.test.ts`, `test/skills.test.ts`, `test/docs/feature-toggles.test.ts` (new)
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19

Write every test named in qa-plan.md's Scenarios table (the "Test" column), against the registry/schema/gate/queue shapes described in Global constraints above, so they fail for the right reason (missing feature, not a typo) against today's code. Include the S19 regression assertions (existing suites keep passing with no `features:` block) as explicit fixtures rather than relying on pre-existing tests alone, since those must still pass unmodified once this task lands. Use fakes for `gh` (a fake `gh` binary script passed as `bin`, per the existing tracker-test pattern) and in-process `Ctx`/store builders throughout; no real `gh`, model CLI, or mux call.

### Task 2. Feature registry, config schema, and GitHub merge-queue detection
**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** `src/config/features.ts` (new), `src/config/schema.ts`, `src/config/merge.ts`, `src/config/load.ts`, `src/configure/merge-queue-detect.ts` (new), `src/configure/check.ts`, `src/configure/surface.ts`, `.gitignore`
**Covers:** S1, S2, S11, S12, S16, S17

Implement `FEATURE_REGISTRY`/`resolveFeatures`/`FeatureResolution` as specified; add `features:` to `ConfigSchema`/`LocalConfigSchema` and its merge in `mergeConfig`; add `Config.features`/`Config.featureFlags` computed in `loadConfig` from the registry, the parsed committed/local `features` maps, and the gitignored detection-cache file (read-only, no network, from `cfg.dir`); implement `detectMergeQueue` (branch-protection then ruleset probe via `ghJson`) and wire it into `configureCheck` (two-pass load as described) plus the `featureWarnings` field on `Report` for the "both active" case.

### Task 3. `pr_merge` `auto_merge` gate
**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** `src/pr/gates.ts`, `src/pr/merge.ts`
**Covers:** S7, S8

Add the `auto_merge` `GateName`/gate entry and `GateDeps.userRequested`; add `prMerge`'s `userRequested` option threaded through unchanged otherwise. No change to `queue/driver.ts`'s existing `prMerge(ctx, { cwd: member.worktree })` call in this task — it already omits the new option, which is the point.

### Task 4. Queue disable guard and `awaiting_human_merge`
**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 3
**Files:** `src/store/store.ts`, `src/queue/queue.ts`, `src/queue/ops.ts`, `src/queue/driver.ts`, `src/queue/batch-merge.ts`
**Covers:** S3, S4, S5, S9, S19

Add `"awaiting_human_merge"` to `QueueState`, `TRANSITIONS`, `TERMINAL`/`settledStates`, and `queueDriverHealth`'s reported states; implement `queueDisabledResult`/`queueResume` and wire every queue op (`queueEnqueue`, `queueStatus`, `queueDequeue`, `queueWait`) through the guard as specified; implement the `batch-merge.ts` branch that turns a lone failing `auto_merge` gate into an `awaiting_human_merge` transition plus a `report_to` notification instead of a bounce. Re-run the existing `test/queue/*.test.ts` and `test/pr/merge.test.ts` suites unmodified (S19) to confirm the change is additive.

### Task 5. Kickoff/wrapup skip the disabled queue driver
**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2
**Files:** `src/session/kickoff.ts`, `src/session/wrapup.ts`
**Covers:** S6, S19

Gate the queue-resume call in `kickoff` and the queue-stop step in `wrapup`'s finalize on `ctx.cfg.featureFlags.merge_queue`, leaving every other kickoff/wrapup step untouched.

### Task 6. MCP tool wiring
**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3, Task 4
**Files:** `src/mcp/tools.ts`
**Covers:** S15

Register `features_list`; add `user_requested` to the `pr_merge` tool's input schema and pass it through; point `merge_queue_resume` at the new `queueResume(ctx)` wrapper instead of `ensureQueueDriver` directly. This surfaces S3, S7, S8 and S9 through the tool layer, on top of Task 1's tests for those scenarios.

### Task 7. CLI wiring
**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3, Task 4
**Files:** `src/cli/main.ts`, `src/cli/args.ts`
**Covers:** S4, S15

Add `maestro features [--json]`; add `--user-requested` to `pr merge`; point `queue resume`'s CLI handling at `queueResume(ctx)`; render the `disabled`/`next_step` and `awaiting_human_merge` cases in `queue status`'s text output (`--json` already round-trips the raw result). Update `USAGE` accordingly. This surfaces S7, S8 and S9 through the CLI layer, on top of Task 1's tests for those scenarios.

### Task 8. Skill prose
**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6, Task 7
**Files:** `plugin/skills/pull-request/SKILL.md`, `plugin/skills/pr-merge/SKILL.md`, `plugin/skills/kickoff/SKILL.md`, `plugin/skills/wrapup/SKILL.md`, `plugin/skills/merge-queue/SKILL.md`, `plugin/skills/features/SKILL.md` (new)
**Covers:** S10, S13

Write the four-combination branching into pull-request/pr-merge; the GitHub-native-queue hand-off (`gh pr merge --auto` then `pr_watch {until: "merged"}`) versus "ready for human merge" wording into the same two skills; kickoff/wrapup text noting the disabled-driver skip; merge-queue's own text for the `awaiting_human_merge` hand-off; and the new `/maestro:features` skill. No skill text may instruct the calling agent to pass `user_requested`/`--user-requested` itself.

### Task 9. `docs/setup.md`
**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6, Task 7
**Files:** `docs/setup.md`
**Covers:** S14, S18

Document the `features:` block and defaults, the four combinations and their effect on enqueue/`pr_merge`, the `user_requested`/`--user-requested` override (and that skills never set it themselves), GitHub-native-queue auto-detection/re-detection/"both active" warning, the `gh pr merge --auto` hand-off, and `maestro features [--json]` (its value/source/note columns, and that new toggles appear automatically).
