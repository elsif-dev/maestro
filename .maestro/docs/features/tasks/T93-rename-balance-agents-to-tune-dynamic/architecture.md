# Architecture: rename balance-agents to tune and refresh budgets dynamically
**Status:** Approved
**Task:** T93 Rename balance-agents to tune and refresh budgets dynamically (#93)
**PRD:** #93@3313988
**User-visible:** yes — the command, MCP tool, skill, and managed AGENTS.md rule change name; unpinned rotation's `tier_reason` gains a budget basis; a stale or freshly probed subscription budget can change which runtime is picked.

For sign-off: no accounts and no live model calls. Use a scratch worktree whose gitignored `.maestro/config.local.yml` sets `billing.claude.mode`, `billing.codex.mode`, and `billing.grok.mode` to `subscription`, with `billing.grok.budget: { tokens, window: "7d" }` for the fallback row. Point `CODEX_HOME` at a throwaway directory that contains one rollout fixture copied from `test/fixtures/budget/codex.jsonl`, and point a concluded claude attempt's `log_path` at a copy of `test/fixtures/budget/claude.jsonl`. Automated runs inject a fake grok spawn; they must not execute `grok`. The optional manual probe (a logged-in `grok`, `cached_token`) is out of scope for scripted sign-off. Flags: `maestro tune --dry-run --json`, `--set grok=2`, `--clear grok`, and the deprecated `maestro balance-agents` (same stdout, deprecation on stderr). MCP tools `tune` and `balance_agents` on one long-lived `maestro mcp`. Services: none. Reset: `--dry-run` writes neither snapshots nor overrides; `--set`/`--clear` persist only in that scratch `.maestro/maestro.db`, which sign-off deletes between destructive runs. A long-lived server can also write snapshots, so point it at the scratch db. Reach `tier_reason` with an unpinned `dispatch` (no `--tier`, role has no `default_tier`) of two subscription candidates, then `status` JSON and the concluded report, both of which already copy `run.tier_reason`. Reach staleness by inserting a `budget_snapshots` row whose `at` is older than six hours. Reach the configure migration with an AGENTS.md stamp whose `rules=` list still contains `balance-agents`.

## Decisions

### The user-facing names become tune, and the managed rule id renames without looking deleted
`maestro tune` replaces `maestro balance-agents`. The MCP tool is `tune`. The skill directory `plugin/skills/balance-agents/` is removed and replaced by `plugin/skills/tune/SKILL.md` (`name: tune`). The configure rule id becomes `tune` (title `Budget tuning`, `since` stays `0.2.0` because `VERSION` is still `0.2.0`). Its sentence tells the reader to run `/maestro:tune`. `src/budget/balance.ts` is deleted; `src/budget/tune.ts` exports `tune`. `balanceTable` becomes `tuneTable`.

Verified: a managed block is one stamped region. `checkInstructions` treats a stamp id that is not in the newly rendered id list as `removed`, and a rendered id missing from the stamp as `missing`. The configure skill then describes every `removed` id as a rule that no longer applies. A bare rename would say that budget guidance was removed and re-added.

`src/configure/manifest.ts` exports `RULE_RENAMES = { "balance-agents": "tune" }`. `checkInstructions` canonicalises stamp ids through that map before the missing/removed diff. A stamp that lists `balance-agents` therefore does not report `tune` as missing and does not report `balance-agents` as removed. The block is still `outdated`, because the heading, the sentence, the stamp hash, and the `rules=` list differ. Applying `proposed` rewrites the whole managed region, which is the migration. No second report field is added. This repo's own `AGENTS.md` block is updated to that proposed text in the same change.

When the project has no subscription billing, `tune` is not in the rendered id list. The canonical id `tune` is then honestly `removed`.

Rejected: leaving the rule id as `balance-agents` and only changing the sentence. The controller asked for rule id `tune`, and the stamp's id list is what configure diffs.

Rejected: a `renamed` array on the configure report. The proposed-text diff already shows the sentence and the stamp change, and a new field would have to be taught to the skill, the CLI printer, and every JSON consumer for a one-time rename.

### Deprecated aliases keep today's stdout and add a warning beside it
`maestro balance-agents` parses the same flags as `maestro tune` and prints the same stdout, including `--json`. It also writes `balance-agents is deprecated; use maestro tune` to stderr. Exit codes stay `0` / `2` / `1`.

MCP `balance_agents` stays registered with the same input schema. Its description says it is a deprecated alias of `tune`. The result is the `tune` object plus `warning: "balance_agents is deprecated; use tune"`. The `tune` result has no `warning` field.

`maestro tune` writes one stderr line when grok is a configured subscription runtime: `grok: live probe skipped; dispatch and maestro mcp refresh it`. That line is how a CLI user can tell the grok row is the stored snapshot. It is not added to `--json` stdout.

Rejected: putting the deprecation text in CLI JSON stdout. Current `--json` consumers, including the skill tests, compare that object; stderr leaves it unchanged.

Rejected: an MCP description note alone. A caller that already invokes `balance_agents` never reads the description. The server has no separate log channel the tool result is guaranteed to show; the `warning` field is that channel. Stderr is the CLI's.

### A per-process refresher updates snapshots after the pick has already read them
`src/budget/refresh.ts` exports `createBudgetRefresher`. `buildCtx` stores it on optional `Ctx.budgetRefresh`. The MCP server already keeps one `Ctx` for its lifetime (verified in `src/cli/main.ts`), so one in-flight map and one last-attempt map cover every tool call in that process. Tests that build a `Ctx` by hand leave the field unset; `dispatch` and `wait` then build a refresher from the ctx they already have. Adding a required `Ctx` field is avoided because test helpers construct `Ctx` literals.

```ts
export const REFRESH_TTL_MS = 60_000;

export type BudgetRefresher = {
  /** Fire-and-forget. Never throws. The caller does not await it. */
  kick(runtimes: readonly string[], now: number): void;
  /** Used by tune. `grok: "skip"` does not spawn. dispatch and wait call kick, not refresh. */
  refresh(runtimes: readonly string[], now: number, o?: { grok?: "probe" | "skip"; persist?: boolean }): Promise<void>;
};
```

`dispatch` copies `store.budget.snapshots()` into the map it passes to `pick`, then calls `kick` on every subscription runtime (`subscriptions(cfg.billing)`). `pick` therefore cannot observe the refresh it just started. When an attempt concludes, `wait`'s `record` calls `budgetRefresh.kick([runtime], now)` for that one subscription runtime and does nothing else with the budget. It does not call `refresh` and it does not await a probe. `kick` is synchronous: it returns `void` after scheduling each due runtime's promise. `record` therefore stays the synchronous function it is today, and `ended` keeps calling it without `await`. `maestro wait` and the MCP `wait` tool gain no probe latency. A second kick for a runtime that is already in the in-flight map joins that promise and does not start another capture. When the promise settles, success or failure, the refresher records `now` in a process-local last-attempt map.

In a one-shot `maestro wait` the process is about to exit, so that kick may die with it and write nothing. That is acceptable. The long-lived MCP server stays up after the `wait` tool returns, so the same kick finishes there. File captures usually finish during the rest of conclusion because they are local reads; the grok probe is not required to.

A runtime is due when it is not in flight, the last attempt in this process is missing or older than `REFRESH_TTL_MS`, and the stored snapshot is missing or `now - snapshot.at >= REFRESH_TTL_MS`. The last-attempt map is what stops a failed grok probe, or a claude log whose `at` stays at the attempt's end, from being retried on every pick inside one process. `snapshot.at` within the TTL is the cross-process hint: a grok probe that just succeeded in another process sets `at` to now, so this process skips. There is no new table and no migration. Verified: `budget_snapshots` already stores `runtime`, `windows`, `source`, `at`, and its check allows `cli` and `configured`.

The production `SpawnLines` unrefs the child and also unrefs `stdin` and `stdout`, or destroys those streams. `child.unref()` alone leaves the pipes referenced, and those pipes hold the event loop open until the probe ends, which would pin a one-shot CLI for up to 15s. stderr stays ignored. The CLI path sets `process.exitCode` and returns (verified in `src/cli/bin.ts`); the prompt exit comes from no referenced handle keeping the loop alive, and the process does not kill the child on its way out. Verified: the real `grok agent --no-leader stdio` is a one-shot process that exits on its own when its stdin reaches EOF, in about 3s, and a child's stdin pipe sees EOF when its parent's end closes on exit — whether that exit is natural (no referenced handles left) or a hard `process.exit()`. So an orphaned grok still exits itself within seconds either way; it may finish its exchange in that window, but it cannot write a snapshot because its parent is already gone. The long-lived MCP server's stdin stays referenced, so the same kick finishes there and does write a snapshot. File captures for claude, codex, and configured are the same kick; they are local reads and usually finish during dispatch's later awaits. If a one-shot process exits first, the next process reads the logs again. Acceptance: a one-shot CLI `dispatch` with a fake probe that never completes exits with at most about 1s added; the fake probe itself exits when its stdin sees EOF.

Rejected: killing any still-running child from a `beforeExit` handler. That kill raced the child's own startup — a child spawned just before the process drained could be killed before it had opened its ACP session — which made the S6 acceptance test flaky. Letting stdin EOF end the child instead needs no handler and no race: the pipe closes exactly when the parent's event loop would otherwise have drained or exited.

`tune` is the shared computation, now async:

```ts
export async function tune(
  cfg: Config, store: Store, refresh: BudgetRefresher,
  o: { dryRun?: boolean; set?: Record<string, number>; clear?: string[]; now: number; grok?: "probe" | "skip" },
): Promise<{ runtimes: TuneRow[]; excluded: string[] }>;
```

- CLI `maestro tune` calls `refresh(..., { grok: "skip", persist: !dryRun })`. It does not spawn grok. A stored grok snapshot is shown as-is (staleness may then exclude it). With no stored snapshot, the row uses `configured("grok", billing)` when that budget exists.
- MCP `tune` calls `refresh(..., { grok: "probe", persist: !dryRun })` and awaits it. The probe is skipped when the snapshot or the last attempt is inside the TTL, so a server that just dispatched is not probed twice. The hard cap is the grok timeout below.
- `--dry-run` still computes from freshly captured values and still applies `--set`/`--clear` to that computation. It does not call `setSnapshot`, `setOverride`, or `clearOverride`.

Rejected: a timer inside a daemon. Dispatch and the MCP server are the processes that already live; a new daemon would have nothing else to host it. T65 rejected a poller for that reason, and this refresher is the smallest thing that gives the long-lived server a TTL without adding one.

Rejected: awaiting the refresh inside `dispatch` before `pick`, or inside `record` when an attempt concludes. The pick reads the snapshots it already has, and `maestro wait` must not grow a probe delay. A one-shot waiter may exit before the kick writes.

Rejected: persisting the last-attempt time in a new column. Append-only migrations would allow it, and it would calm a cross-process retry storm while grok is down, but the MCP server is the process that retries, and its memory map already applies the TTL. A column that made a failed probe look like fresh usage would be worse.

### `capture` is async, and `at` is the time the figure was observed
`BudgetSource.capture` returns `Promise<BudgetSnapshot | null>`. Claude, codex, and configured stay synchronous internally and resolve that promise. Grok awaits the probe inside the refresher's own promise. `tune` awaits `refresh` and catches per runtime. `record` does not call `capture`. It only calls synchronous `kick`, so it stays synchronous and needs no new `try`. The refresher swallows each runtime.

`at` is no longer "when `capture` happened to run". Verified today: `claude.ts` and `codex.ts` both store the `now` argument, so a later re-read of an old log looks new. After this change:

- Claude: the fixture `rate_limit_event` lines have no timestamp. `at` is that attempt's `ended_at`. A re-read keeps that value.
- Codex: the matched rollout line has a `timestamp` string (verified on `test/fixtures/budget/codex.jsonl`). `at` is `Date.parse` of that field. An unparseable or missing timestamp uses the attempt's `ended_at`.
- Configured and grok: `at` is `now`, because the figure was just computed or just returned by the probe.

`capture` still walks `concludedAttempts` newest first and keeps the first parseable signal. The attempt that supplied the windows also supplies `ended_at`.

Rejected: leaving `at` as capture time and adding a second `observedAt` field. `sustainableRate` and the store already have one clock, `at`. A second field would need a migration and two interpretations of freshness.

Rejected: stamping claude with `now` because its log line has no clock. That is the bug this task is closing: re-reading a week-old log would keep the runtime looking fresh.

### A snapshot older than six hours drops out of the R reorder
`src/budget/effective.ts` exports `STALE_MAX_AGE_MS = 6 * 60 * 60 * 1000`. `sustainableRate` keeps its current order of checks, with one insertion. A runtime inside the rate-limit cooldown still returns `{ ratePerHour: 0, source: "rate_limited" }` immediately, including when the snapshot is old. Otherwise, a snapshot whose `at` is older than `STALE_MAX_AGE_MS` returns `null`. Windows whose `resetsAt` is a number `<= now` are still dropped, and a snapshot whose every window was dropped still returns `null`. A `resetsAt: null` rolling window is still never dropped for reset. `null` means the same thing it means today for the reorder: that candidate is not budgeted, so it keeps the load-order slot, exactly as `source: "none"` does.

`tune` uses that result for the row. A stale snapshot is `source: "stale"`, keeps the binding window's name, `usedPct`, and `resetsAt` so the table shows what aged out, and has `newShare: null` so it is excluded from the share normalisation. The table footnote already printed for `none` also covers `stale`. A young snapshot with every window past reset stays `source: "none"`; `why` distinguishes it (below). The JSON union gains `"stale"` next to `"cli" | "configured" | "rate_limited" | "none"`.

When a capture returns null, `tune` keeps the stored snapshot in the row and lets staleness or window reset exclude it. It does not delete the in-memory copy the way `balance` does today. Dispatch already rotates on the stored row; the table should describe that same row. A vanished claude log therefore remains visible until the six-hour mark, which is the staleness rule, and then drops out of R.

Rejected: treating `at` older than the TTL (60s) as unusable. The TTL limits how often a probe runs. Six hours is how long a concluded attempt's figure may still move a pick. A one-minute TTL would freeze subscription runtimes out of R whenever the refresher had not just run.

Rejected: deleting `budget_snapshots` when a re-read finds nothing. Dispatch would then diverge from the last good figure immediately, and a grok blip would erase a reading that is still inside six hours.

### `why` names every subscription candidate's budget basis, and status already shows it
The clause is appended inside `rotate`, for every result that was given `budgets` and that contains at least one non-free subscription candidate. It is appended whether or not the reorder moved anyone, including the single-candidate early return and the equal-rate case. Verified: today's clause is only `; budget: <runtime> <rate>/h (<window>)` and only for runtimes whose slot changed, and only when at least two candidates were measured. `test/routing/rotate.test.ts` asserts the equal-rate case has no `budget:` text; that assertion changes.

The text is one short suffix, subscription runtimes in their order of first appearance in the post-reorder prepaid list, each runtime once:

`; budget R: grok 96.0%/day (7d, 3m old), claude stale (7h), codex no data`

- Measured: `<runtime> <R>%/day (<binding window>, <age> old)`. `R` is `ratePerHour * 24 * 100`, one decimal, after the override weight. The age is `now - snapshot.at`.
- Rate-limited: `<runtime> rate-limited`.
- Older than six hours: `<runtime> stale (<age>)`.
- Young, but every window is past `resetsAt`: `<runtime> reset`.
- No snapshot: `<runtime> no data`.

Age labels: seconds under 60 (`12s`), minutes under 60 (`3m`), hours under 48 (`7h`), otherwise days (`2d`). A just-probed grok reads `0s old`.

Free tiers are not listed. API-class candidates are not listed. A runtime removed by the review preference before `rotate` is not listed, because it is not a candidate. Two models of one runtime produce one entry.

Pinned picks and role defaults do not get the clause. Verified: `pick` returns before `rotate` when `o.requested` or `role.default_tier` is set, with `why` of `requested` or `role default`. Those picks do not consult budgets. `rotate` calls that omit the `budgets` argument also omit the clause, which keeps the existing load-only tests stable.

Verified: `dispatch` stores `place.why` on `run.tier_reason`. `buildReport` copies `run.tier_reason` into the report, and `status` returns that report minus `result`. No status or report code change is required. `pick` already appends the cooldown, skip, review, and missing notes after `ranking.why`, so the stored string carries the budget basis and those notes together.

Rejected: keeping the old "only runtimes that moved" clause and adding this one beside it. Two budget suffixes describe one reorder. The new suffix replaces the old one.

Rejected: adding the suffix in `pick` for `--tier` and `default_tier`. The basis would describe a comparison the pick did not make.

### Grok's figure comes from a short ACP probe behind an injected spawn
`src/budget/sources/grok.ts` is the grok `BudgetSource`. `budgetSourceFor("grok", billing, deps?)` returns it. Other runtimes are unchanged: claude, codex, then `configured`. The registry no longer treats grok as configured-only. Verified: `grok.command` puts the literal string `grok` in `argv[0]` and does not search `PATH`; the runner spawns that argv with the attempt env. The probe uses the same literal. `src/budget/` does not read `process.env`. The caller passes `env` (from `ctx.env`, which `buildCtx` already received as an argument) and `binary` (default `"grok"`).

```ts
export type SpawnLines = (argv: string[], env: Record<string, string>) => {
  send(line: string): void;
  lines: AsyncIterable<string>;
  kill(): void;
  unref(): void;
};

export const GROK_PROBE_TIMEOUT_MS = 15_000;
export const GROK_ARGV_TAIL = ["agent", "--no-leader", "stdio"] as const;
```

The production spawn uses `node:child_process` `spawn`, stderr ignored, stdout split on newlines. `unref()` unrefs the child and its `stdin` and `stdout` (or destroys those streams). Unref of the `ChildProcess` alone does not drop the pipe handles. Tests pass a fake `SpawnLines` and never exec. The argv is `[binary, "agent", "--no-leader", "stdio"]`. The exchange is newline-delimited JSON-RPC, one outstanding id at a time:

1. `{"id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}`
2. `{"id":2,"method":"authenticate","params":{"methodId":"cached_token"}}`
3. `{"id":3,"method":"_x.ai/billing","params":{}}`

A line that is not JSON is ignored. A line whose `id` is not the outstanding request is ignored. That covers unsolicited `_x.ai/...` notifications and the extra billing result with a different id in the probe transcript. The method without the underscore returns JSON-RPC `-32601` and is not sent. Initialize and authenticate succeed on any `result` without `error`. Their bodies are not stored, logged, or copied into the snapshot. The authenticate result in the real transcript contains an email and a team id; the committed fixture removes both.

The billing `result.config` fields used are `creditUsagePercent`, `currentPeriod.type`, `currentPeriod.start`, `currentPeriod.end`, and `billingPeriodEnd`. `usedPct = clamp(creditUsagePercent / 100, 0, 1)` (the verified sample is `48.0`, so the stored fraction is `0.48`). `resetsAt = Date.parse(currentPeriod.end ?? billingPeriodEnd)`. `source` is `"cli"`. `at` is `now`. `onDemandCap`, `onDemandUsed`, `prepaidBalance`, and `subscription_tier` are ignored.

Window name from `currentPeriod.type`: `USAGE_PERIOD_TYPE_WEEKLY` → `7d`, `USAGE_PERIOD_TYPE_DAILY` → `1d`, `USAGE_PERIOD_TYPE_MONTHLY` → `30d`. Any other type derives hours from `start` and `end` (`(end - start) / 3_600_000`) and names it with the existing grammar: days when the span is at least 48h (`Nd`), else hours (`Nh`), else minutes (`Nm`). `30d` is a label. Grok always sets a numeric `resetsAt`, and `sustainableRate` uses that instant for the rate, so the monthly label does not change R. If the type is unknown and the span cannot be parsed, or the chosen end does not parse, the probe fails.

The whole exchange has one 15s timer. On success, timeout, or spawn error the child is killed. Timeout, a matching `error`, a missing percent, or an unparseable end falls through to `configured("grok", billing)`. When that also returns null, grok `capture` returns null and the refresher leaves any previous snapshot in the store.

The plan copies a redacted transcript to `test/fixtures/budget/grok-billing.jsonl`. Source file, if it is still present: the scratchpad `grok-billing-probe.jsonl` named in the task notes. Redact the `email` and `team_id` values. Trim the initialize payload if it is huge; keep at least one `_x.ai/...` notification and one non-matching id between the authenticate result and the id 3 billing result so the ignore rule is locked. If that scratchpad file is gone, a minimal fixture with those three responses plus one notification is enough. The fixture is not added by this document.

Rejected: reading `creditUsagePercent` off the grok worker log the way claude reads `rate_limit_event`. Verified: `grok.parse` records tokens and session id only. There is no budget line in that stream. The ACP method is the figure that was actually probed.

Rejected: resolving the binary with a `PATH` walk inside `src/budget/`. The runtime adapter does not do that, and a walk would be a second place that knows how `grok` is found. `spawn(argv[0], …, { env })` is the lookup.

Rejected: a synchronous `execFile` of a one-shot billing flag. The verified interface is a stdio session that interleaves notifications, which a single buffered exec cannot filter by id, and `capture` has to be async for that session anyway.

### Class order, review preference, cooldown, model fallback, and weights stay
The prepaid/API split, the load-order pass, and the slot-preserving reorder of budgeted candidates stay as T65 specified them. A stale or missing snapshot makes `sustainableRate` return null, so that candidate is simply not in the budgeted index set. Free tiers stay in the slots load order gave them. API tiers stay last. `reviews:` still removes the reviewed runtime before `rotate` when another runtime is usable. The rate-limit cooldown still forces `R = 0` and still pushes cooled candidates behind uncooled ones in `pick`. Model-unavailable and context skips stay in `settle` / `after`. `--set` and `--clear` still multiply `R` by a positive finite weight and still persist in `budget_overrides` unless `--dry-run`.

Rejected: letting a fresh grok probe jump a free tier or an unmeasured runtime. That is the starvation T65's slot-preserving reorder was written to prevent, and a faster probe does not change it.

## Reuse
- T65's budget model: `BudgetWindow`, `BudgetSnapshot`, `sustainableRate`, `windowHours`, `budget_snapshots`, `budget_overrides`, `recentPicks`, the slot-preserving reorder, and the table columns. This task changes freshness, the `why` suffix, the grok source, and names. It does not reopen the rate formula.
- `configured()` as the grok fallback and as the source for every runtime other than claude, codex, and grok.
- `subscriptions()` for the set of runtimes the refresher kicks.
- `Ctx` kept by `buildCtx` for the MCP server lifetime, as the owner of the in-flight map.
- `run.tier_reason` → report → `status`, already wired. The new words ride that field.
- Configure's existing outdated-block rewrite (`proposed` replaces the stamped region). The rename map is the only new configure machinery.
- CLI flag parsing for `--dry-run`, `--json`, `--set`, and `--clear`, shared by `tune` and `balance-agents` rather than reimplemented.
- none for the ACP client — nothing in the repo speaks grok's stdio JSON-RPC today. `grok.command` only builds a worker argv.

## Interfaces
```ts
// src/budget/source.ts
export type BudgetSource = {
  runtime: string;
  capture(
    store: Store,
    env: Record<string, string>,
    codexHome: string | undefined,
    now: number,
  ): Promise<BudgetSnapshot | null>;
};

// src/budget/registry.ts
export function budgetSourceFor(
  runtime: string,
  billing: unknown,
  deps?: { spawn?: SpawnLines; binary?: string },
): BudgetSource;

// src/budget/effective.ts
export const STALE_MAX_AGE_MS: number; // 6h
export function ageLabel(ms: number): string; // "12s" | "3m" | "7h" | "2d"
// sustainableRate: unchanged signature. Returns null when the snapshot's at is older than STALE_MAX_AGE_MS,
// after the cooldown check and before the per-window reset filter.

// src/budget/refresh.ts — BudgetRefresher as in the refresher decision.

// src/budget/sources/grok.ts — SpawnLines, GROK_PROBE_TIMEOUT_MS, GROK_ARGV_TAIL as above.
export function grokWindowName(type: string | undefined, start: string | undefined, end: string | undefined): string | null;
export async function readGrokBilling(o: {
  binary: string; env: Record<string, string>; spawn: SpawnLines; timeoutMs: number;
}): Promise<{ name: string; usedPct: number; resetsAt: number } | null>;

// src/budget/tune.ts
export type TuneRow = {
  runtime: string;
  source: "cli" | "configured" | "rate_limited" | "stale" | "none";
  window?: string; usedPct?: number; resetsAt?: number | null; ratePerDay?: number;
  weight: number; currentShare: number; newShare: number | null;
};
export async function tune(cfg: Config, store: Store, refresh: BudgetRefresher, o: {
  dryRun?: boolean; set?: Record<string, number>; clear?: string[]; now: number; grok?: "probe" | "skip";
}): Promise<{ runtimes: TuneRow[]; excluded: string[] }>;

// src/dispatch/launch.ts
export type Ctx = { /* existing fields */ budgetRefresh?: BudgetRefresher };

// CLI
// maestro tune [--dry-run] [--json] [--set runtime=weight]... [--clear runtime]...
// maestro balance-agents [same flags]   # stderr deprecation, same stdout

// MCP
// tune({ dry_run?, set?, clear? }) → { runtimes: TuneRow[], excluded: string[] }
// balance_agents(same) → that object & { warning: "balance_agents is deprecated; use tune" }
```

Invariants: `pick` observes the snapshot map copied before `kick`. `record` does not await a probe. A snapshot with `at` older than six hours never changes budgeted order. `src/budget/` does not read `process.env`. No migration is added. Authenticate bodies are not written to the store or the log. The grok child is killed on success, on the 15s timer, and on spawn error. In a one-shot process the child is not killed explicitly: the production spawn unrefs the child and its stdio so the loop can drain or `process.exit()` can return promptly, and the child then exits on its own within seconds when its stdin sees EOF.

Files the implementation touches:

- `src/budget/tune.ts` (new, replaces `balance.ts`), `src/budget/table.ts`, `src/budget/source.ts`, `src/budget/effective.ts`, `src/budget/registry.ts`, `src/budget/refresh.ts` (new), `src/budget/sources/grok.ts` (new), `src/budget/sources/claude.ts`, `src/budget/sources/codex.ts`
- `src/routing/rotate.ts`, `src/dispatch/launch.ts`, `src/dispatch/wait.ts`, `src/cli/context.ts` (sets `budgetRefresh`), `src/cli/args.ts`, `src/cli/main.ts`, `src/mcp/tools.ts`
- `src/configure/manifest.ts`, `src/configure/check.ts`
- `plugin/skills/tune/SKILL.md` (new), delete `plugin/skills/balance-agents/`
- `docs/setup.md` section "Balancing subscription runtimes by budget" (command name, grok probe, staleness, the `why` suffix; grok is no longer "configured budget only")
- `AGENTS.md` managed block, regenerated from the new rule
- `test/fixtures/budget/grok-billing.jsonl` (redacted copy, in the plan)
- Tests listed under each decision's seam: `test/budget/sources.test.ts`, `test/budget/effective.test.ts`, `test/budget/table.test.ts`, `test/budget/grok.test.ts` (new), `test/budget/refresh.test.ts` (new), `test/routing/rotate.test.ts`, `test/cli/cli.test.ts`, `test/cli/mcp.test.ts`, `test/mcp/server.test.ts`, `test/skills.test.ts`, `test/configure/check.test.ts`, plus one dispatch assertion that `run.tier_reason` contains `budget R:`
- `scripts/qa-balance-agents.ts` so the printed command is `tune`

Test seams:

- Rename and aliases: `maestro tune --json` and `maestro balance-agents --json` produce equal stdout; only the alias writes the deprecation line. MCP `balance_agents` equals `tune` plus `warning`. The tool-name lists include both. `plugin/skills/tune/SKILL.md` frontmatter `name: tune` and body call `tune`, not `balance_agents`.
- Configure: a stamp containing `balance-agents` is `outdated`, `missing` does not include `tune`, `removed` does not include `balance-agents`, and `proposed` contains `/maestro:tune` and `rules=` containing `tune`. A project with no subscription mode does not render `tune`.
- Refresher: two overlapping kicks spawn once; a failure records a last-attempt time and the next kick inside the TTL does not spawn; a thrown capture leaves the other runtime's snapshot intact; `kick` returns before a deferred fake spawn resolves, and the map `pick` received does not contain the late snapshot. `record` calls `kick([runtime], now)` and stays synchronous. A one-shot CLI `dispatch` with a fake probe that never completes exits with at most about 1s added. The fake's `unref` is asserted to cover the child and its stdin and stdout.
- `at` and staleness: a claude capture called an hour after `ended_at` stores `ended_at`; a codex capture stores the line's `timestamp`; `sustainableRate` returns null when `at` is older than six hours and still returns null when a young window's `resetsAt` has passed; a cooldown still returns `rate_limited` on a stale snapshot.
- `why`: the equal-rate fixture includes `budget R:`; a stale runtime renders `stale (7h)`; a missing runtime renders `no data`; a `--tier` pick's `why` has no `budget R:`. A seeded dispatch stores that clause on `tier_reason`, and `status` returns it.
- Grok: the fake spawn records argv `[binary, "agent", "--no-leader", "stdio"]` and the three request lines; fixture notifications and a foreign id are ignored; `48.0` becomes `usedPct` `0.48`, window `7d`, `resetsAt` parsed from `currentPeriod.end`; a timeout calls `kill`; a failed probe with `billing.grok.budget` set returns `source: "configured"`; a failed probe without that budget returns null and does not clear a previous row. CLI `tune` does not call the fake spawn.

## Data flow
1. An attempt ends. `wait`'s `ended` calls synchronous `record`. For a subscription runtime, `record` calls `budgetRefresh.kick([runtime], now)` and returns. The report is not held for a probe. The kick re-reads claude and codex, or starts the grok probe, on the refresher's promise. `setSnapshot` happens when that promise settles, if the process is still alive. A one-shot `maestro wait` may exit first and drop the kick. The MCP server stays up, so its kick finishes. A failure stays inside the refresher.
2. A later `dispatch` reads `store.budget.snapshots()` and `overrides()` synchronously, passes that copied map to `pick` → `rotate`, and then `kick`s every subscription runtime. `rotate` reorders only fresh, measured, non-free subscription slots by descending `R` and appends `; budget R: …`. `dispatch` stores that string as `tier_reason`. A file capture may `setSnapshot` before `kick` returns; a grok probe awaits, so its write happens on a later turn. Either way the write is outside `store.tx`: that callback is synchronous and does not await, and `kick` is not called from inside it. The map `pick` already holds does not see the write.
3. `status` and the concluded report return `tier_reason` unchanged. `maestro tune` / MCP `tune` refresh as the CLI-or-MCP rule above, fold `--set`/`--clear` into the in-memory weights, and print `tuneTable` or `{ runtimes, excluded }`.
4. The first unpinned pick after a cold start still uses whatever is already stored. The kick fills the store for the next pick. That one-pick lag is the cost of not awaiting.

## Failure handling
- **Grok timeout, spawn error, `-32601`, or a billing body missing a percent or a parseable end:** kill the child, then `configured("grok", billing)`. If that is null, leave the previous snapshot untouched. The pick that already started is unaffected.
- **Process exit during a kick:** with the child and its stdio unref'd, the loop can drain, or `process.exit()` can return, without the parent killing the child. Either way the parent's end of the child's stdin pipe closes on exit, so the orphaned grok sees EOF and exits itself within seconds; it writes no snapshot because its parent is already gone. A one-shot `maestro wait` may drop its kick the same way. The next kick comes from a later dispatch or from a conclusion inside the long-lived MCP server.
- **One runtime throws:** the refresher catches per runtime. Other runtimes still write. `record` only calls `kick`, which does not throw, so a probe cannot fail an attempt conclusion.
- **Stale or reset:** `sustainableRate` returns null, the candidate keeps its load-order slot, and `why` says `stale` or `reset`.
- **No subscription runtimes:** `tune` still throws `UsageError` before any capture, exit `2`.
- **Bad `--set` / `--clear`:** still `UsageError` before any write.
- **Authenticate payload:** not persisted. A crash mid-probe writes no partial snapshot; `setSnapshot` runs only after a full `BudgetSnapshot` is built.
- **CLI skip:** `maestro tune` never starts the probe. The stderr line says so. A missing stored snapshot uses the configured budget or `source: "none"`.
- **Two processes probe at once:** there is no cross-process lock. Both may spawn, and the later `setSnapshot` wins. Acceptable: the figures are the same reading, and a success sets `at` so the following minute is quiet.

## Risks
- **One-shot `maestro dispatch --detach` and one-shot `maestro wait` usually do not publish a grok snapshot.** The kick is not awaited, and the process does not wait for or kill the child before exiting. The long-lived MCP server is the path that finishes the probe, including a kick started by the MCP `wait` tool after that tool has already returned. A loop of one-shot dispatches while grok is failing can start a probe per process, because a failure does not move `snapshot.at`. The orphaned child from each process exits on its own, within a few seconds of its parent's stdin pipe closing, whether that parent exited naturally or via `process.exit()`. The long-lived server does not loop; its last-attempt map holds the TTL.
- **An orphaned grok process may still be exchanging ACP messages for a few seconds after its parent exits.** It cannot write a snapshot in that window because its parent, and the store connection, are already gone. Prompt return of a one-shot CLI depends on unref'ing the pipes so the loop can drain (or `process.exit()` can return) without waiting on the child, not on killing it. The acceptance check is a one-shot dispatch that exits within about 1s while a fake probe is still pending; the fake probe itself exits only when its stdin sees EOF.
- **Claude freshness is the attempt's end, not a provider clock.** A long attempt whose rate-limit line was emitted at the start is dated at `ended_at`, which is later than the line. That overstates freshness by the length of the attempt, then the six-hour cap still applies. Codex uses the line timestamp when it parses.
- **`creditUsagePercent` is treated as a percent in the verified `48.0` shape, always divided by 100.** A future body that sent a fraction would store a hundredth of the truth and look almost unused. The fixture locks `48.0` → `0.48`. On-demand and prepaid balances are not part of `R`; an account that is blocked on a zero on-demand cap while the percent is low would still look available.
- **`USAGE_PERIOD_TYPE_MONTHLY` is labelled `30d`.** The rate uses `resetsAt`, so the label is display-only. An unknown period type with a parseable span uses a rounded `Nh`/`Nd`/`Nm` name under the same rule.
- **The six-hour constant and the 60s TTL are proposals.** They are named constants so a later change does not hunt through call sites. Six hours is long enough that a laptop asleep through the workday still prefers load order to a stale percent, and short enough that a Friday capture does not steer Monday.
- **The table's new `stale` source** is a JSON value older clients have not seen. It is additive. `newShare` stays null, matching `none`, so a client that only sums shares still sums the measured rows.
- **Grok's billing method is private.** The verified call is `_x.ai/billing` on `grok agent --no-leader stdio` after `cached_token` auth. A grok upgrade can rename it. Failure already falls back to the configured budget and then to the previous snapshot, so rotation degrades to load order rather than throwing. Re-check the fixture when the grok major version changes.
- **The probe spends a process and a network round trip, not tokens.** Unit tests must keep using the fake spawn. A sign-off that points `binary` at a real `grok` will take a few seconds and will read `~/.grok/auth.json` through `HOME` in the passed env.
