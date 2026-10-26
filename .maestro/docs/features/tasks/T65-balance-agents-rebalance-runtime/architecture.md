# Architecture: balance-agents: rebalance runtime rotation by subscription token budget
**Status:** Approved
**Feature:** T65 balance-agents: rebalance runtime rotation by subscription token budget (#65)
**PRD:** @3952bbf643c77f04f78ef90725218cb422bf2d06
**User-visible:** yes — new `maestro balance-agents` CLI command and `balance_agents` MCP tool; rotation's runtime pick within the prepaid class changes when a subscription runtime has a fresh usage snapshot.

For sign-off: `maestro balance-agents` and the MCP tool are read/compute-mostly (they only mutate `budget_snapshots`/`budget_overrides` rows). Seed data for a reachable scenario: a config with two `billing.<runtime>.mode: subscription` entries (e.g. `claude`, `codex`), a couple of concluded attempts per runtime so `attempts` has `log_path` fixtures containing a `rate_limit_event` (claude) and a codex rollout fixture file under a throwaway `CODEX_HOME` containing a `rate_limits` record, and no real CLI or network calls. Reset behavior: `--dry-run` never writes `budget_snapshots`/`budget_overrides`, so a sign-off scenario can probe the table repeatedly without resetting anything; a destructive scenario (`--set`/`--clear`) should run against a scratch `.maestro/maestro.db` (a temp worktree) so sign-off can re-run from a clean slate.

## Decisions

### BudgetSource is a per-runtime registry entry, not a RuntimeAdapter method
A new `src/budget/source.ts` defines:
```ts
export type BudgetWindow = { name: string; usedPct: number; resetsAt: number | null };
export type BudgetSnapshot = { runtime: string; windows: BudgetWindow[]; source: "cli" | "configured"; at: number };
export type BudgetSource = {
  runtime: string;
  /** Finds the runtime's most recent usable signal (log or rollout file) via the store and returns a snapshot, or null when there is none yet. */
  capture(store: Store, env: Record<string, string>, codexHome: string | undefined, now: number): BudgetSnapshot | null;
};
```
`resetsAt` is `null` for a rolling, Maestro-tracked window (the `configured` source, see below) that has no externally fixed reset instant; it is a number for a provider-reported window (`cli`). `BudgetSnapshot.source` no longer includes `"rate_limited"` — see the centralized `sustainableRate` decision below for why that state moved out of the snapshot itself.

`src/budget/sources/claude.ts`, `src/budget/sources/codex.ts` and `src/budget/sources/configured.ts` each export one `BudgetSource`. `src/budget/registry.ts` exports `budgetSourceFor(runtime: string, billing: unknown): BudgetSource`: returns the claude/codex adapter for those runtimes, and otherwise `configured(runtime, billing)` — the generic budget.tokens/window source (acceptance criterion 1: "grok plugs in later with no rotation changes" — it plugs in by registering `grok` in `RUNTIMES`/`BillingSchema` on the other branch and is already served by `configured`, since it has no CLI figure).

Rejected: adding `usedPct`/`windows` fields to `RuntimeAdapter.parse()`'s `Parsed` return. `Parsed` is tested by every runtime (including `opencode`, which has no budget signal at all) and is on the hot path for tokens/cost/error-kind recording; overloading it with budget semantics would force every adapter to answer a question only two of them can, and couples an optional, best-effort signal to a contract several other call sites rely on being complete.

### Snapshots are captured at attempt conclusion and on demand, through the same function
`BudgetSource.capture` takes the store (to find the runtime's most recently concluded attempt with a usable `log_path`/`session_id`) rather than a single `Attempt`, so the exact same call serves two triggers:
1. **Attempt conclusion** — `wait.ts`'s `record()` already parses the ended attempt's log once (guarded by `a.tokens === undefined && a.exit_code !== undefined`) to fill in tokens/cost/session/error_kind. It gains one more step in the same guard: for the attempt's runtime, call `budgetSourceFor(a.runtime, cfg.billing).capture(store, a.env, cfg.codexHome, ctx.now())` and, when it returns non-null, `store.budget.setSnapshot(snapshot)`.
2. **On demand in `balance-agents`** — the command calls `capture` directly for every subscription runtime before reading snapshots for the table, so the printed numbers are current even if no attempt just concluded. `--dry-run` computes the same way but skips `store.budget.setSnapshot`.

Rejected: a separate poller/timer that refreshes snapshots on an interval. Maestro has no long-running daemon process for this (dispatch is a CLI invocation per call); a timer would need to live somewhere, and nothing here needs sub-attempt freshness — rotation only needs to know what was true as of the runtime's last concluded attempt, which conclusion-time capture already gives it.

Rejected: keeping a full history table of snapshots (append-only rows per capture). The "current share" figure in the table criterion comes from `attempts` (how often rotate() actually picked each runtime), not from a time series of usage percentages, and `rotate()` only ever needs the latest one. A single latest-wins row per runtime (`budget_snapshots`, PK `runtime`) keeps the lookup `rotate()` needs on every pick a single indexed read instead of a `MAX(at)` scan.

### Store shape: two small latest-wins tables, one migration
```sql
CREATE TABLE budget_snapshots (
  runtime TEXT PRIMARY KEY,
  windows TEXT NOT NULL,   -- JSON array of BudgetWindow
  source  TEXT NOT NULL CHECK (source IN ('cli','configured','rate_limited')),
  at      INTEGER NOT NULL
);
CREATE TABLE budget_overrides (
  runtime TEXT PRIMARY KEY,
  weight  REAL NOT NULL,
  set_at  INTEGER NOT NULL
);
```
Added as one new entry at the end of `src/store/migrations.ts` (id e.g. `2026-10-26-budget`), never touching existing ids. `Store` gains:
```ts
budget: {
  snapshots(): BudgetSnapshot[];
  setSnapshot(s: BudgetSnapshot): void;
  overrides(): Map<string, number>;
  setOverride(runtime: string, weight: number, at: number): void;
  clearOverride(runtime: string): void;
};
```
mirroring the existing `ports`/`mergeQueue` sub-object style on `Store`, `setSnapshot` an upsert keyed by `runtime` (`ON CONFLICT (runtime) DO UPDATE`), matching `muxState.set`'s existing upsert pattern.

Rejected: folding overrides into `config` instead of the store. The decision text is explicit ("Persistence: the store"), and overrides are meant to be a quick operational lever (`--set`/`--clear`) that shouldn't require editing and redeploying `maestro.yml`, nor collide with config's git-tracked, reviewed nature.

### A single `sustainableRate` applies the rate-limit override and the ranking metric, in one place
The ranking/sharing metric is not "how used is the tightest window" but "how fast can this runtime spend down its tightest window before it resets" — a runtime with little usage left but hours to go should rank *behind* one equally used but about to reset, since the latter needs to spend faster to use what it has. `src/budget/effective.ts` exports:
```ts
export function sustainableRate(
  runtime: string, snapshot: BudgetSnapshot | undefined, overrideWeight: number,
  usage: ModelUsage[], now: number,
): { ratePerHour: number; source: "cli" | "configured" | "rate_limited"; binding?: { name: string; usedPct: number; resetsAt: number | null } } | null;
```
It is the only place that computes a runtime's rate — both `rotate()`'s reordering and `balance()`'s table call it — so "a rate limit counts as fully constrained until the window resets or the existing cooldown expires" is implemented once instead of per `BudgetSource`:
1. If `usage` holds a `ModelUsage` for `runtime` whose `rateLimitedAt` is within `RATE_LIMIT_COOLDOWN_MS` of `now` — the exact check `pick.ts`'s private `cooled()` already makes, pulled out as an exported `withinCooldown(usage, runtime, now)` so both share one definition — return `{ ratePerHour: 0, source: "rate_limited" }` (no `binding`: the override isn't about any one window) immediately, regardless of what the snapshot says.
2. Otherwise, drop any snapshot window whose `resetsAt` is a number `<= now` (stale; a `resetsAt: null` rolling window is never dropped this way). If no windows remain (including "no snapshot at all"), return `null` — "no fresh signal for this runtime."
3. For each remaining window `w`: `remaining_w = 1 - w.usedPct` and `ttr_w` (hours to reset) is `windowHours(w.name)` (parsed from the uniform `"5h"`/`"7d"`/`"<n>m"` name — see "Window names are a duration string" below, which is exactly what makes this parseable with no extra field on `BudgetWindow`) when `w.resetsAt === null` (a rolling window's "time to reset" is its own length, since it's always exactly that far from fully refreshing), or `max((w.resetsAt - now) / 3_600_000, 0.25)` otherwise (the `0.25`h floor avoids a division blowup in the last few minutes before a real reset). `rate_w = remaining_w / ttr_w`.
4. `R = min(rate_w)` over the remaining windows — the window achieving this minimum is `binding`. Taking the `min` (rather than, say, averaging) keeps the original "tightest window governs" intent from the first revision: a window that's fully exhausted (`remaining_w = 0`) drives `R` to `0` regardless of how much room any other window has, exactly as a 100%-used window used to veto a runtime outright.
5. Return `{ ratePerHour: R * overrideWeight, source: snapshot.source, binding }` — multiplying (not dividing, unlike the discarded `effectiveUsed` design) lets `--set codex=2` double codex's effective rate directly in the same units the comparison sorts on.

Because of this, the per-source rate-limit override originally proposed for `configured.capture` stays out of that source: `configured.capture` only ever reports what the rolling-window token math says, and `sustainableRate` is what turns a cooldown into a zero rate, for `configured`, `claude` and `codex` alike.

Rejected: leaving the rate-limit override inside `configured.capture` only, trusting `claude`/`codex`'s own reported windows to always reflect a limit in time. A limit can be hit between an attempt's last rate-limit line and its failing result; that attempt's own snapshot would then under-report usage until a *later* attempt's log happens to carry a fresh window. A single, attempt-level cooldown check applied after every source closes that gap for all three sources at once instead of only for the one source where it was first noticed.

Rejected: ranking by remaining budget fraction alone (the first revision's `effectiveUsed`, lowest-used-first), without regard to time-to-reset. That is exactly the behavior the controller's new requirement rules out: a runtime at 5% used with one day left and a runtime at 50% used with a week left would tie on "room left" in the wrong units, when the first actually needs to spend four times faster to use its headroom before losing it.

### `rotate()` reorders the prepaid array in place: budgeted candidates only trade places with each other
`rotate()` gains an optional 6th argument `budgets?: { snapshots: Map<string, BudgetSnapshot>; overrides: Map<string, number>; now: number }`, passed through only for the `subs.size > 0` branch (today's `classOf`/prepaid-vs-api split is unchanged).

1. Build the `prepaid` array and sort it with today's `sortFn`, exactly as now — free tiers (`isFree`), subscription runtimes with no fresh signal, and budgeted subscription runtimes all land in the same positions today's load-based order would give them.
2. For each candidate, call `sustainableRate(candidate.tier.runtime, budgets.snapshots.get(runtime), budgets.overrides.get(runtime) ?? 1, usage, budgets.now)` (`usage` is the array `rotate()` already receives; no new data dependency). Note which *array positions* in the step-1 order hold a candidate with a non-null result — the "budgeted positions," in their step-1 order.
3. Sort only the candidates at those positions by `ratePerHour` **descending** (the runtime that must spend fastest to use its headroom before resetting goes first; ties keep their step-1 relative order — a stable sub-sort), and write them back into the same positions. Every other position (free tiers, no-signal subscription runtimes) never moves.

This only ever lets a budgeted candidate trade places with another budgeted candidate; it can fall behind or jump ahead of other *measured* runtimes, but never crosses a free tier or an unmeasured subscription runtime that the load-based pass placed ahead of or behind it. The result stays transitive because it is one stable sort (step 1) plus a stable sub-sort restricted to an index set computed from that same sort's own output — never two independently-ordered groups concatenated.

`why` gains a clause, e.g. `; budget: grok 0.040/h (5h) vs codex 0.003/h (7d)`, listing only the runtimes whose occupant at a budgeted position actually changed between step 1 and step 3 (so the explanation stays silent when nothing moved). The `api` class and the `subs.size === 0` branch are untouched.

Rejected: ranking every budgeted candidate ahead of every unbudgeted one, then appending unbudgeted candidates in their `sortFn` order (the original design, before the slot-preserving fix). That starves free tiers: a heavily-used subscription runtime would still outrank `opencode` free-cloud, a regression against today's behavior, where free tiers are `isFree` prepaid candidates specifically so they're picked first when nothing else constrains them. The slot-preserving reorder fixes this by construction — a candidate's position can only change relative to other budgeted candidates, never relative to one with no measured signal.

### Configured-budget source: rolling window anchored to "now," reported with no reset instant
`src/budget/sources/configured.ts`'s `capture` reads `billing.<runtime>.budget` (`{ tokens: number; window: "5h" | "7d" }`, new optional field on `BillingSchema`'s per-entry object), maps `window` to ms (`5h` → `5*60*60*1000`, `7d` → `7*24*60*60*1000`), and computes `usedPct = sum(store.modelUsage(now - windowMs).filter(u => u.runtime === runtime).tokens) / tokens.budget.tokens`, clamped to `[0, 1]`. The window's `resetsAt` is reported as `null`, not a computed instant: unlike a provider-reported window, this one has no externally fixed reset — it's Maestro's own rolling count, recomputed fresh every time against "now minus the window," so there is nothing true to name as "when it resets." `sustainableRate`'s staleness check (above) specifically never drops a `resetsAt: null` window, so a rolling window is never treated as stale; its time-to-reset for the rate computation is instead its own length (the `window` value, `5h` or `7d` hours). `source: "configured"`; the table (below) prints this window's reset column as `"rolling 7d"` (or `"rolling 5h"`) instead of a timestamp.

Rate-limit handling for a `configured` runtime is no longer local to this source — it goes through the centralized `sustainableRate` override described above, same as `claude`/`codex`.

Rejected: reporting `resetsAt: now + windowMs` (the original decision). That number looks like a real reset instant but isn't one — it's an artifact of when the computation happened to run, and would silently drift every time `capture` is called again. Reporting `null` and rendering `"rolling <window>"` in the table is honest about what this source actually knows.

Rejected: anchoring the rolling window to a fixed wall-clock boundary (e.g. top of the hour, or provider-day). Maestro doesn't know the provider's billing-cycle boundary for a runtime with no CLI figure (that is exactly why it needs a configured budget), so a boundary aligned to "now" is the only one it can justify; it also matches `USAGE_WINDOW_MS`'s existing precedent in `pick.ts`.

### Window names are a duration string, uniform across sources — and double as `sustainableRate`'s length input
`claude.capture` names its two `BudgetWindow`s `"5h"` and `"7d"` (from `unifiedWindows.five_hour`/`seven_day`), not the CLI's own `five_hour`/`seven_day` spelling. `codex.capture` names a window by its `window_minutes`: `"5h"` for `300`, `"7d"` for `10080`, and `"<n>m"` (e.g. `"43m"`) for anything else Codex might report, rather than `"10080m"` — so the table's window column reads the same unit regardless of which runtime produced the row. `configured.capture` names its one window after `billing.<runtime>.budget.window` directly (already `"5h"`/`"7d"`), so all three sources share one naming scheme with no translation needed when the table or `why` prints a window name. A `windowHours(name: string): number` helper (`src/budget/source.ts`, exported for `sustainableRate` to use) parses this same uniform name back into hours — this is also why `BudgetWindow` needs no separate "window length" field: a rolling window's time-to-reset is always its own length, and the name already carries it.

Rejected: keeping each source's native window name (`"five_hour"`/`"seven_day"` for claude, `"10080m"` for codex). That would make the table's window column mean something different per row depending on which runtime produced it, forcing a reader (or `docs/setup.md`) to carry a translation table just to compare two rows; normalizing at capture time means the table, `why`, and `BalanceRow.window` never need to know a source's native spelling at all.

### Table share formula and "current share"
For each subscription runtime (one row, not one per tier/model — a runtime may have several tiers but one budget):
```
rate = sustainableRate(runtime, snapshots.get(runtime), overrides.get(runtime) ?? 1, usage, now)
newShare_i = rate === null ? null                                  // excluded from normalisation — see below
           : rate.ratePerHour / sum(R_j over measured runtimes)    // 0/0 (every measured R is 0): split those equally instead
```
`currentShare_i` comes from the store, not from `rotate()`'s estimate: the runtimes of the most recent 20 *concluded* attempts across all prepaid subscription runtimes (`Store` gains `recentPicks(runtimes: string[], limit: number): string[]`, a plain `SELECT runtime FROM attempts WHERE runtime IN (...) AND ended_at IS NOT NULL ORDER BY launched_at DESC LIMIT ?`), counted per runtime and normalized; with zero matching attempts, `currentShare_i` is reported as an equal split (`1/n`).

Rejected: weighting "current share" by tokens spent instead of pick count. The quantity this table is explaining is rotation's *pick* behavior (what `rotate()` chose), which is a count, not a cost; using tokens would conflate this view with `maestro costs`, which already reports spend.

A runtime `sustainableRate` returns `null` for (no CLI signal and no configured budget, not expected in steady state but possible right after `billing.<runtime>.mode: subscription` is added before any attempt or budget config exists) is excluded from the share normalisation entirely: `newShare_i = null`, printed as `"—"` with a footnote that rotation keeps it in today's load order rather than budget-ranking it (exactly what `rotate()` actually does for a no-signal runtime — it never moves). The shares of every *measured* runtime (one `sustainableRate` returned non-null for) still sum to `1`, computed only over that subset. `source: "none"` in the table/JSON (a fourth value alongside `BudgetSnapshot.source`'s `"cli"`/`"configured"` and `sustainableRate`'s own `"rate_limited"`); the table prints `—` for its binding-window/used%/resets/R/new-share columns.

Rejected: falling back to `R_i = weight_i` for a no-signal runtime and folding it into the same normalisation as measured runtimes (an earlier draft of this decision). `weight_i` (typically `1`, i.e. `1`/h) is enormous next to a real measured rate (the worked example's rates are all under `0.05`/h), so a single unmeasured runtime would swallow nearly the entire share — while `rotate()` itself never moves an unmeasured runtime out of its load-ordered position. The table must not claim a share shift that rotation doesn't actually make.

**Worked example** (for `docs/setup.md` and this table's test fixtures): grok at 5% used on its one window with 24h left has `R = (1 - 0.05) / 24 = 0.95/24 ≈ 0.040/h`. Codex at 50% used on its one window with 168h (7d) left has `R = 0.5/168 ≈ 0.003/h`. Claude, with a 5h window at 20% used and 2h left plus a 7d window at 68% used and 120h left, has `R = min(0.8/2, 0.32/120) = min(0.4, 0.00267) ≈ 0.0027/h`, bound by its 7d window. All three are measured (none is `null`), so their shares normalise against each other: `newShare` ≈ grok `0.89`, codex `0.07`, claude `0.06` (`0.040 : 0.003 : 0.0027`, summing to `1`). Grok's share dominates even though it is the *least*-used runtime of the three, because it is also the one closest to losing its headroom — exactly the controller's stated goal ("if there is 1 day left on grok, and 7 days on codex, grok should get more usage"). A fourth, unmeasured runtime in the same table would show `newShare: null` ("—") and not participate in this `0.89/0.07/0.06` split at all.

### Table columns
The table (and `BalanceRow`) report, per subscription runtime: `runtime`, `source`, the **binding window**'s name (the window that produced `sustainableRate`'s `min`, e.g. `"7d"`; `—` for a `rate_limited`/`"none"` row), that window's `usedPct`, its "resets in" (the binding window's `resetsAt - now` in hours/days, or `"rolling"` for a `resetsAt: null` rolling window), `R` shown as a `%/day` figure (`ratePerHour * 24 * 100`, e.g. grok's `0.040/h` prints as `96%/day`; `—` for `"none"`), `currentShare`, and `newShare` (`—` for `"none"`, a real number — including `0` for a `rate_limited` row — for every other source). Only the binding window is shown — a runtime with two windows (claude) doesn't get two rows or two sets of columns; the non-binding window influenced the `min` but isn't separately displayed, matching how the first revision only ever surfaced the "tightest" window.

Rejected: showing every window's used%/resets alongside the binding one. The table is meant to explain the share each runtime got, and only the binding window drives that; showing a non-binding window's numbers next to it invites a reader to (wrongly) recompute the share from the wrong window.

### CLI, MCP tool and errors
```
maestro balance-agents [--dry-run] [--json] [--set <runtime>=<weight>]... [--clear <runtime>]...
```
- Repeatable `--set`/`--clear`, consistent with the CLI's existing repeatable `--tag` (`parseTags`); `--set codex=2` parses a positive finite number, `--set`/`--clear` reject an unknown or non-subscription runtime.
- `--set`/`--clear` are always applied to the in-memory overrides used to compute the table, whether or not `--dry-run` is given — this is the main use of `--dry-run --set codex=2`: see what shares a hypothetical weight would produce. The only thing `--dry-run` controls is persistence: without it, `balance-agents` refreshes every subscription runtime's snapshot (`setSnapshot`) and persists the resolved overrides (`setOverride`/`clearOverride`) before printing; with it, every one of those writes is skipped and the table reflects the hypothetical state only for this one invocation.
- `--json` prints `{ runtimes: BalanceRow[], excluded: string[] }` where `BalanceRow = { runtime: string; source: "cli"|"configured"|"rate_limited"|"none"; window?: string; usedPct?: number; resetsAt?: number | null; ratePerDay?: number; weight: number; currentShare: number; newShare: number | null }` (`window`/`usedPct`/`resetsAt`/`ratePerDay` describe the *binding* window/rate only, absent for `"none"`; `ratePerDay = ratePerHour * 24`; `newShare` is `null` only for `source: "none"` — a `rate_limited` row still gets a real, normalised `newShare` of `0`); `excluded` lists API-billed and free-tier runtime names (acceptance criterion 4's "API runtimes are listed as excluded"). The non-JSON table reuses `costTable`'s fixed-width style (`src/costs/table.ts`) in a new `src/budget/table.ts` with columns runtime, source, binding window, used% (of the binding window), resets in, R (`%/day`), current share, new share; the resets/R/new-share columns print `"—"` for a `"none"` row (resets/R also print `"—"` for `rate_limited`, which has no binding window, but its new share is a printed `0`, not `"—"`).
- Exit codes follow `main.ts`'s existing scheme: `0` on success, `2` (`USAGE_ERR`, via `UsageError`) when no `billing.<runtime>.mode: subscription` entries exist at all ("no subscription runtimes configured; set billing.<runtime>.mode: subscription") or for a bad `--set`/`--clear` (unknown runtime, non-numeric or non-positive weight), `1` (`ERROR`) for anything else (store/filesystem failures), matching how `costs` and other commands surface errors through `main`'s existing `catch` block — no new error class is needed; `UsageError`/generic `Error` already route correctly.
- MCP tool `balance_agents` (`src/mcp/tools.ts`, next to `costs`): `inputSchema: z.object({ dry_run: z.boolean().optional(), set: z.record(z.string(), z.number()).optional(), clear: z.array(z.string()).optional() })`, returning the same JSON shape as `--json` (no table string) — mirroring how `costs` returns `{ rows }` via `guarded(() => ...)`.

Rejected: a `--weight` flag separate from `--set`/`--clear` that only *previews* without persisting. Keeping one override vocabulary (`--set`/`--clear`) for both "set it now" and "see what setting it would do" (via `--dry-run --set`, now a supported preview rather than a usage error) avoids two ways to express the same weight.

### `codexHome` is resolved once in `src/config/load.ts`, and optional
`loadConfig(cwd)` already reads nothing from `process.env` today, but it is one of only two places (`src/config/`, `src/runner/`) allowed to. It gains `const codexHome = process.env.CODEX_HOME || (homedir() ? join(homedir(), ".codex") : undefined)` and sets `cfg.codexHome` from the result — a new **optional** `string` field on `Config` (`codexHome?: string`), left `undefined` only in the (effectively theoretical) case neither `CODEX_HOME` nor a home directory is resolvable. `src/budget/sources/codex.ts`'s `capture(store, env, codexHome, now)` takes it as a plain, possibly-`undefined` argument; when it's `undefined`, `capture` returns `null` immediately — "no codex signal" — rather than guessing a path, and never touches `process.env` itself, satisfying acceptance criterion 2.

Making the field optional (rather than always resolving a fallback and making it required) keeps every existing `Config` test fixture — which predates this task and has no `codexHome` — valid with no changes; a fixture that constructs a `Config` by hand simply has `codexHome: undefined`, exactly like a real config loaded in an environment with no codex runtime configured.

Rejected: reading `CODEX_HOME` inside `src/budget/sources/codex.ts` via `process.env`. AGENTS.md restricts `process.env` reads to `src/config/` and `src/runner/`; `src/budget/` is neither, and passing `codexHome` through `Config` keeps the budget module trivially testable with fixture directories.

### `pick.ts` receives budgets through `PickOpts`, filled by the dispatch caller — it never opens the store itself
`pick.ts` has never imported `Store`; it only ever sees the `ModelUsage[]` its caller already queried (`o.usage`). Budgets follow the same shape: `PickOpts` gains an optional `budgets?: { snapshots: Map<string, BudgetSnapshot>; overrides: Map<string, number> }`, and `src/dispatch/launch.ts`'s `dispatch()` — the sole caller of `pick()`, which already has `store` in scope to build `usage: store.modelUsage(...)` — builds it the same way: `budgets: { snapshots: new Map(store.budget.snapshots().map(s => [s.runtime, s])), overrides: store.budget.overrides() }`, passed alongside `usage`. `pick()` forwards `o.budgets` (plus `o.now`, already a `PickOpts` field) into `rotate()`'s 6th argument unchanged.

Rejected: having `pick()` or `rotate()` accept a `Store` and query it directly. `pick.ts`/`rotate.ts` are tested today with plain arrays and fakes, never a `Store`; threading one through would be the first place routing logic needed storage access, breaking the existing test style for every other test in that module and making `rotate()`'s unit tests need a database instead of in-memory fixtures.

## Reuse
- `rotate()`/`pick.ts` (`src/routing/rotate.ts`, `src/routing/pick.ts`): extended, not replaced — the existing `subscriptions()`, `classOf`, 24h `runtimeLoad`/`modelLoad` `sortFn`, and `RATE_LIMIT_COOLDOWN_MS`/`cooled()` logic in `pick.ts` are unchanged (the latter is pulled out as `withinCooldown` so `sustainableRate` can share it, not rewritten); this task only adds a restricted, slot-preserving sub-sort within the already-computed `prepaid` array.
- `wait.ts`'s `record()` (`src/dispatch/wait.ts:101`): the existing once-only guard (`a.tokens === undefined && a.exit_code !== undefined`) and the log text it already reads via `parse(a)` are reused as the attempt-conclusion trigger and input for `BudgetSource.capture`, instead of adding a second log read or a second guard.
- `Store`'s `modelUsage`/`rateLimitedAt` (`src/store/sqlite.ts`): the configured-budget source's rolling-window token sum reuses the existing `modelUsage(since)` query, and `sustainableRate`'s cooldown check reuses `ModelUsage.rateLimitedAt` (already recorded today), rather than adding a parallel usage query or a second rate-limit flag.
- `costTable`'s fixed-width rendering style (`src/costs/table.ts`): the new `src/budget/table.ts` copies its `padEnd`/`padStart` column approach for consistency with `maestro costs`, rather than introducing a different table layout or a dependency to render one.
- `costs` MCP tool and CLI wiring (`src/mcp/tools.ts:373`, `src/cli/main.ts:742`): `balance-agents`/`balance_agents` follow the same `guarded(() => ...)` / `buildCtx(cwd, io.env)` / `--json` pattern, not a new plumbing style.
- `parseTags`-style repeatable flags (`src/cli/args.ts`): `--set`/`--clear` reuse the existing repeatable-flag parsing convention rather than inventing a new one.
- none — a `BudgetSource` has no existing analog to reuse; it is new because nothing in the codebase today reads a runtime's own rate-limit telemetry (only exit-time `error_kind: "rate_limited"` from the final *result* of a *failed* attempt, which is a much coarser signal than the proactive percentages this task needs).

## Interfaces
```ts
// src/budget/source.ts
export type BudgetWindow = { name: string; usedPct: number; resetsAt: number | null };
export type BudgetSnapshot = { runtime: string; windows: BudgetWindow[]; source: "cli" | "configured"; at: number };
export type BudgetSource = {
  runtime: string;
  capture(store: Store, env: Record<string, string>, codexHome: string | undefined, now: number): BudgetSnapshot | null;
};
/** Parses a uniform window name ("5h", "7d", "<n>m") back into hours. */
export function windowHours(name: string): number;

// src/budget/registry.ts
export function budgetSourceFor(runtime: string, billing: unknown): BudgetSource;

// src/budget/effective.ts
export function withinCooldown(usage: ModelUsage[], runtime: string, now: number): boolean;
export function sustainableRate(
  runtime: string, snapshot: BudgetSnapshot | undefined, overrideWeight: number,
  usage: ModelUsage[], now: number,
): { ratePerHour: number; source: "cli" | "configured" | "rate_limited"; binding?: BudgetWindow } | null;

// src/store/store.ts (Store additions)
budget: {
  snapshots(): BudgetSnapshot[];
  setSnapshot(s: BudgetSnapshot): void;
  overrides(): Map<string, number>;
  setOverride(runtime: string, weight: number, at: number): void;
  clearOverride(runtime: string): void;
  recentPicks(runtimes: string[], limit: number): string[];
};

// src/config/schema.ts (BillingSchema addition, local to the existing strictObject)
budget: z.strictObject({ tokens: z.number().positive(), window: z.enum(["5h", "7d"]) }).optional();

// src/config/schema.ts (Config addition — optional, see "codexHome is resolved once...")
codexHome?: string;

// src/routing/pick.ts (PickOpts addition; existing fields unchanged)
budgets?: { snapshots: Map<string, BudgetSnapshot>; overrides: Map<string, number> };

// src/routing/rotate.ts (signature addition; existing params unchanged)
export function rotate(
  cands: { tier: Tier; model: string }[],
  usage: ModelUsage[],
  subs: Set<string>,
  tiers: Tier[],
  label: string,
  budgets?: { snapshots: Map<string, BudgetSnapshot>; overrides: Map<string, number>; now: number },
): Ranking;

// src/budget/balance.ts — the command's pure computation, shared by the CLI and the MCP tool
export type BalanceRow = {
  runtime: string; source: "cli" | "configured" | "rate_limited" | "none";
  /** The binding window only — the one that produced sustainableRate's min. Absent for "none". */
  window?: string; usedPct?: number; resetsAt?: number | null; ratePerDay?: number;
  weight: number; currentShare: number;
  /** null only for source "none" — excluded from the share normalisation because rotate() never budget-ranks it. */
  newShare: number | null;
};
export function balance(
  cfg: Config, store: Store,
  o: { dryRun?: boolean; set?: Record<string, number>; clear?: string[]; now: number },
): { runtimes: BalanceRow[]; excluded: string[] };
```
- `maestro balance-agents [--dry-run] [--json] [--set runtime=weight]... [--clear runtime]...` — exit `0` success, `2` usage error (bad flags, or no subscription runtime configured), `1` other failure.
- MCP `balance_agents({ dry_run?, set?: Record<string, number>, clear?: string[] })` → `{ runtimes: BalanceRow[], excluded: string[] }`.

## Data flow
1. An attempt ends (`wait.ts`'s `waiter().step` → `record(run, a)`). `record` already reads `a.log_path` via `parse(a)`. Still inside the existing once-only guard, it calls `budgetSourceFor(a.runtime, cfg.billing).capture(store, a.env, cfg.codexHome, ctx.now())`. For `claude`, `capture` re-scans the same log text (its own private re-read, so it stays independent of `Parsed`'s shape) for the last `rate_limit_event` line and builds a `BudgetWindow` per `unifiedWindows` entry, named `"5h"`/`"7d"`. For `codex`, `capture` takes the attempt's `session_id` (the `thread_id`, already captured by `codex.parse()`), globs `<codexHome>/sessions/**/rollout-*-<session_id>.jsonl` (or returns `null` immediately if `codexHome` is `undefined`), and scans backward for the last `event_msg` whose `payload.type === "token_count"` and has `payload.rate_limits`, mapping `primary`/`secondary` into `BudgetWindow`s named by duration (`"5h"`, `"7d"`, or `"<n>m"`). A non-null result is written via `store.budget.setSnapshot`.
2. On the next `dispatch()` call, `launch.ts` reads `store.budget.snapshots()`/`overrides()` (the same place it already reads `store.modelUsage(...)` for `usage`) and passes both into `pick()`'s `PickOpts.budgets`. `pick()` forwards `o.budgets` into `rotate()`, which — for the `subs.size > 0` branch — computes `sustainableRate` per candidate via `usage` (no store access inside `rotate()`/`pick()`) and reorders only the budgeted positions within the already-`sortFn`-sorted `prepaid` array, descending by `ratePerHour`, as described above; the `why` string gains the budget clause for any runtime that moved.
3. `maestro balance-agents` (and `balance_agents`) call `budgetSourceFor(...).capture(...)` for every subscription runtime up front (so the printed numbers reflect "now", not just whatever `rotate()` last saw), fold any `--set`/`--clear` into the in-memory overrides used for `sustainableRate`/the share formula, then compute `BalanceRow[]` via the shared `balance()` function; unless `--dry-run`, it also persists the refreshed snapshots and the resolved overrides.
4. `maestro costs`/`costTable` are untouched; `balance-agents` reads attempts for `recentPicks` the same way `costRows` already reads `store.attempts(run.id)` for its own grouping, but through the narrower, purpose-built `recentPicks` query instead of pulling every attempt's full row.

## Failure handling
- **No signal for a runtime:** `capture` returns `null` (not a thrown error) whenever the log/rollout file is missing, unparsable, has no rate-limit record yet, or `codexHome` is `undefined`; the caller simply doesn't call `setSnapshot`, and `sustainableRate` returns `null` for that runtime — today's load-based position in `rotate()`, and `source: "none"`/`newShare: null` in `balance()`, excluded from the share normalisation rather than given a share — never blocking a pick or the command on absent telemetry.
- **Stale snapshot:** a window whose `resetsAt` is a number `<= now` is dropped by `sustainableRate` before computing a rate; a `resetsAt: null` rolling window (`configured`) is never dropped this way. If every window of a snapshot is stale, the whole snapshot is treated as if `capture` had returned `null`, so a runtime can never get stuck "looking" saturated forever because its last capture happened to be read once and never refreshed.
- **Rollout file ambiguity:** if the glob for a codex `session_id` matches more than one file (clock skew, a rolled-over directory), `capture` picks the most recently modified one; if it matches none (e.g. `codexHome` wrong, or the attempt predates this feature), `capture` returns `null` rather than throwing.
- **Rate-limited attempt, any source:** `sustainableRate`'s `withinCooldown` check runs before looking at any snapshot, so a `claude`/`codex`/`configured` runtime whose latest attempt is within `RATE_LIMIT_COOLDOWN_MS` of a `rate_limited` error gets `ratePerHour: 0` regardless of what its own windows say; this expires with the existing cooldown, so it can't permanently zero out a runtime's share.
- **An exhausted (but not stale) window:** a window at `usedPct: 1` (`remaining_w = 0`) drives `rate_w`, and therefore `R` (the `min` over windows), to `0` for that runtime — the same "fully avoid it" outcome a rate limit produces, reached through the ordinary rate formula rather than a special case.
- **`--set`/`--clear` on a non-subscription or unknown runtime:** rejected as a `UsageError` (exit `2`) before any write, so a typo can't silently create an override that then mysteriously affects nothing (non-subscription runtimes are never read for overrides) or everything (an override for a runtime that doesn't exist would be dead weight sitting in the store).
- **No subscription runtimes configured at all:** `balance-agents`/`balance_agents` fail fast with a `UsageError` before touching the store, rather than printing an empty table — acceptance criterion 4 implies a table always has at least one row to be useful.
- **Partial snapshot refresh failure:** `balance-agents` captures runtimes independently; one runtime's `capture` throwing (e.g. an unreadable rollout file due to permissions) is caught per-runtime and surfaces as `source: "none"` for that row with the rest of the table unaffected, rather than aborting the whole command — refreshing is best-effort by nature (criterion 1 already allows `capture` to return `null`).

## Risks
- **Claude's `rate_limit_event` schema is undocumented and may change.** `capture` is defensive (unknown/missing fields degrade to `null` for that window, never throw), but a silent upstream format change would just stop producing snapshots (falling back to load-order ranking) rather than erroring loudly; worth a smoke-test note in `docs/setup.md` pointing at a real `claude -p --output-format stream-json` run to re-verify the shape periodically.
- **Codex rollout file discovery is a filesystem glob keyed by `session_id`, not an API.** If Codex changes its rollout directory layout or filename convention, the glob silently stops matching (degrading to `source: "none"`) rather than failing a build; this is intentionally the same fail-open posture as above, but it means a format change could go unnoticed without someone checking `maestro balance-agents --json` output.
- **`R` compares budget *fractions*, not absolute tokens, so a tiny plan and a huge plan are treated as equally "available" at the same used%.** This is the controller's stated goal (even % spend across subscriptions regardless of plan size), not an oversight, but it's worth saying explicitly in `docs/setup.md`: `balance-agents` deliberately does not know or care how many raw tokens a 1% slice of grok's budget is worth versus a 1% slice of codex's — it only ever reasons in each runtime's own percentage terms.
- **`R` swings sharply in the last few minutes before a real (non-rolling) reset**, since `ttr_w` shrinks toward zero and `rate_w = remaining_w / ttr_w` grows without bound; the `0.25`h floor on `ttr_w` caps this (a window's rate maxes out at `remaining_w / 0.25` = `remaining_w × 4` per hour) but doesn't eliminate the effect — a runtime with any headroom at all in the last 15 minutes before its window resets will dominate `R` over everything else until that window actually resets or a fresher snapshot is captured. This is intentional (the controller's example wants exactly this urgency near a reset) but could look like thrashing in `why`/the table if snapshots refresh often near a reset boundary.
- **A non-positive or near-zero override weight (`--set codex=0.01`) makes `R_eff` negligible rather than exactly zero**, functionally similar to (but distinguishable in the table from) a `rate_limited` row at `0`; `--set`/`--clear` validation already rejects non-positive weights, so this only happens for a very small positive one, and it's the intended way to deprioritize without fully excluding a runtime.
- **`recentPicks`'s fixed window (last 20 attempts) is a judgment call**, not specified by the issue beyond "last N picks ... or equal." If rotation later needs the "current share" figure to be more sensitive (e.g. immediately after a fresh `--set`), 20 may feel sluggish; this is cheap to tune later since it's a single `LIMIT` argument, not a schema choice.
- **The slot-preserving reorder can look surprising in `why`** the first time a subscription runtime goes from "always load-ordered" to "sometimes budget-ranked among its peers" mid-session as its first snapshot lands; the `why` clause spells out which runtimes moved, which should be enough for a human reading `status`/logs to understand why a usually-first runtime suddenly moved relative to another measured one (never relative to a free tier).
