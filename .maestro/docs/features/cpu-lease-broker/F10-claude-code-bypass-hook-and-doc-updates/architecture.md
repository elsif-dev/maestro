# Claude Code bypass hook and doc updates
**Status:** Draft
**Feature:** F10 Claude Code bypass hook and doc updates (#195)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@16115275c7950a72504f2e855275886e2300e0ce
**User-visible:** yes — Claude Code agents see a Bash denial or a wrapper refusal, and the grant strategy rewrites the command that runs.

Sign-off has no accounts, no external services, and no model CLI. Automated tests use a temporary `MAESTRO_HOME`, a temporary checkout database, a fake `HostProbe`, and injected process-start and ancestor lists. Seed one granted explicit row when a scenario needs a held lease. Set `workflow.lease_hook` to `deny` or `grant` in that checkout's config, and set `MAESTRO_LEASE_CAPACITY=1` only for the wrapper-refusal scenario. Pipe a fake PreToolUse JSON payload into `maestro _lease-hook`; do not launch Claude Code, Codex, OpenCode, or Grok. The grant path's wrapper uses an injected spawn, so the heavy command does not run. Reset by deleting the throwaway home and the temporary checkout database. A reviewer who wants to read the agent text can run that same pipe and the wrapper against the temporary home.

Verified baseline in this worktree: `src/runtimes/claude.ts` puts `SubagentStart`, `PostToolUse`, and `Stop` in the worker `--settings` hooks and has no `PreToolUse`. `plugin/hooks/hooks.json` registers `SessionStart` (timeout 5) and `PostToolUse` / `UserPromptSubmit` (timeout 10) through `maestro _inbox-pending`. `src/cli/bin.ts` routes `_tool-guard` and `_inbox-pending` before importing `main.ts`. `src/runtimes/env.ts` sets `MAESTRO_RUN_ID` on the worker environment after the allowlist copy. `src/lease/size.ts` normalizes with trim and collapsed whitespace. `src/lease/db.ts` `admitExplicit` reclaims, expires, promotes, and inserts a queued row when it cannot grant. `src/lease/explicit.ts` sizes through `sizeExplicit`. `src/mcp/tools.ts` registers `lease_acquire`, `lease_poll`, `lease_cancel`, and `lease_release`; there is no CLI acquire. `src/lease/db.ts` `readLeaseSummary` is the read-only snapshot. F3's `command_samples` migration is the last entry in `src/store/migrations.ts`. Codex registers `SubagentStart`, `PostToolUse`, and `Stop` only. The OpenCode plugin registers `execute.after` only. Grok registers `PreToolUse` only for the docs write guard (`_tool-guard`). No bypass table exists.

## Decisions

### Keep one project strategy, `workflow.lease_hook`, defaulting to deny

Add `workflow.lease_hook` to the existing workflow object in `src/config/schema.ts` with values `deny` and `grant`. The schema default is `deny`, so a project that omits the key, including this repo's committed config, denies. `config.local.yml` may override it the same way it overrides other workflow fields. The hook and the wrapper both read the loaded project config. One value applies to every role and every configured heavy command.

Rejected: an environment override such as `MAESTRO_LEASE_HOOK`, or a per-role strategy. Processes that share a checkout would then enforce different rules, and the PRD asks for the project's configured strategy.

### Match a configured command only as exact shell words of one segment

The match set is built from the loaded config. It always contains `workflow.test_command`. It contains `workflow.setup_command` when that field is set. It contains every role `prepare` entry. Each entry is normalized with the same function `src/lease/size.ts` uses (`trim`, then collapse whitespace) and is stored with its kind (`test`, `setup`, or `prepare`). In this repo the configured test command is `npm run test:quiet`, so bare `npm test` is not in the set. A project whose configured test command is `npm test` does match that string.

The Bash `tool_input.command` string is split on `&&`, `||`, `;`, `|`, `&`, and newlines, only outside single quotes, double quotes, and backticks. A backslash outside single quotes escapes the next character. Parentheses do not group. Empty segments are dropped. Each segment is split into shell words: whitespace separates words, quotes group one word and are removed, and a quoted word that contains spaces stays one word. A leading run of words matching `NAME=value` (`NAME` is `[A-Za-z_][A-Za-z0-9_]*`) is removed. The remaining word list matches when it equals the word list of a normalized configured command. The first matching segment in left-to-right order is the invocation's primary command. Further distinct matches are remembered for sizing and for one accounting row each.

This matches `npm run test:quiet`, the same command with repeated whitespace, `FOO=1 npm run test:quiet`, and `cd somewhere && npm run test:quiet`. It does not match `npm test` unless that exact command is configured, `npm run test:quiet -- --grep x`, `npm run test:quiet > out`, a single quoted word `"npm run test:quiet"`, `time npm run test:quiet`, `bash -lc "npm run test:quiet"`, or `echo $(npm run test:quiet)`. A redirection, an extra argument, `time` or `nice`, a command substitution, and a `bash -c` string are outside the match. They are neither blocked nor counted.

Before that comparison, a command whose shell words contain the consecutive words `lease`, `exec`, `--` is already wrapped. The hook emits no decision and writes no event.

Rejected: full-string equality after whitespace collapse. `cd <dir> && npm run test:quiet` would bypass and would not be counted. Also rejected: a substring or regular-expression search, which matches `echo npm run test:quiet`, and a new shell-parser dependency. The repo does not add dependencies.

### Treat a live explicit grant as a pass, and read it without reclaim

When every distinct matched command has a covering grant, the hook writes one `passed` event per command and exits 0 with no stdout. The original Bash command runs under Claude's normal permission flow.

A covering grant is a `lease` row with `kind='explicit'`, `state='granted'`, the same `checkout` string, and the same `command_key` as the normalized command. The hook opens `leases.db` read-only, the way `readLeaseSummary` does. It does not call `connection()`, `openLease`, `reclaim`, `promote`, or `BEGIN IMMEDIATE`, and it does not create the file when it is missing. A missing file means there is no grant. Liveness uses the existing `(holder_pid, holder_start, boot_id)` check. A dead row is not a pass, and the hook leaves it in place.

Worker and controller use different identities. `src/cli/bin.ts` already copies `process.env` into the `env` object it passes down. The hook takes that object and does not read `process.env` itself. When `env.MAESTRO_RUN_ID` is non-empty, the caller is a worker: `workerEnv` already sets that variable to the run id. The checkout and the owner are loaded from the project store. The owner key is `run:<runId>`, and `run_id` on the row must equal that run. The checkout string is `run.checkout`, the same string F5 stores. A missing run, or a store read that throws, is a hook failure and follows the fail-open rule. It does not fall through to the controller ancestor walk. A queued row for that owner is not a pass. A prefix row is not a pass. When `MAESTRO_RUN_ID` is absent, the caller is the controller plugin. The checkout is `controllerCheckout` of the payload `cwd` (or the hook's cwd when the payload omits it), the same string F5's controller server stores. The grant's holder must be an ancestor of the hook process: start at the hook's parent pid, walk at most 16 parents, and stop at pid 0, 1, or an unreadable parent. The ancestor's pid and `procStart` must equal the row's holder, and the boot id must match. The controller owner key is a random session secret the hook does not know, so the holder walk is the check.

The read uses SQLite `timeout: 0` and a 500 ms deadline. The hook timeout installed in settings and in the plugin is 5 seconds.

Rejected: reclaiming inside the hook. F6 already keeps status reads free of reclaim, and a hook that deletes rows would make a Bash call mutate the broker. Also rejected: treating a prefix lease or a queued explicit row as permission to run. The prefix is released before the worker starts, and F5 tells the agent not to run while queued.

### Deny with the F5 tool names, and grant by rewriting to a non-queueing wrapper

`deny` is the default. For an uncovered match the hook prints one JSON object and exits 0:

`{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"No granted CPU lease for <commands>. Call lease_acquire with that command, then lease_poll until granted, run it once, and lease_release. workflow.lease_hook is deny. There is no CLI acquire command."}}`

`<commands>` is the distinct matched commands in segment order, separated by `, `. The hook also appends one `denied` event per command. There is no CLI acquire today (`src/mcp/tools.ts` registers the four tools only), and this slice does not add one.

`grant` does not admit inside the hook. It rewrites the Bash call and exits 0. `updatedInput` is the original `tool_input` with `command` replaced. The new command is `shellQuoteArgv` of the current Node exec path, the script path that launched the hook, `lease`, `exec`, optional `--tool-use-id` and the payload id, `--`, and the original command string as one argument. `permissionDecision` is `allow`. The original compound command, including `cd` and `&&`, stays inside that one argument.

`maestro lease exec` (the same entry, reached through `main.ts`) is the wrapper. It matches the command again with the same function. It sizes each distinct match with `sizeExplicit` and the HistoryReader F5's MCP servers already use: an `explicit` read returns the recent `setup`, `prepare`, and `test` samples for that normalized command. Width and RSS are the component-wise maximum across those matches. The row's `command_key` is the widest command, ties broken by segment order. The stored `commands` JSON stays F5's one-element explicit array. The holder is the wrapper process (`pid`, `procStart`, boot id). The owner key is `wrap:` plus 32 random hex characters, never `run:<runId>` and never the controller session key. When `MAESTRO_RUN_ID` names a running run whose latest attempt has not exited, the row's `run_id` and `attempt_n` are that pair. Otherwise both are null, which is the explicit-row shape F5 already allows. Priority is 0.

Admission calls the shared `admitExplicit` transaction (reclaim, expire, promote, threshold, `admissionChoice`) with a new mode `immediate`. The default mode remains `queue` for F5. In `immediate` mode a grant inserts one granted row and returns it. The wrapper's owner key is new for that process, so F5's same-identity short circuit does not apply. If that owner already has an active row, `immediate` returns the row only when it is granted; a queued row is left as it is and the result is `at capacity`. Anything else inserts nothing and returns refused: an existing queue ahead of the request, load or memory pressure, an unknown threshold, a width above the threshold, or a database error whose transaction rolled back. The wrapper then exits 75 without spawning. Stderr is `CPU lease was not granted immediately (<reason>). Nothing was queued. Call lease_acquire and lease_poll; maestro lease exec does not wait.` The reason is `at capacity`, `lease threshold unknown`, `lease wider than capacity`, or `lease database unavailable`. On grant, the wrapper appends one `granted` event per distinct command, spawns `/bin/bash -c <original>` when that binary exists and `/bin/sh -c <original>` otherwise, and waits. The child inherits stdio, cwd, and env. The wrapper is the process-group leader's parent: the child is spawned detached, and SIGINT, SIGTERM, and SIGHUP are forwarded to that process group. Exit, including those signals, releases with `releaseExplicit` and then exits with the child's status, or `128` plus the signal number. A second release is the existing receipt retry. SIGKILL cannot release; the holder is the wrapper, so the next admission reclaims it. A refused attempt appends one `refused` event per distinct command.

Rejected: calling today's `admitExplicit` unchanged from the wrapper. It inserts a queued row, and the hook timeout is seconds, so the wrapper must not wait and must not leave that row. Also rejected: holding the lease as the agent pid from inside the wrapper. The wrapper's own pid dies with the command, which is the lifetime this path needs. Also rejected: a CLI `lease_acquire`. Agents already have the MCP tools, and a second acquire API would split the queue.

### Store bypass events in the checkout database and report unobserved runtimes without counts

Append migration `2026-11-12-bypass-events` at the end of `src/store/migrations.ts`. Do not edit `LEGACY_ORDER` or an older id. Do not change `leases.db`: `user_version` stays 1 and the minor stays 2. Bypass rows are per checkout and are what F9 will aggregate; the machine-wide lease file stays the broker.

The table is `bypass_events (id, at, runtime, outcome, checkout, command, run_id, session_id, tool_use_id)`. `runtime` is `claude`, `codex`, `opencode`, or `grok`. `outcome` is `denied`, `granted`, `passed`, or `refused`. `at` is epoch milliseconds. `command` is the normalized matched command. `session_id` is the open `session_markers` id when one exists, else null, with no foreign key. A partial unique index on `(tool_use_id, outcome, command)` where `tool_use_id` is not null makes a second hook for the same Bash call insert-or-ignore. F10 writes `runtime='claude'` only.

`readBypassCoverage(store, filter)` in a new `src/lease/coverage.ts` returns four rows in the order claude, codex, opencode, grok. Claude's `coverage` is `observed` and its `counts` are `{denied, granted, passed, refused}`, which are zero when the filter matches no rows. Codex, OpenCode, and Grok have `coverage: "unobserved"` and `counts: null`. A zero claude count is not the gap, and a stray row for another runtime does not flip that runtime to observed. The filter accepts `since` (inclusive), `until` (exclusive), `checkout`, and `sessionId`. F9 is the consumer. This slice does not change `status` or wrapup output. F6's unfiltered envelope stays as it is. `docs/setup.md` is the operator-facing description of the gap.

Rejected: new tables in `leases.db`. Main's v1 readers share that file, and this branch must not bump the major or add a minor. Also rejected: storing a zero row per unobserved runtime. A zero count is the lie the PRD forbids.

### Fail open when the hook cannot decide, and never wait

A payload that is not a Bash command, a command that does not match, a config load that throws, a lease snapshot that throws or passes the 500 ms deadline, a missing boot id, and any other hook exception produce the same result: exit 0, no stdout, no event. Claude then keeps its normal permission flow. Stderr may carry one `lease hook failed open: <reason>` line. The installed hook timeout is 5 seconds, SQLite is opened with `timeout: 0`, and the hook does not use F1's 5 second busy retry. A missing `leases.db` is not a failure; it is an empty snapshot. The hook does not set Claude `onFailure: block`. A hook process that crashes or hits the 5 second timeout is Claude's own fail-open, which this bound is meant to avoid.

The wrapper is outside that timeout. Its admission uses the existing 5 second busy budget. If that budget expires, the transaction is rolled back, the wrapper reports `lease database unavailable`, and it does not spawn.

Rejected: fail-closed for every hook error. A corrupt or unreadable `leases.db` would then block every configured test command in every Claude session, including the reviewer path this feature is documenting. The broker is cooperative. The deny and the immediate refusal still apply when the snapshot and the admission transaction succeed.

### Update the two named docs and the setup coverage note in this slice

`.maestro/roles/reviewer.md` currently tells the reviewer to run `npm run test:quiet` in Bash. Replace that instruction with the F5 sequence for the configured test command: `lease_acquire`, `lease_poll` until granted, run once, `lease_release`. Say that `workflow.lease_hook: deny` blocks a direct Bash run, and that `grant` rewrites it to `lease exec`, which returns immediately when the machine cannot admit. Keep the rest of the role: foreground, long timeout, no `ask` to wait, and targeted runs for a narrow check.

`plugin/skills/feature-start/stages/f7-verify.md` currently says to run `workflow.test_command` beside `maestro feature check` and `maestro feature signoff`. Point the test command at the same acquire or hook path. Leave `feature check` and `feature signoff` as direct commands; they are not configured heavy commands.

`docs/setup.md` gains a short subsection next to the explicit-tool paragraph: the `workflow.lease_hook` values and default, where the two Claude hooks are installed, the deny and grant messages, the match limits, the fail-open rule, and the coverage rule (claude observed, including zeros; codex, opencode, and grok `unobserved`). The workflow config example gains `lease_hook: deny`. Grok's existing `PreToolUse` is the docs write guard only; the subsection says the shell gap remains.

Rejected: editing `plugin/skills/feature-start/stages/f6-build.md`, `f8-finish.md`, and `agents/qa.md` in this slice. They also mention `workflow.test_command`, and the hook still sees those Bash calls. Expanding the doc set past the PRD's named files belongs in a follow-up.

## Reuse

- F5's `admitExplicit` transaction, `sizeExplicit`, the MCP HistoryReader that unions `setup` / `prepare` / `test` samples, `releaseExplicit`, owner shape, and the four tool names in the deny text. The new `immediate` mode is a branch inside that transaction, not a second admission predicate.
- F6's read-only `leases.db` open: no file create, no reclaim, no promote, supported-version check, `timeout: 0`.
- F2's `admissionChoice` and `effectiveThreshold`. The wrapper does not invent a capacity formula.
- F3's `command_samples` rows and `normalize` rule. The wrapper reads them and does not append samples.
- `workerEnv`'s `MAESTRO_RUN_ID`, `controllerCheckout`, `shellQuoteArgv`, and the `_tool-guard` PreToolUse JSON shape (`hookSpecificOutput.hookEventName`, `permissionDecision`).
- `src/cli/bin.ts` early dispatch, so `_lease-hook` does not import the MCP server graph.

## Interfaces

```ts
type LeaseHookStrategy = "deny" | "grant";
type ConfiguredCommand = { kind: "setup" | "prepare" | "test"; command: string };

function matchHeavyCommand(raw: string, configured: ConfiguredCommand[]):
  | { matched: false; wrapped: boolean }
  | { matched: true; commands: ConfiguredCommand[] };

type HeldLeaseReader = (checkout: string, command: string) =>
  Array<{ ownerKey: string; runId: string | null; holderPid: number; holderStart: string; bootId: string }>;

function ancestors(pid: number, procStart: (pid: number) => string | null): Array<{ pid: number; start: string }>;

function decideLeaseHook(input: {
  payload: unknown;
  strategy: LeaseHookStrategy;
  configured: ConfiguredCommand[];
  env: Record<string, string>;
  readGrants: HeldLeaseReader;
  ancestors: Array<{ pid: number; start: string }>;
  bootId: string | null;
  execPath: string;
  scriptPath: string;
}): HookDecision;

type HookDecision =
  | { kind: "silent" }
  | { kind: "deny"; commands: string[]; json: string; events: BypassEvent[] }
  | { kind: "rewrite"; json: string }
  | { kind: "pass"; commands: string[]; events: BypassEvent[] };

type AdmitMode = "queue" | "immediate";
type ImmediateRefusal = "at capacity" | "lease threshold unknown" | "lease wider than capacity" | "lease database unavailable";

function admitExplicit(dbPath: string, deps: LeaseDeps, request: ExplicitAdmitRequest, cap: number | undefined, mode?: AdmitMode):
  ExplicitOutcome | { ok: "refused"; reason: ImmediateRefusal };

type BypassOutcome = "denied" | "granted" | "passed" | "refused";
type BypassRuntime = "claude" | "codex" | "opencode" | "grok";
type BypassCounts = Record<BypassOutcome, number>;
type BypassCoverageRow = { runtime: BypassRuntime; coverage: "observed" | "unobserved"; counts: BypassCounts | null };
type BypassFilter = { since?: number; until?: number; checkout?: string; sessionId?: number };

function readBypassCoverage(store: Store, filter?: BypassFilter): BypassCoverageRow[];
```

`matchHeavyCommand` is pure. `decideLeaseHook` does not open a database; the CLI adapter performs the read-only snapshot and the event insert. `silent` means exit 0 and write nothing to stdout. `rewrite.json` carries `permissionDecision: "allow"` and `updatedInput`. The wrapper CLI is `lease exec [--tool-use-id <id>] -- <command...>`. Arguments after `--` are joined with single spaces and become the shell string. That join preserves the original command because the hook passes it as one quoted argument.

Worker `--settings` from `src/runtimes/claude.ts` gain `PreToolUse` with matcher `Bash`, timeout 5, and command `shellQuoteArgv([node, bin, "_lease-hook"])`. `src/dispatch/launch.ts` sets that argv only when the runtime is `claude`. Codex, OpenCode, and Grok settings do not gain a hook. `plugin/hooks/hooks.json` gains the same matcher and timeout on `maestro _lease-hook`, with no `|| true` and no stderr redirect. The existing SessionStart and inbox hooks stay.

Migration SQL, appended as `2026-11-12-bypass-events`:

```sql
CREATE TABLE bypass_events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  runtime TEXT NOT NULL CHECK (runtime IN ('claude', 'codex', 'opencode', 'grok')),
  outcome TEXT NOT NULL CHECK (outcome IN ('denied', 'granted', 'passed', 'refused')),
  checkout TEXT NOT NULL,
  command TEXT NOT NULL,
  run_id TEXT,
  session_id INTEGER,
  tool_use_id TEXT
);
CREATE INDEX bypass_events_window ON bypass_events (checkout, at);
CREATE UNIQUE INDEX bypass_events_dedupe ON bypass_events (tool_use_id, outcome, command)
  WHERE tool_use_id IS NOT NULL;
```

Invariants: a hook call does not insert, delete, or update `lease`. An `immediate` admission inserts a row only when that row is `granted`. A refused wrapper leaves no `queued` row for its owner. One Bash decision writes at most one event per distinct matched command, and a repeated `tool_use_id` does not add a second copy. `readBypassCoverage` returns `counts: null` for every runtime other than claude. Prefix admission and F5's default queue mode stay behavior-compatible. The lease major stays 1 and the minor stays 2.

Boundaries: the hook sees Claude Code Bash tool calls only. It does not see Codex, OpenCode, Grok, the host prefix, or a shell the wrapper starts. The wrapper does not sample CPU. F9 owns reporting. F7's `waiting_lease` overlay is unchanged; the wrapper never queues, so it has nothing to overlay.

## Data flow

1. Claude is about to run Bash. The worker settings hook, the controller plugin hook, or both start `maestro _lease-hook`. Both run the same decision. `bin.ts` passes `env` and stdin in and does not import the MCP graph.
2. The hook reads the payload (`cwd`, `tool_name` or `toolName`, `tool_input.command` or `toolInput.command`, optional `tool_use_id`). It loads workflow config from the checkout. A non-match or an already-wrapped command returns `silent`.
3. For a match it takes the read-only grant snapshot. A worker looks up `run:<MAESTRO_RUN_ID>` and `run.checkout`. A controller walks ancestors and uses `controllerCheckout`. Every matched command must be covered, and each holder must be alive.
4. A full cover appends `passed` and returns `silent`. `deny` appends `denied` and prints the deny JSON. `grant` prints `updatedInput` and does not append an event; the wrapper will.
5. Claude runs the rewritten command. `lease exec` matches and sizes, then runs `admitExplicit` in `immediate` mode. That transaction may reclaim and promote other rows. It inserts a granted row for the wrapper or inserts nothing. On a grant the wrapper records `granted`, runs the original command under bash or sh, and releases on every exit path it can catch. On a refusal it records `refused`, prints the stderr line, and exits 75.
6. F9 later calls `readBypassCoverage` with the session window. Claude's counts are the four outcomes. The other three runtimes come back `unobserved` with `counts: null`.

## Failure handling

- Unreadable payload, config error, or non-Bash tool: `silent`, no event. The Bash call continues.
- `leases.db` missing: uncovered. Deny or rewrite, depending on strategy.
- `leases.db` busy, corrupt, newer than this build, or still open when the 500 ms deadline passes: `silent`, no event. Stderr names the failure. The hook does not retry for 5 seconds.
- Event insert busy or throwing: the decision already computed still goes out. The missed row is an uncounted Claude event, not a flip to `unobserved`.
- Wrapper admission returns refused, including a rolled-back busy or mount error: exit 75, stderr names the reason, no child, no queued row. A `refused` event is best-effort.
- Unknown threshold and width above capacity: the same refusal, no row. F5's MCP acquire still returns its own errors for the agent's later `lease_acquire`.
- Child spawn failure after a grant: release, then exit 1. The `granted` events remain, because the row was admitted.
- Signal: forward it to the child group, wait, release, exit `128` plus the signal. SIGKILL skips the release and is reclaimed later because the holder pid is the dead wrapper.
- Double hook: both emit the same decision. `passed` and `denied` collapse on `(tool_use_id, outcome, command)`. The wrapper runs once.
- Release failure: stderr notes it. The process exit still drops the holder, and the next admission reclaims.

## Risks

- Match holes are real bypasses that this hook cannot see: extra arguments, redirections, `time` or `nice`, `bash -c`, and command substitution. They are uncounted, not zeros. The coverage function does not pretend otherwise.
- Two PreToolUse hooks can disagree if Claude runs the plugin hook and the worker hook and a future edit makes only one of them rewrite. The wipe behavior reported against Claude Code (a later empty PreToolUse result clearing `updatedInput`) is an assumption, not a behavior this repo tests. Both registrations call the same function so their JSON matches. A test should run the decision twice on one payload and require equal output.
- `tool_use_id` is assumed on current Claude Code payloads. When it is absent, a double hook can double-count `denied` and `passed`. The test fixture includes the id, and a second fixture without it documents the gap.
- Fail-open leaves an uncovered heavy command running when the snapshot fails. That is accepted so a broken broker cannot stop the suite. Those runs are uncounted.
- The wrapper's admit still reclaims and promotes other rows. A refusal is not a read. Tests must show that other waiters can be promoted and that the wrapper's own owner gains no row.
- `f6-build.md`, `f8-finish.md`, and `agents/qa.md` still tell agents to run the test command. Under `deny` the hook blocks them and the message points at F5. This slice does not edit those files.
- Absolute `execPath` in the rewritten command must be executable from Claude's Bash sandbox. The hook uses the Node binary that is already running the hook so the wrapper is the same installation. If the sandbox refuses that binary, the rewritten command fails before admission; the test uses an injected path and does not claim a live sandbox result.
- A controller grant whose holder is alive but is not an ancestor of the hook is invisible to the plugin. The command is denied or wrapped. That is safer than honoring an unrelated pid that happens to share the checkout.

## Test strategy

Tests use temporary SQLite files, a fake `HostProbe`, an injected clock, and injected `procStart`, boot id, and ancestor lists. They do not launch Claude Code, Codex, OpenCode, Grok, or a real test suite. Spawn in the wrapper test is a fake that records argv and returns a code or a signal.

- Matcher: exact command, repeated whitespace, `FOO=1` prefix, `cd x && npm run test:quiet`, bare `npm test` against this repo's command, extra arguments, a redirection, one quoted word, `bash -lc`, command substitution, and an already-wrapped `lease exec --` command.
- Hook decision: deny JSON and one `denied` row; held worker grant (`owner_key = run:<id>`, live holder) is silent with `passed`; a dead holder and a queued row are not passes; controller pass only when the holder is in the ancestor list; `grant` emits `updatedInput` and no event; missing database follows the strategy; a thrown snapshot is silent and writes nothing; a second call with the same `tool_use_id` does not add a row.
- `admitExplicit(..., "immediate")`: grant inserts one granted row; pressure, a non-empty queue, unknown threshold, and too-wide width insert nothing; F5's default mode still queues. The wrapper test drives each refusal to stderr and exit 75.
- Wrapper lifetime: fake spawn records `bash -c` or `sh -c` and the original command; a normal exit and a forwarded signal each call release once; a killed holder is reclaimed by a later admission, not by the hook.
- Coverage: claude with no rows is `observed` and all zeros; after one of each outcome, the counts are 1; codex, opencode, and grok stay `unobserved` with `counts: null` even if a row with that runtime is inserted directly.
- Settings: the Claude worker settings object contains `PreToolUse` matcher `Bash` and timeout 5, and the Codex, OpenCode, and Grok adapters do not. `hooks.json` contains the same matcher. The reviewer role, `f7-verify.md`, and `docs/setup.md` contain the acquire or hook wording and the `unobserved` gap.
- Migration: the new id is last, older ids are unchanged, and opening an existing checkout database adds `bypass_events` without touching `leases.db`.
