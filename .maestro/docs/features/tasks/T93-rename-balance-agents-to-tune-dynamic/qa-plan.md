# QA Plan: T93 rename balance-agents to tune and refresh budgets dynamically
**Status:** Approved
**Task:** T93 Rename balance-agents to tune and refresh budgets dynamically (#93)
**PRD:** .maestro/docs/features/tasks/T93-rename-balance-agents-to-tune-dynamic/architecture.md@4e185600d28cfbb4d81ae146a9cc86d2238551fa

## Scenarios

| Id | Scenario | Source | Mode | User-facing | Test |
|---|---|---|---|---|---|
| S1 | `maestro tune` and MCP `tune` expose the new name; the CLI and MCP deprecated aliases preserve the tune result/stdout while adding their required stderr deprecation line or `warning`; tool registration includes both names | AC1 | automated | n | `test/cli/cli.test.ts` — tune and balance-agents CLI parity and stderr warning; `test/cli/mcp.test.ts` and `test/mcp/server.test.ts` — tool names and balance_agents warning/result parity |
| S2 | The `/maestro:tune` skill is the sole skill directory, has `name: tune`, and invokes tune; the `tune` configure rule emits `/maestro:tune`, and the AGENTS.md managed block is regenerated with `rules=tune` | AC1 | automated | n | `test/skills.test.ts` — tune skill frontmatter/body and old skill absent; `test/configure/check.test.ts` — proposed renamed managed block |
| S3 | `RULE_RENAMES` canonicalizes an old `balance-agents` stamp: the block is outdated, but `tune` is not missing and `balance-agents` is not removed; proposed output contains the tune rule. A project without subscription billing does not render tune | AC1 | automated | n | `test/configure/check.test.ts` — rename canonicalization, proposed block, and no-subscription case |
| S4 | Refresher TTL uses a per-runtime last-attempt time, deduplicates overlapping kicks, skips fresh snapshots, records failed attempts, and isolates a throwing source so another runtime still refreshes | AC2 | automated | n | `test/budget/refresh.test.ts` — TTL, overlapping kicks, failed-attempt cooldown, and per-runtime failure isolation |
| S5 | A kick returns before a deferred probe resolves; dispatch passes pick its pre-kick snapshot map, while a later pick can see the refreshed snapshot; attempt `record` synchronously kicks only the concluded subscription runtime | AC2 | automated | n | `test/budget/refresh.test.ts` — deferred kick and map visibility; `test/dispatch/launch-wait.test.ts` — record calls kick synchronously |
| S6 | A one-shot CLI dispatch exits promptly with a pending fake grok probe, and the probe child plus stdin/stdout are unref'd so the pipes do not keep the process alive | AC2 | automated | n | `test/cli/cli.test.ts` — pending fake probe dispatch exit bound and unref assertions |
| S7 | Claude snapshot `at` is the supplying attempt's `ended_at` even when reread later; Codex uses the matched rollout timestamp or falls back to `ended_at`; configured and grok snapshots use observation time | AC2 | automated | n | `test/budget/sources.test.ts` — claude, codex, configured observation-time cases; `test/budget/grok.test.ts` — grok observation time |
| S8 | A snapshot older than six hours is excluded from sustainable R; a young snapshot whose windows have reset is also excluded; cooldown takes precedence over staleness and returns rate-limited | AC2 | automated | n | `test/budget/effective.test.ts` — stale snapshot, reset windows, and stale cooldown precedence |
| S9 | Rotation appends `budget R:` for equal-rate and other subscription candidates, with the expected measured/age, rate-limited, stale, reset, and no-data descriptions; free/API ordering, reviews other-runtime preference, stable slot constraints, cooldown order, model fallback, and weight overrides remain intact | AC2 | automated | n | `test/routing/rotate.test.ts` — budget suffix states, equal-rate case, free/API order, reviews preference, slot preservation, cooldown, stable ties, and weighted rate; `test/dispatch/launch-wait.test.ts` — model-unavailable/context fallback |
| S10 | Unpinned dispatch stores the budget suffix in `tier_reason`, and status and concluded report preserve it; `--tier` and role `default_tier` picks omit the suffix | AC2 | automated | n | `test/dispatch/launch-wait.test.ts` — tier_reason on dispatch/report/status and pinned/default tier omission |
| S11 | CLI tune does not spawn grok; grok source launches the expected argv, sends initialize/authenticate/`_x.ai/billing`, ignores notifications and foreign ids, maps 48.0 to 0.48, derives the 7d window and reset, kills on timeout, and falls back to configured budget or null without clearing the previous row | AC3 | automated | n | `test/budget/grok.test.ts` — fake spawn protocol, parsing, timeout and fallback; `test/cli/cli.test.ts` — CLI tune uses skip-probe mode |
| S12 | MCP tune probes grok when due, while the CLI displays the stored/configured grok row and emits the live-probe-skipped note; dry-run computes overrides without writing, and --set/--clear persist only when not dry-run | AC2 | automated | n | `test/cli/cli.test.ts` — tune table, grok note, dry-run, --set/--clear persistence; `test/mcp/server.test.ts` — MCP tune probe mode and result |
| S13 | `docs/setup.md` describes `maestro tune`, the grok live probe and configured fallback, snapshot staleness, and the `budget R:` why suffix | AC1 | automated | n | `test/skills.test.ts` — setup documentation content assertion |
| S14 | Full suite passes using fixture logs, temporary stores/configs, fake clocks and fake grok spawn; no test starts a real grok or model CLI | AC4 | automated | n | `npm run test:quiet` — full suite; source cases in `test/budget/grok.test.ts` must use injected fake spawn |
| S15 | Run tune dry-run and deprecated balance-agents alias in isolated sign-off setup; judge the table's runtime/source, binding-window usage/reset, shares, and alias-equivalent output with deprecation on stderr | AC1 | manual | y | Manual CLI review — use the sign-off steps below |

## Sign-off readiness

| Scenario | URL | Steps | Login | Data |
|---|---|---|---|---|
| S15 | n/a (CLI) | Run the setup command below. In the printed scratch worktree, run `maestro tune --dry-run --json` and `maestro balance-agents --dry-run --json`; confirm JSON stdout matches, then run `maestro tune --dry-run` and judge the displayed rows, source, binding-window usage/reset, current share, and proposed share. Confirm the alias prints its deprecation note on stderr. | none | Scratch `.maestro/config.local.yml`, Codex rollout fixture, concluded Claude fixture, and configured Grok fallback budget |

### Seed data and fixtures

Use `test/fixtures/budget/codex.jsonl` copied under a throwaway `CODEX_HOME`, and `test/fixtures/budget/claude.jsonl` referenced by a concluded Claude attempt. Configure Claude, Codex, and Grok as subscription runtimes and set `billing.grok.budget: { tokens, window: "7d" }` as the fallback row. The setup helper should recreate only its own scratch worktree/state and print the commands to run there. Automated Grok coverage injects a fake spawn; no real Grok executable or model call is used.

### Accounts

None. Sign-off uses local fixtures and configured fallback data; no provider login is required.

### Flags and config

Use `maestro tune --dry-run --json`, `maestro tune --dry-run`, and `maestro balance-agents --dry-run --json`. The scratch local config enables subscription modes for Claude, Codex, and Grok and supplies the Grok budget fallback. Automated coverage also exercises `--set grok=2`, `--clear grok`, and MCP `tune`/`balance_agents`. Dry-run must not persist snapshots or overrides.

### Services

None. No ports, network service, live MCP server, provider login, or real model CLI is needed for this CLI sign-off. MCP behavior is exercised by in-process tests.

### Stubs and reset

Tests use fake clocks, source captures, Store/Probe dependencies, and an injected fake Grok spawn. The manual sign-off uses immutable committed fixtures and an isolated scratch database. Re-run setup to recreate the scratch state; remove only that scratch worktree/database after review. Never point the probe binary at a real `grok` during scripted verification.

### Setup command

`node scripts/qa-tune.ts`

The planned helper creates or resets its own temporary scratch worktree, writes the ignored local billing config, copies the Codex and Claude fixtures into the locations described above, seeds a concluded attempt and scratch database, and prints the CLI commands. It must be idempotent, touch no user data, and invoke no model CLI.

## Risk areas

- The Grok ACP method `_x.ai/billing` is private and may change; malformed responses, timeouts, and spawn errors must fall back to configured budget, then preserve the previous snapshot when no fallback exists.
- `creditUsagePercent` is a percent (48.0 → 0.48); treating it as a fraction would radically skew routing. The weekly period maps to `7d`, with reset from `currentPeriod.end`.
- The 60-second refresh TTL and six-hour usefulness limit serve different purposes. Failed probes need last-attempt dedupe, while stale data must stop influencing R without deleting the last known row.
- The asynchronous kick must not change the map already passed to `pick`, delay `record`/wait, or hold a one-shot CLI open through child pipes.
- Cooldown precedence, `reviews:` preference, free/API ordering, load-order slots, model-unavailable fallback, and positive finite override weights are routing invariants that can regress when the budget explanation is added.
- The budget suffix is persisted through `tier_reason`; pinned `--tier` and role `default_tier` paths must not claim an unpinned budget basis.
- Deprecated CLI output compatibility includes stdout byte-for-byte for equal inputs, with deprecation only on stderr; MCP callers need the warning field in the tool result.
