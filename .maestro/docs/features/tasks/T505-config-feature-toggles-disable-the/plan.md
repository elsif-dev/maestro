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
`detect` is pure and takes a pre-gathered facts bag — it never shells out itself, so the registry stays synchronous and trivially unit-testable (S17's dummy-toggle test builds a throwaway registry array and calls `resolveFeatures` directly, asserting the dummy is listed and that `resolveFeatures`'s source has no `dummy_toggle`-shaped branch).

**Precedence, stated once:** `default < auto-detected < config.yml < config.local.yml`. `resolveFeatures` applies exactly these four layers in exactly this order and is the **only** place that does; every other consumer (`loadConfig`'s `Config.features`/`featureFlags`, `features_list`, `maestro features`) reads its output rather than re-deriving precedence, which is what the qa-plan's "divergent precedence" risk note asks for.

`Config` gains two fields, computed once in `loadConfig`:
- `features: FeatureResolution[]` — in registry order, for `features_list`/`maestro features`.
- `featureFlags: Record<string, boolean>` — `Object.fromEntries(features.map(f => [f.name, f.value]))`, for call sites that just need a boolean (`ctx.cfg.featureFlags.merge_queue`, `ctx.cfg.featureFlags.auto_merge`). Existing `Config.merge_queue` (the `MergeQueueConfig` batch-size/eta object, schema.ts:49) is unrelated and unchanged; the boolean toggle lives only under `featureFlags`/`features` to avoid colliding names.
Rejected: a single `Config.features: Record<string, boolean>` with sources bolted on as a parallel map — rejected because two parallel structures invite the precedence to drift between them (exactly the risk note warns against); one resolved array plus a derived convenience map keeps one computation path.

### Config schema
Add to `ConfigSchema` and `LocalConfigSchema` (schema.ts): `features: z.strictObject({ merge_queue: z.boolean(BOOL_MSG).optional(), auto_merge: z.boolean(BOOL_MSG).optional() }).optional()`. An unknown key under `features` or a non-boolean value fails with the same path-qualified `ConfigError` shape every other boolean key uses (S2); `formatIssues`/`renderPath` already handle nested object paths generically, so no new formatting code is needed. `mergeConfig` (merge.ts) merges `local.features` onto `base.features` key by key (independent override of each flag), the same pattern as `workflow`. Two explicit `undefined`-safe raw maps (`committed.features`, `local.features`) are threaded into `resolveFeatures`; they are not stored on the final `Config` (only the resolved `features`/`featureFlags` are), so nothing downstream reads raw config shape.

### GitHub-native merge-queue detection: no network from normal loads, and `configureCheck` stays synchronous
Detection (`src/configure/merge-queue-detect.ts`, new) runs **only** from `configureCheck`/`configure_check`, never from `loadConfig`, and `configureCheck` stays a synchronous function throughout (its callers — the CLI's `configure check` and the `configure_check` MCP tool — do not need to become `await`-shaped):
1. `configureCheck` becomes `configureCheck(cwd: string, env: Record<string, string | undefined>): Report`. Both call sites pass their own env instead of relying on ambient `process.env`: `src/cli/main.ts`'s two call sites (currently `configureCheck(io.cwd)` under `cmd === "configure"`) become `configureCheck(io.cwd, io.env)`, and `src/mcp/tools.ts`'s `configure_check` tool registration (currently `configureCheck(cwd)`) becomes `configureCheck(cwd, getCtx().env)`. `src/configure/` reads no `process.env` anywhere, directly or indirectly — `detectMergeQueue` takes `env` and an optional `bin` as plain arguments.
2. `detectMergeQueue(o: { repo: string; env: Record<string, string | undefined>; bin?: string }): { detected: boolean; note: string }` runs a plain **synchronous** `execFileSync(o.bin ?? "gh", ["api", "-H", "Accept: application/vnd.github+json", ...], { env: o.env, encoding: "utf8", ... })` for the default branch's protection, then (only when that has no `merge_queue` rule) the repo's rulesets, and parses the JSON itself. It deliberately does not reuse `src/tracker/gh-api.ts`'s `ghApi`/`ghJson`, which wrap `execFile` (async) — reusing them would force `configureCheck` to become `async`, rippling into both call sites and the hook path in `src/cli/main.ts` that must stay synchronous-feeling for `--hook`. Tests fake `gh` by passing `bin` to a fake script, the same technique the tracker tests already use with the async wrapper, so there's no loss of testability. A missing/erroring `gh` call is treated as "not detected" (never thrown), since detection is advisory, not a hard requirement for `configure check` to run.
   Rejected: `ghJson`/`ghApi` — rejected per above, to keep `configureCheck` synchronous end to end.
3. `configureCheck(cwd, env)` calls `loadConfig(cwd, env)` once to resolve `mainCheckout`/`dir`/repo, runs `detectMergeQueue({ repo, env, bin })`, **always** overwrites the gitignored cache file with the fresh result (even when it says "not detected" — see the staleness warning below), then calls `loadConfig(cwd, env)` a second time so the returned `Config`/`Report` reflect the fresh detection. `configureCheck` is not a hot path (run once per session-start hook and on demand), so the extra load is cheap and simpler than threading a "detect now" flag through `loadConfig`.
   Rejected: detecting inside `loadConfig` behind a flag — rejected because every call site of `loadConfig` would need to opt in or out correctly, and a missed opt-out reintroduces a network call on a hot path.
4. The cache file lives beside `config.local.yml`, at `<mainCheckout>/.maestro/merge-queue-detect.json` (`{ repo, detected: boolean, note: string, checked_at: epoch_ms }`), added to `.gitignore` next to the other `.maestro/` entries. `loadConfig(cwd, env)` reads it synchronously (if present and `repo` matches the resolved repo; a mismatched or unreadable file is treated as "no detection") and passes `{ merge_queue: detected ? { value: false, note } : undefined }` into `resolveFeatures` as `DetectionFacts`. This cache read takes `loadConfig`'s own `env` parameter wherever it needs one — it must not add a second instance of the pre-existing `process.env.MAESTRO_PORTS_RANGE` direct read at `load.ts:209` (that line is a latent inconsistency with `loadConfig(cwd, env)`'s own `env` parameter, but fixing it is out of this task's scope; this task's new code must not copy the pattern).
   Rejected: a store row — rejected because `loadConfig(cwd, env)` has no `Store`/DB handle (it runs before `Ctx` exists in several CLI paths), so a store-backed cache would force a DB open on every config load; the migration-free gitignored file needs no schema change at all.
5. `configureCheck`'s `Report` (check.ts) gains an additive field `featureWarnings: string[]` (empty array when none), computed from the *previous* cache contents (read before step 3 overwrites it) and the fresh detection, plus the committed/local config:
   - **"both active":** committed/local `features.merge_queue === true` explicitly *and* the fresh detection found GitHub's native queue active. No warning fires when Maestro's toggle is left at its auto-detected-off value, or GitHub's queue is absent.
   - **"stale auto-detected-off":** the previous cache said `detected: true` (so `merge_queue` was auto-off) and the fresh detection says `detected: false` (GitHub's native queue was removed), and there is no explicit `features.merge_queue` in committed/local config overriding it. The warning names the now-stale auto-off value and that `merge_queue` will resolve back to its default (`true`) on the next load since the cache is being rewritten `detected: false` in this same run — i.e. the warning is informational (the value already self-heals), not a call to action beyond noticing the behavior just changed.
   `maestro configure check`'s text output appends these lines after its existing summary line; `--json` already round-trips the whole `Report`, so the new field appears automatically.

### Queue disable (`features.merge_queue: false`)
A single guard function `queueDisabledResult(ctx): { disabled: true; next_step: string } | undefined` in `src/queue/ops.ts` is called first by `queueEnqueue`, `queueStatus` (returning driver state `"disabled"` instead of calling `queueDriverHealth`), `queueDequeue`, and a new `queueResume` wrapper that `ensureQueueDriver`'s callers (the MCP tool and the CLI's `queue resume`) call instead of `ensureQueueDriver` directly. `queueWait` checks it too, before touching the store. None of these call `ensureQueueDriver`, claim the lock, or read `store.mergeQueue.*` when disabled (the qa-plan's explicit risk area). `next_step` text points at `pr_merge`/`pr merge` directly. This keeps the guard in one file reused by both the MCP tools and the CLI subcommands (`src/mcp/tools.ts` and `src/cli/main.ts` call the same `queue*` functions already), so S3 and S4 share one implementation and cannot drift.
Rejected: checking the flag inside `src/mcp/tools.ts` and `src/cli/main.ts` separately — rejected as exactly the kind of duplicated gate the risk notes warn could be forgotten on one of the two paths.

### `auto_merge` gate
`evaluateGates` (pr/gates.ts) gains an unconditional `auto_merge` entry in its `GateName` union and gate list, evaluated like every other gate (never a short-circuit before the others run, per the qa-plan's explicit risk note) using a new `userRequested: boolean` field on `GateDeps`. `prMerge` (pr/merge.ts) gains an `o.userRequested?: boolean` option, defaulting to `false`, threaded straight into `GateDeps`. The gate: `ctx.cfg.featureFlags.auto_merge || d.userRequested ? pass(...) : fail("auto_merge is disabled; hand off to a human to merge (a human may run pr merge --user-requested)")`. Because `userRequested` is a plain call-time argument (never read from config or stored), only a direct human-initiated CLI/tool call can set it. `user_requested` is wired into exactly one place: the controller's `pr_merge` tool in `src/mcp/tools.ts` (and the matching `pr merge --user-requested` CLI flag) — never the merge-queue worker's own `pr_merge` tool (`src/mcp/worker.ts`, both its solo path and its batch path) and never the in-process driver's `prMerge(ctx, { cwd: member.worktree })` call (queue/driver.ts:761, inside `createMergeBoundary`), both of which keep calling `prMerge` with no `userRequested` and so always default to `false`. This satisfies the "never settable by the queue" risk note by construction (the option simply isn't threaded through those call sites) rather than by a check that could be bypassed.
Because gates are evaluated unconditionally, `auto_merge` can fail alongside other gates (e.g. `checks` also red) in the same call — S8 tests this combination explicitly; only a *lone* `auto_merge` failure gets the `awaiting_human_merge` treatment below, and any other failing-gate combination (whether or not `auto_merge` is among them) takes today's ordinary refusal/bounce path.

### Merge-queue drain under `auto_merge: false`: `awaiting_human_merge`
`QueueState` (store/store.ts) gains `"awaiting_human_merge"` as a plain new string value in the existing TEXT `state` column — no migration, since the column already stores an open string. It is **not** added to `TERMINAL` (queue.ts), `settledStates` (driver.ts), `BATCH_MEMBER_TERMINAL`, or `QUEUE_NON_TERMINAL` (store/sqlite.ts): those families all mean "this entry is fully done, free the batch slot / stop tracking it", which is wrong here — a human still has to merge, and the entry must keep blocking that PR's row (`QUEUE_NON_TERMINAL`'s `open()`/`readPr` lookups) and keep counting as a live batch member (`BATCH_MEMBER_TERMINAL`'s removal bookkeeping) until it actually becomes `merged`. `queue/queue.ts`'s `TRANSITIONS["merging"]` gains `"awaiting_human_merge"`, and `TRANSITIONS["awaiting_human_merge"]` is added as `["merged"]` (for the promote helper below). It is **not** added to `isLiveQueueState` (queue/ops.ts), so it stops accruing an ETA, and **is** added everywhere `claimNext`/`claimBatch` (queue.ts) check `isActive` to decide whether the head is free: both gain `|| entries.some(e => e.state === "awaiting_human_merge")` alongside their existing `isActive` check, so `queueNext` claims nothing new while any row sits in `awaiting_human_merge` — the queue stays blocked on it exactly as the qa-plan's S9 "fully integrated entry hands off, not bounces" requires, without starting unrelated work on top of an unmerged tree. `isActive`/`ACTIVE` themselves are left unchanged (they still mean "Maestro has live work in flight on this entry", which is no longer true once it is just waiting on a human).

**Where the transition happens** (never a bounce, never advancing to another batch member):
- `queue/batch-merge.ts`: where `prMerge`'s result currently becomes a `removalHandoff(..., { kind: "bounced", ... })` whenever `!result.merged` (around the `failed.map(...).join("; ")` reason text), a single added branch detects the case where the failing gates are *exactly* `[{ name: "auto_merge" }]` and instead transitions the entry straight to `awaiting_human_merge` (`transition(store, now, entry.pr, "awaiting_human_merge")`, no `reason`, no removal from the batch/stack, no `report_to` bounce notice — a "ready for human merge" notice to `report_to` instead) and returns `{ kind: "stop", reason: "awaiting_human_merge" }` so the drain halts without touching the stack or advancing to the next member. `src/queue/boundaries.ts`'s two `{ kind: "stop"; reason: ... }` unions (lines ~79–86) gain `"awaiting_human_merge"` alongside `"pending_comparison" | "confirmed_mismatch" | "uncertain_merge"`.
- `src/mcp/worker.ts`'s `pr_merge` tool (the merge-queue role's own solo-entry path, ~line 902, and the batch path above it that also calls `mergeBatch`/the same boundary) applies the identical lone-`auto_merge`-failure check after calling `prMerge`/`mergeBatch` and performs the same `transition(..., "awaiting_human_merge")` plus "ready for human merge" notice itself, rather than leaving it to the dispatched agent to notice the gate failure and separately call `merge_queue_update` — the agent cannot forget a step that already happened inside the tool call. This tool's input schema is unchanged (no `user_requested` field — see the gate section above).

**Un-blocking the head once a human actually merges:** a single `promoteIfMerged(ctx, entry): Promise<QueueEntry>` helper (ops.ts) is used by both `queueWait` and `queueNext` before either waits-out-the-deadline or decides the head is blocked: it calls `prClient.get(entry.pr)`; if the PR shows merged with a `mergeSha`, it transitions the entry to `merged` with that sha and calls `closeSoloBatchOf`, returning the now-`merged` entry (which both callers then treat exactly as today's `merged` case). Otherwise it returns the entry unchanged.
- `queueWait` (ops.ts:533): a new branch ahead of the existing `"queued"|"integrating"|...` driver-ensure block — when `entry.state === "awaiting_human_merge"`, call `promoteIfMerged`; if it promoted, fall through to the existing `"merged"` return; otherwise return `{ entry_id, pr, state: "awaiting_human_merge", next_step: "ready for human merge; wait with pr_watch {until: \"merged\"}" }` **immediately**, without sleeping to the deadline — there is nothing Maestro-side left to wait on, so polling the deadline out would just stall the caller.
- `queueNext`: before `claimNext`/`claimBatch` can treat the head as blocked, call `promoteIfMerged` on every entry currently in `awaiting_human_merge`; a row that promotes to `merged` no longer blocks the head on this same call.
- `queueStatus` (ops.ts): a status row whose `state` is `awaiting_human_merge` gets the same `next_step` text attached directly on the row (not nested under `driver`, so `render.ts`'s existing `"next_step" in out.driver"` pattern isn't reused for this — the hand-off is about the *entry*, not the driver), matching the qa-plan's requirement that status and wait agree; `queueStatus` does not itself call `promoteIfMerged` (it stays a read-only, non-network snapshot other than the existing driver-health check), so a human merge is picked up the next time `queueWait`/`queueNext` runs, not necessarily on every `status` poll.
Rejected: treating `awaiting_human_merge` as a `RemovalOutcome` through `member-removal.ts` (like `bounced`/`dequeued`) — rejected because removal implies the member leaves the batch/stack for a retry, but here nothing needs fixing and the stacked diff is still valid; only the drain needs to stop.
Rejected: adding `awaiting_human_merge` to `TERMINAL`/`settledStates` to simplify batch-closing — rejected per review: it would let `claimBatch`'s open-batch check and `BATCH_MEMBER_TERMINAL`'s removal bookkeeping treat an unmerged entry as done, which is false and would let new work start past it.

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
**Files:** `test/config/schema.test.ts`, `test/config/merge.test.ts`, `test/config/load.test.ts`, `test/configure/check.test.ts`, `test/feature/features-registry.test.ts` (new), `test/mcp/server.test.ts`, `test/mcp/worker.test.ts`, `test/cli/mcp.test.ts`, `test/queue/ops.test.ts`, `test/queue/status.test.ts`, `test/queue/driver.test.ts`, `test/cli/queue.test.ts`, `test/cli/cli.test.ts`, `test/session/kickoff.test.ts`, `test/session/wrapup.test.ts`, `test/pr/merge.test.ts`, `test/pr/gates.test.ts`, `test/skills.test.ts`, `test/docs/feature-toggles.test.ts` (new)
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14, S15, S16, S17, S18, S19

Write every test named in qa-plan.md's Scenarios table (the "Test" column), against the registry/schema/gate/queue shapes described in Global constraints above, so they fail for the right reason (missing feature, not a typo) against today's code. Include the S19 regression assertions (existing suites keep passing with no `features:` block) as explicit fixtures rather than relying on pre-existing tests alone, since those must still pass unmodified once this task lands. Use fakes for `gh` (a fake `gh` binary script passed as `bin`, per the existing tracker-test pattern) and in-process `Ctx`/store builders throughout; no real `gh`, model CLI, or mux call.

### Task 2. Feature registry, config schema, and GitHub merge-queue detection
**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** `src/config/features.ts` (new), `src/config/schema.ts`, `src/config/merge.ts`, `src/config/load.ts`, `src/configure/merge-queue-detect.ts` (new), `src/configure/check.ts`, `src/configure/surface.ts`, `src/cli/main.ts`, `src/mcp/tools.ts`, `.gitignore`
**Covers:** S1, S2, S11, S12, S16, S17

Implement `FEATURE_REGISTRY`/`resolveFeatures`/`FeatureResolution` as specified; add `features:` to `ConfigSchema`/`LocalConfigSchema` and its merge in `mergeConfig`; add `Config.features`/`Config.featureFlags` computed in `loadConfig` from the registry, the parsed committed/local `features` maps, and the gitignored detection-cache file (read-only, no network, using `loadConfig`'s own `env` parameter, from `cfg.dir`). Implement `detectMergeQueue` as a synchronous `execFileSync`-based probe (branch protection then ruleset) and wire it into `configureCheck`, which becomes `configureCheck(cwd, env)` but stays synchronous end to end; thread `env` through its two call sites touched here — `src/cli/main.ts`'s `configure check`/`--hook` handling (both call sites) and `src/mcp/tools.ts`'s `configure_check` tool registration — since `src/configure/` itself may read no `process.env`. Add both `featureWarnings` entries to `Report` ("both active" and "stale auto-detected-off"), and always rewrite the detection cache file each run. This task touches `cli/main.ts`/`mcp/tools.ts` only for this one `configureCheck` call-site change; Task 6/Task 7 (wave 4, after this lands) add the unrelated `features_list`/`pr_merge`/`queue` surface to the same two files.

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
**Files:** `src/store/store.ts`, `src/queue/queue.ts`, `src/queue/ops.ts`, `src/queue/driver.ts`, `src/queue/batch-merge.ts`, `src/queue/boundaries.ts`, `src/queue/window.ts`, `src/mcp/worker.ts`
**Covers:** S3, S4, S5, S9, S19

Add `"awaiting_human_merge"` to `QueueState` and `TRANSITIONS` only (explicitly **not** `TERMINAL`, `settledStates`, `BATCH_MEMBER_TERMINAL` or `QUEUE_NON_TERMINAL` — see Global constraints) and to `queueDriverHealth`'s reported states; add the `isActive`-adjacent head-blocking check to `claimNext`/`claimBatch` (queue.ts); implement `queueDisabledResult`/`queueResume` and wire every queue op (`queueEnqueue`, `queueStatus`, `queueDequeue`, `queueWait`) through the guard as specified; implement the `promoteIfMerged` helper and wire it into `queueWait` (immediate return, no deadline sleep, once `awaiting_human_merge`) and `queueNext` (promote before deciding the head is blocked); implement the `batch-merge.ts` branch that turns a *lone* failing `auto_merge` gate into an `awaiting_human_merge` transition plus a "ready for human merge" `report_to` notification instead of a bounce, returning `{ kind: "stop", reason: "awaiting_human_merge" }`; add `"awaiting_human_merge"` to the two `{ kind: "stop"; reason }` unions in `boundaries.ts`; apply the same `effectiveWindow`-style cut inside `queueNext` (window.ts:27-33's pattern) when `featureFlags.auto_merge` is `false`, so a window never stacks a second PR on top of a first one that cannot yet be confirmed merged; apply the identical lone-`auto_merge`-failure transition inside `src/mcp/worker.ts`'s `pr_merge` tool (both its solo-entry and batch-entry paths), without adding `user_requested` to that tool's schema. Re-run the existing `test/queue/*.test.ts`, `test/mcp/worker.test.ts` and `test/pr/merge.test.ts` suites unmodified (S19) to confirm the change is additive.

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
**Files:** `src/mcp/tools.ts`, `test/cli/mcp.test.ts`
**Covers:** S15

Register `features_list`; add `user_requested` to the **controller** `pr_merge` tool's input schema (this file only — never `src/mcp/worker.ts`'s `pr_merge` tool) and pass it through; point `merge_queue_resume` at the new `queueResume(ctx)` wrapper instead of `ensureQueueDriver` directly. Update `test/cli/mcp.test.ts`'s exact `tools/list` assertion to include `features_list`. This surfaces S3, S7, S8 and S9 through the tool layer, on top of Task 1's tests for those scenarios.

### Task 7. CLI wiring
**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 2, Task 3, Task 4
**Files:** `src/cli/main.ts`, `src/cli/args.ts`
**Covers:** S4, S15

Add `maestro features [--json]`; add `--user-requested` to `pr merge`; point `queue resume`'s CLI handling at `queueResume(ctx)`; render the `disabled`/`next_step` row and the `awaiting_human_merge` row's own `next_step` (attached directly on that entry, not nested under `driver`) in `queue status`'s text output (`--json` already round-trips the raw result). Update `USAGE` accordingly. This surfaces S7, S8 and S9 through the CLI layer, on top of Task 1's tests for those scenarios.

### Task 8. Skill prose
**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6, Task 7
**Files:** `plugin/skills/pull-request/SKILL.md`, `plugin/skills/pr-merge/SKILL.md`, `plugin/skills/kickoff/SKILL.md`, `plugin/skills/wrapup/SKILL.md`, `plugin/skills/merge-queue/SKILL.md`, `plugin/skills/features/SKILL.md` (new)
**Covers:** S9, S10, S13

Write the four-combination branching into pull-request/pr-merge; the GitHub-native-queue hand-off (`gh pr merge --auto` then `pr_watch {until: "merged"}`) versus "ready for human merge" wording into the same two skills; kickoff/wrapup text noting the disabled-driver skip; merge-queue's own text for the `awaiting_human_merge` hand-off — it reports "ready for human merge" to the entry's `report_to`/starter, calls `pr_watch {until: "merged"}`, and keeps draining the rest of the queue rather than stopping the session; and the new `/maestro:features` skill. No skill text may instruct the calling agent to pass `user_requested`/`--user-requested` itself.

### Task 9. `docs/setup.md`
**Role:** tech-writer
**Tier:** pool
**Wave:** 5
**Depends on:** Task 6, Task 7
**Files:** `docs/setup.md`
**Covers:** S14, S18

Document the `features:` block and defaults, the four combinations and their effect on enqueue/`pr_merge`, the `user_requested`/`--user-requested` override (and that skills never set it themselves), GitHub-native-queue auto-detection/re-detection/"both active" warning, the `gh pr merge --auto` hand-off, and `maestro features [--json]` (its value/source/note columns, and that new toggles appear automatically).
