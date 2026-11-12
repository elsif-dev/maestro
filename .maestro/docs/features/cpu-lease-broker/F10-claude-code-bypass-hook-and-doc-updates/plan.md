# Claude Code bypass hook and doc updates build plan

**Status:** Approved
**Feature:** F10 Claude Code bypass hook and doc updates (#195)
**PRD:** .maestro/docs/prd/2026-11-07-cpu-lease-broker.md@1611527
**Architecture:** .maestro/docs/features/cpu-lease-broker/F10-claude-code-bypass-hook-and-doc-updates/architecture.md@387e753
**UX:** .maestro/docs/features/cpu-lease-broker/F10-claude-code-bypass-hook-and-doc-updates/ux.md@c325f73
**QA plan:** .maestro/docs/features/cpu-lease-broker/F10-claude-code-bypass-hook-and-doc-updates/qa-plan.md@b68459b

## Global constraints

- Work test first. Task 1, alone in wave 1, writes failing tests for every automated QA scenario S1–S13 before production or documentation changes. Name each new case `F10 S<n>`. Later tasks make those assertions pass and do not weaken them. S14 is manual. It is not an automated scenario and is not part of Task 1.
- Follow AGENTS.md: Node `>=24.16`, ESM, erasable TypeScript only (no `enum`, `namespace`, or parameter properties), relative imports ending in `.ts`, and no new runtime or dev dependencies. Only `src/config/` and `src/runner/` read `process.env`. `src/cli/bin.ts` already copies `process.env` into the `env` object it passes down. New hook, matcher, coverage, and wrapper code takes that object and does not read `process.env` itself. Do not add a `process.env` read to fix the existing `MAESTRO_PORTS_RANGE` read inside `loadConfig`.
- Automated tests use temporary directories, a temporary `MAESTRO_HOME`, a temporary checkout database, a fake `HostProbe`, and injected clock, `procStart`, boot id, ancestor lists, and spawn. They do not launch Claude Code, Codex, OpenCode, Grok, or any other model CLI, and they do not read or write the real `~/.claude` or `~/.maestro`. A test that spawns `node src/cli/bin.ts` sets `HOME`, `CLAUDE_CONFIG_DIR`, and `MAESTRO_HOME` to directories it created. Run targeted tests with `npm run test:file -- <files>`, never bare `node --test`. Do not run `npm test` or `npm run test:quiet`. The controller's QA run, under a CPU lease, is the only full-suite gate. Run `npm run typecheck` when a task edits `src/`.
- Preserve the approved PRD, architecture, and UX text. The exact deny reason, background reason, and wrapper stderr sentence are the architecture strings. `workflow.lease_hook` defaults to `deny`. Do not add the key to this repo's committed `.maestro/config.yml`; an omitted key denies. Do not edit `plugin/skills/feature-start/stages/f6-build.md`, `f8-finish.md`, or `agents/qa.md`.
- Append migration `2026-11-12-bypass-events` as the last `{ id, sql }` entry in `src/store/migrations.ts`. Do not edit, reorder, remove, or reuse an id, and do not edit `LEGACY_ORDER`. Do not change `leases.db`: `PRAGMA user_version` stays `1` and `lease_meta` minor stays `2`. Bypass rows live in the checkout `maestro.db`.
- F5's default `admitExplicit` mode stays `queue`. The new `immediate` mode is a branch inside that transaction. Prefix admission, F5 tool names, and F6's read-only summary stay behavior-compatible. The hook never inserts, updates, or deletes `lease`.
- Use `Tier: pool`. Tasks in the same wave have disjoint Files lists and no dependency on one another. The controller reviews each diff with `git diff` and the reviewer role. Code, tests, `plugin/skills/` prose, `.maestro/roles/` prose, and the sign-off script belong to `dev`. This repo's `docs_paths` is `docs/**`, so `tech-writer` edits only `docs/`.
- S14 needs no accounts, credentials, or services. Do not write `.maestro/signoff/*.local.json`. The setup script creates only its own temp tree and opens only SQLite files inside that tree.

## Waves

Wave 1 is Task 1 alone. Wave 2 holds the independent schema, admission, coverage, settings, and documentation tasks. Wave 3 is the `_lease-hook` adapter, which needs the matcher and the event store. Wave 4 is `lease exec`, which needs immediate admission and the hook's shared reason strings. Wave 5 is the sign-off script, after the hook and the wrapper both run. Dependencies, rather than wave numbers alone, determine readiness. S13 stays red until both documentation tasks have landed.

### Task 1. Write failing tests for every automated scenario

**Role:** dev
**Tier:** pool
**Wave:** 1
**Depends on:** none
**Files:** test/lease/bypass-matcher.test.ts, test/lease/bypass-hook.test.ts, test/lease/exec.test.ts, test/lease/explicit.test.ts, test/lease/bypass-events.test.ts, test/lease/db.test.ts, test/store/migrations.test.ts, test/config/workflow.test.ts, test/runtimes/claude.test.ts, test/runtimes/codex.test.ts, test/runtimes/opencode.test.ts, test/runtimes/opencode-plugin.test.ts, test/runtimes/grok.test.ts, test/plugin-hooks.test.ts, test/dispatch/launch-wait.test.ts, test/docs/bypass-guidance.test.ts
**Covers:** S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13

Write named `F10 S<n>` cases for S1–S13. Do not edit production files. The QA plan's `test/lease/bypass-matcher.test.ts`, `test/lease/bypass-hook.test.ts`, `test/lease/exec.test.ts`, `test/lease/bypass-events.test.ts`, and `test/docs/bypass-guidance.test.ts` do not exist yet; create them. `test/docs/` does not exist yet. Two QA paths are not in the tree: there is no `test/plugin/` directory, and there is no `test/runtimes/hooks.test.ts`. Put the controller-plugin assertions in the existing `test/plugin-hooks.test.ts`. Put the Codex, OpenCode, and Grok "no bypass hook" assertions in the existing `test/runtimes/codex.test.ts`, `test/runtimes/opencode.test.ts`, `test/runtimes/opencode-plugin.test.ts`, and `test/runtimes/grok.test.ts`. Put the `buildAttempt` runtime gate in the existing `test/dispatch/launch-wait.test.ts`, beside the `#133` bin-path test.

In an existing test file, dynamic-import any export that does not exist yet so the file's current tests still load. A new file may fail at import until its owning task lands. Report that load failure per scenario. Do not treat it as a passed assertion. Where a new assertion already passes, report it and keep it. Do not force a failure.

- S1 in `test/lease/bypass-matcher.test.ts` pins the architecture parser. Match `npm run test:quiet` against this repo's configured command, the same command with repeated whitespace, a `FOO=1` assignment prefix, and `cd x && npm run test:quiet`. Reject bare `npm test` for that configured command, extra arguments, a redirection, one quoted word `"npm run test:quiet"`, `bash -lc`, command substitution, and an already-wrapped `lease exec --` command. `&&` is not a background terminator. `npm run test:quiet &`, `cd x && npm run test:quiet &`, and `npm run test:quiet && echo hi &` match with `background: true`. `echo hi & npm run test:quiet` and `cd x && npm run test:quiet` match with `background: false`. A foreground `tool_input.run_in_background: true` does not set `background`. In `test/config/workflow.test.ts`, extend the two `deepEqual` workflow assertions with `lease_hook: "deny"`, and add cases that `lease_hook: grant` parses, a local override can set `grant`, and any other value fails with a message that names `workflow.lease_hook`.
- S2 and S4 in `test/lease/bypass-hook.test.ts` pin the deny JSON and the grant rewrite for a worker (`MAESTRO_RUN_ID` set) and a controller (unset). The deny `permissionDecisionReason` is exactly `No granted CPU lease for <commands>. Call lease_acquire with that command, then lease_poll until granted, run it once, and lease_release. workflow.lease_hook is deny. There is no CLI acquire command.` `<commands>` is the distinct matched commands in segment order, joined by `, `. Deny writes one `denied` event per command and no `updatedInput`. Grant of a foreground match returns `permissionDecision: "allow"` and `updatedInput.command` from `shellQuoteArgv` of the injected Node path, script path, `lease`, `exec`, optional `--tool-use-id` and the payload id, `--`, and the original command as one argument. Other `tool_input` keys are preserved. Grant of a foreground match writes no event. A backgrounded match under `deny` uses the ordinary deny reason. Under `grant` it is not rewritten; the reason is exactly `No granted CPU lease for <commands>. This command is backgrounded with &. The wrapper would release the lease when the shell exits, before the command finishes. Run it in the foreground: call lease_acquire with that command, then lease_poll until granted, run it once, and lease_release. There is no CLI acquire command.` and the outcome is `denied`. One backgrounded matching segment blocks a rewrite of the whole invocation. `echo hi & npm run test:quiet` may still be rewritten. Calling the decision twice on one payload returns equal JSON. The payload `cwd`, when set, selects the checkout config, not the process cwd.
- S3 in the same file seeds a granted explicit row. A worker passes only when `owner_key` is `run:<MAESTRO_RUN_ID>`, `run_id` equals that id, `checkout` equals `run.checkout`, `command_key` matches, and `(holder_pid, holder_start, boot_id)` is live. A controller passes only when that live holder is in the injected ancestor list. A dead holder, a queued row, a prefix row, and a grant whose holder is not an ancestor do not pass. The read does not reclaim, promote, mutate the row, or create a missing `leases.db`. A missing run fails open and does not fall through to the ancestor walk. A held lease on a backgrounded match still passes with no stdout.
- S9 in the same file covers a thrown snapshot, a read that passes the 500 ms deadline, and a config load that throws. Each exits 0 with no stdout decision and no bypass event, and finishes in under 5 seconds. Use an injected clock rather than sleeping 500 ms. Stderr may contain one `lease hook failed open: <reason>` line and no permission JSON. A missing `leases.db` is not a failure; the strategy applies.
- S5 and S6 in `test/lease/exec.test.ts` use an injected spawn. A grant spawns `/bin/bash -c <original>` when that binary exists and `/bin/sh -c <original>` otherwise, then releases once on a normal exit and once on a forwarded SIGINT, SIGTERM, or SIGHUP. The signal path is injectable and must not signal the test process. A child or wrapper killed by SIGKILL does not release. S6 pins each refusal (`at capacity`, `lease threshold unknown`, `lease wider than capacity`, `lease database unavailable`): exit 75, no spawn, no queued row for the wrapper owner, and stderr exactly `CPU lease was not granted immediately (<reason>). Nothing was queued. Call lease_acquire, then lease_poll until granted, run the command once, and lease_release. maestro lease exec does not wait.` Drive `lease database unavailable` with an injected mount failure, not a 5 second busy wait. A refusal still allows the transaction to promote some other waiter, and the wrapper owner gains no row.
- S7 in `test/lease/exec.test.ts` and `test/lease/bypass-events.test.ts`: a backgrounded command passed to `lease exec` exits 75 before sizing, admission, and spawn; it inserts no lease row; it writes one `denied` event; stderr is the background reason above. Two events with the same `tool_use_id`, outcome, and command collapse to one row. Two events with a null `tool_use_id` both insert. That second fixture documents the gap.
- S5's dead-holder reclaim and S8 in `test/lease/explicit.test.ts`: a later admission reclaims a dead `wrap:` holder. F5's default path still queues under pressure and keeps its position behavior. `admitExplicit(..., "immediate")` inserts a row only when that row is granted, and inserts nothing for pressure, a remaining queue, an unknown threshold, or a too-wide width. Do not change existing F5 expectations.
- S10 in `test/lease/bypass-events.test.ts`: `readBypassCoverage` returns claude, codex, opencode, grok in that order. Claude is `observed` with `{denied, granted, passed, refused}` counts, including zeroes when no rows match. The other three are `unobserved` with `counts: null` even if a row with that runtime is inserted directly. `since` is inclusive, `until` is exclusive, and `checkout` and `sessionId` filter Claude's counts.
- S11 in `test/store/migrations.test.ts` and `test/lease/db.test.ts`: `2026-11-12-bypass-events` is last, `2026-11-10-command-samples` stays immediately before it, older ids and `LEGACY_ORDER` are unchanged, and opening an existing checkout database creates `bypass_events` plus both indexes. Opening that checkout database does not change a separate `leases.db` major `1` or minor `2`. The version assertion may already pass; keep it.
- S12 in `test/runtimes/claude.test.ts`: when the spec carries the lease-hook argv, settings include `PreToolUse` matcher `Bash`, timeout `5`, and `shellQuoteArgv` of that argv. Existing `SubagentStart`, `PostToolUse`, and `Stop` hooks stay. In `test/dispatch/launch-wait.test.ts`, a Claude `buildAttempt` sets that argv from the same node and `bin.ts` that `#133` already checks, and a Codex, OpenCode, or Grok attempt's argv does not contain `_lease-hook`. Keep `#133` green: every bin hook command, including the new one, uses the bin beside `ctx.self`. In `test/plugin-hooks.test.ts`, `hooks.json` gains that matcher and timeout on `maestro _lease-hook`, with no `|| true` and no stderr redirect. Existing SessionStart, PostToolUse, and UserPromptSubmit entries stay. Codex, OpenCode, the OpenCode plugin's `execute.after` registration, and Grok gain no `_lease-hook`. Grok's docs `PreToolUse` guard stays.
- S13 in `test/docs/bypass-guidance.test.ts` reads the three docs. `.maestro/roles/reviewer.md` contains the architecture reviewer paragraph, including the sentence that a command backgrounded with `&` is denied even under `grant`, and it no longer tells the reviewer to run `` `npm run test:quiet` `` directly. `plugin/skills/feature-start/stages/f7-verify.md` contains the architecture F7 paragraph, including the `&` clause and the statement that `maestro feature check` and `maestro feature signoff` are not configured heavy commands. `docs/setup.md` contains the architecture setup subsection, including the background sentence, the `unobserved` gap, Grok's docs guard, and a workflow example that includes `lease_hook: deny`.

Run `npm run test:file -- test/lease/bypass-matcher.test.ts test/lease/bypass-hook.test.ts test/lease/exec.test.ts test/lease/explicit.test.ts test/lease/bypass-events.test.ts test/lease/db.test.ts test/store/migrations.test.ts test/config/workflow.test.ts test/runtimes/claude.test.ts test/runtimes/codex.test.ts test/runtimes/opencode.test.ts test/runtimes/opencode-plugin.test.ts test/runtimes/grok.test.ts test/plugin-hooks.test.ts test/dispatch/launch-wait.test.ts test/docs/bypass-guidance.test.ts`. Report the red inventory by scenario and file. Existing tests in those files stay green except the two workflow `deepEqual`s, which go red until Task 2 adds the default.

### Task 2. Add workflow.lease_hook and the pure command matcher

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/config/schema.ts, src/lease/size.ts, src/lease/match.ts
**Covers:** S1

Add `lease_hook` to the workflow zod object and to the hand-written `Config.workflow` type. Values are `deny` and `grant`. The default is `deny`, with a custom error `must be deny or grant` so a bad value reports `workflow.lease_hook: must be deny or grant`. `config.local.yml` can override it through the existing partial workflow schema. Export the trim-and-collapse helper from `src/lease/size.ts` and use it both there and in the matcher, so command identity has one implementation. Do not change `sizeExplicit` or `sizePrefix` results.

Create `src/lease/match.ts` with the architecture's pure `matchHeavyCommand` and a `configuredCommands` helper. The set always contains `workflow.test_command`, contains `workflow.setup_command` when set, and contains every role `prepare` entry. Each entry is normalized and stored with kind `test`, `setup`, or `prepare`. Implement the tokenizer in that module: no shell, no new dependency. Two-character operators `&&`, `||`, and `|&` are recognized before a single `&` or `|`, and only outside quotes and backticks. A backslash outside single quotes escapes the next character. Parentheses do not group. A list continues across `&&`, `||`, `|`, and `|&`, and ends at `;`, a single `&`, a newline, or the end of the string. Empty segments are dropped. Quotes group one word and are removed. A leading run of `NAME=value` words is removed. The remaining words match when they equal a configured command's words. The first matching segment is primary. Further distinct matches are kept in segment order. `background` is true when any matched command's list ends at a single `&`. Consecutive words `lease`, `exec`, `--` return `{ matched: false, wrapped: true }` and are not a match.

Run `npm run test:file -- test/lease/bypass-matcher.test.ts test/config/workflow.test.ts` and `npm run typecheck`. Hook and wrapper tests stay red until Tasks 8 and 9.

### Task 3. Add immediate mode to admitExplicit

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/lease/db.ts, src/lease/explicit.ts
**Covers:** S5, S6, S8

Add an optional `mode` argument to `admitExplicit`, type `"queue" | "immediate"`, defaulting to `"queue"`. Queue mode keeps today's insert, identity short circuit, `rejected` reasons, and queued position behavior. `src/lease/explicit.ts` needs only an exhaustive check so a `refused` result cannot fall through to the queue outcome; the default call still does not pass `immediate`.

`immediate` runs the same reclaim, expire, and promote steps, then branches. An existing row for the same owner, checkout, and command is returned only when it is `granted`. A queued row for that owner is left in place and the result is `{ ok: "refused", reason: "at capacity" }`. Unknown threshold and too-wide width insert nothing and return `refused` with `lease threshold unknown` and `lease wider than capacity`. After promote, any other case that is not a grant with an empty queue inserts nothing and returns `refused` with `at capacity`. A grant inserts one `granted` row. A database, mount, or busy failure still throws from the existing `run` helper; the wrapper maps that throw. Do not catch it inside queue mode.

Reclaim of a dead holder, including a dead `wrap:` holder, still happens before the insert decision. Prefix admission is unchanged. The lease major stays `1` and the minor stays `2`.

Run `npm run test:file -- test/lease/explicit.test.ts test/lease/explicit-db.test.ts test/lease/db.test.ts` and `npm run typecheck`. `test/lease/exec.test.ts` stays red until Task 9.

### Task 4. Append bypass events and read coverage

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/store/migrations.ts, src/store/store.ts, src/store/sqlite.ts, src/lease/coverage.ts
**Covers:** S7, S10, S11

Append `2026-11-12-bypass-events` with the architecture's `CREATE TABLE` and the two indexes. Do not edit older entries or `LEGACY_ORDER`. Add store methods that insert one event with `INSERT OR IGNORE` and that count rows by outcome for a filter. `src/lease/coverage.ts` exports `readBypassCoverage(store, filter)` and an append helper the hook and wrapper share.

`readBypassCoverage` returns four rows in the order claude, codex, opencode, grok. Claude's `coverage` is `observed` and its `counts` are the four outcomes, zero when the filter matches nothing. The other three have `coverage: "unobserved"` and `counts: null`, including when a stray row names that runtime. The filter accepts `since` (inclusive), `until` (exclusive), `checkout`, and `sessionId`. This slice does not change `status` or wrapup.

On append, set `session_id` from `store.session.latest()` when that row's `finished_at` is null; otherwise null. There is no foreign key. `at` is epoch milliseconds supplied by the caller. F10 writes `runtime: "claude"` only. A unique conflict on `(tool_use_id, outcome, command)` inserts nothing. A null `tool_use_id` does not dedupe.

Run `npm run test:file -- test/lease/bypass-events.test.ts test/store/migrations.test.ts test/lease/db.test.ts` and `npm run typecheck`.

### Task 5. Install the Claude PreToolUse hook

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** src/runtimes/runtime.ts, src/runtimes/claude.ts, src/dispatch/launch.ts, plugin/hooks/hooks.json
**Covers:** S12

Add an optional `leaseHook?: string[]` to `CommandSpec`. In `sandboxSettings`, when it is set, add `PreToolUse` with matcher `Bash`, timeout `5`, and `shellQuoteArgv` of that argv. Leave `SubagentStart`, `PostToolUse`, and `Stop` as they are, including their lack of a matcher. In `buildAttempt`, set `leaseHook` to `[ctx.self[0], binFile, "_lease-hook"]` only when `place.tier.runtime === "claude"`, using the existing `binFileFor(ctx.self)`. Codex, OpenCode, and Grok settings gain no hook and no new command field.

In `plugin/hooks/hooks.json`, add `PreToolUse` with matcher `Bash`, command `maestro _lease-hook`, and timeout `5`. Do not append `|| true` or a stderr redirect. Leave SessionStart and the inbox hooks unchanged.

Run `npm run test:file -- test/runtimes/claude.test.ts test/runtimes/codex.test.ts test/runtimes/opencode.test.ts test/runtimes/opencode-plugin.test.ts test/runtimes/grok.test.ts test/plugin-hooks.test.ts test/dispatch/launch-wait.test.ts` and `npm run typecheck`. The `#133` assertion must still see the new command on the bin beside `ctx.self`.

### Task 6. Point reviewer and F7 verify at the lease path

**Role:** dev
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** .maestro/roles/reviewer.md, plugin/skills/feature-start/stages/f7-verify.md
**Covers:** S13

Replace the reviewer sentence that tells the reviewer to run `npm run test:quiet` in Bash. Keep the surrounding spec-review and erasable-TypeScript sentences. The replacement is the architecture paragraph: "Before running the configured test command, call lease_acquire with its command. If it returns queued, do not run it; poll with lease_poll until granted. Run it once and call lease_release as soon as it ends, even if it failed. With workflow.lease_hook: deny, a direct Bash call is denied and points here. With grant, Claude rewrites a foreground call to lease exec; it returns immediately when the machine cannot admit the command. A command backgrounded with & is denied even under grant, because the wrapper would exit before the command finishes. Keep the test in the foreground with a long timeout. Do not use ask to wait. Use a targeted test command for a narrow check."

In `f7-verify.md`, replace the checklist sentence that runs `workflow.test_command` beside `maestro feature check` and `maestro feature signoff`. The replacement is: "Run workflow.test_command through the configured lease path: use lease_acquire / lease_poll until granted, then run once and lease_release, or issue the Claude Bash call in the foreground and follow its deny/grant hook behavior. A Bash command ending in & is denied under both strategies unless a held lease already covers it. Run maestro feature check and maestro feature signoff directly; they are not configured heavy commands." If the dispatch paragraph still tells QA to run that test command as an unleashed Bash call, point that clause at the same lease path. Do not edit `f6-build.md`, `f8-finish.md`, or `agents/qa.md`.

S13 stays red until Task 7 updates `docs/setup.md`. Run `npm run test:file -- test/docs/bypass-guidance.test.ts`. No source edit, so no typecheck.

### Task 7. Document the hook and the unobserved gap

**Role:** tech-writer
**Tier:** pool
**Wave:** 2
**Depends on:** Task 1
**Files:** docs/setup.md
**Covers:** S13

Add the architecture subsection next to the explicit-tool paragraph. The text is: "workflow.lease_hook is deny by default; set it to grant to use immediate wrapper admission. The worker settings and controller plugin install a Claude PreToolUse hook for Bash. Deny blocks an uncovered configured command and points to lease_acquire, lease_poll, and lease_release. Grant rewrites a foreground call to lease exec, which starts only after immediate admission and releases after the command exits; refusal exits 75 without queueing. A command backgrounded with & is denied even under grant and is not wrapped. The hook matches configured test_command, setup_command, and role prepare commands as exact shell words in one segment. Extra arguments, redirections, shell wrappers, and command substitutions can fall outside matching. If the hook cannot decide, it fails open and Claude uses its normal permission flow. Claude coverage is observed, including zero counts; Codex, OpenCode, and Grok are unobserved. Grok's existing PreToolUse hook guards documentation writes and does not observe shell commands." Add `lease_hook: deny` to the workflow config example. Do not claim that `status` or wrapup prints bypass counts. Do not edit files outside `docs/`.

Run `npm run test:file -- test/docs/bypass-guidance.test.ts` after Task 6 has landed. Before that, this task's file can still leave S13 red.

### Task 8. Dispatch _lease-hook before the main CLI

**Role:** dev
**Tier:** pool
**Wave:** 3
**Depends on:** Task 2, Task 4
**Files:** src/lease/hook.ts, src/cli/bin.ts
**Covers:** S2, S3, S4, S9

Export the pure `decideLeaseHook` and the parent walker `ancestors` from `src/lease/hook.ts`. `decideLeaseHook` does not open a database and does not read `process.env`. It returns `silent`, `deny`, `rewrite`, or `pass` using the architecture's `HookDecision` shape. Export the deny and background reason strings from this module so Task 9 can reuse them. `ancestors` starts at the hook's parent, walks at most 16 parents, and stops at pid 0, 1, or an unreadable parent. It reads the parent pid from `/proc/<pid>/stat` and uses the injected `procStart` for the start token. Tests of the decision pass an ancestor list in; one test may call the real walker on `process.pid` when `/proc` is readable.

Also export the CLI adapter `runLeaseHook`. It parses the payload fields `cwd`, `tool_name` or `toolName`, `tool_input.command` or `toolInput.command`, and optional `tool_use_id`. A non-empty payload `cwd` selects the checkout; otherwise the adapter uses the process cwd. Load config and the project store from that checkout (`<checkout>/.maestro/maestro.db` via the loaded config dir). A non-Bash tool, a non-match, an already-wrapped command, a thrown config load, a thrown or late snapshot, a missing boot id, and any other hook exception return `silent`: exit 0, no stdout, no event. Stderr may carry one `lease hook failed open: <reason>` line.

The grant snapshot follows `readLeaseSummary`: `DatabaseSync` with `readOnly: true` and `timeout: 0`, no file create, no `connection()`, `openLease`, reclaim, promote, or `BEGIN IMMEDIATE`. A missing file is an empty snapshot. If the injected clock passes 500 ms before the rows are usable, fail open. When `env.MAESTRO_RUN_ID` is non-empty, load that run. The owner key is `run:<runId>`, the row's `run_id` must equal it, and the checkout is `run.checkout`. A missing run or a store throw fails open and does not use the ancestor walk. When `MAESTRO_RUN_ID` is absent, the checkout is `controllerCheckout` of the selected cwd, and the holder must be an ancestor whose pid, `procStart`, and boot id match. A queued or prefix row is not a cover. Every distinct matched command must be covered.

A full cover appends `passed` and returns silent, including a backgrounded match. `deny` and a backgrounded `grant` append `denied` and print the JSON. A foreground `grant` prints `updatedInput` and appends nothing. Event insert is best-effort and runs after the decision is fixed; a thrown insert still prints the decision. Append with `runtime: "claude"` and the payload's `tool_use_id` when present.

In `src/cli/bin.ts`, handle `_lease-hook` beside `_tool-guard` and `_inbox-pending`, before the `main.ts` import. Pass the copied `env`, stdin, stdout, stderr, and cwd into `runLeaseHook`. The hook module must not import `src/cli/main.ts` or the MCP server graph.

Run `npm run test:file -- test/lease/bypass-hook.test.ts test/lease/bypass-events.test.ts` and `npm run typecheck`.

### Task 9. Wrap a granted command in lease exec

**Role:** dev
**Tier:** pool
**Wave:** 4
**Depends on:** Task 3, Task 8
**Files:** src/lease/exec.ts, src/cli/main.ts, src/cli/args.ts
**Covers:** S5, S6, S7

Export `runLeaseExec` from `src/lease/exec.ts`. `main.ts` gains a `lease` command whose only subcommand is `exec`. Split argv at the first `--` before `parseArgs`. Arguments after `--` are joined with single spaces and become the shell string. Optional `--tool-use-id` is recorded on the events. Usage text lives in `src/cli/args.ts`. The command receives `io.env` and does not read `process.env`.

Match again with `matchHeavyCommand`. A non-match exits 0 without a lease row and without spawn. A backgrounded match returns before sizing and `admitExplicit`: no lease row, one `denied` event, the background reason from Task 8 on stderr, exit 75, and no spawn. A foreground match sizes each distinct command with `sizeExplicit` and the same HistoryReader the MCP server uses for `explicit` (the union of `setup`, `prepare`, and `test` samples). Width and RSS are the component-wise maximum. `command_key` is the widest command, ties broken by segment order. The stored `commands` JSON is F5's one-element explicit array. The holder is this process (`pid`, `procStart`, boot id). The owner key is `wrap:` plus 32 random hex characters. When `MAESTRO_RUN_ID` names a running run whose latest attempt has not exited, set `run_id` and `attempt_n` from that pair; otherwise both are null. Priority is 0.

Call `admitExplicit` with mode `immediate`. On `{ ok: "granted" }`, append one `granted` event per distinct command, spawn `/bin/bash` when it exists and `/bin/sh` otherwise, with `["-c", original]`, detached, inheriting stdio, cwd, and env. Forward SIGINT, SIGTERM, and SIGHUP to that process group, wait, `releaseExplicit`, and exit with the child status or `128` plus the signal number. A second release uses the existing receipt retry. On `{ ok: "refused" }` or a thrown admission error, append one `refused` event per command when the append succeeds, write the approved stderr sentence, and exit 75. Map a throw to `lease database unavailable`. Map the three returned reasons through unchanged. Do not spawn. A spawn failure after a grant releases and exits 1; the `granted` events stay. SIGKILL is not caught; the next admission reclaims the dead holder.

The wrapper's admission uses the existing 5 second busy budget. Tests inject spawn, signals, probe, mounts, clock, and process identity.

Run `npm run test:file -- test/lease/exec.test.ts test/lease/explicit.test.ts test/lease/bypass-events.test.ts` and `npm run typecheck`.

### Task 10. Add the idempotent sign-off setup script

**Role:** dev
**Tier:** pool
**Wave:** 5
**Depends on:** Task 8, Task 9
**Files:** scripts/f10-signoff-setup.sh
**Covers:** S14

Add `scripts/f10-signoff-setup.sh`. It is the only setup command. It creates or reuses one directory under `os.tmpdir()` (default `$TMPDIR/maestro-f10-signoff`) and writes a marker file `.f10-signoff` there. It refuses to create or delete anything outside that directory. It does not open a network database, and it does not create accounts or `.maestro/signoff/*.local.json`.

Inside the tree, create separate `home/`, `claude-config/`, `maestro-home/`, and `checkout/` directories. Resolve the worktree that contains this script to an absolute `src/cli/bin.ts` path and export it as `MAESTRO_F10_BIN`. Export `HOME`, `CLAUDE_CONFIG_DIR`, and `MAESTRO_HOME` to those three directories for every command the script prints. Never point them at the user's real `~/.claude` or `~/.maestro`. The script's own seed process uses `MAESTRO_F10_BIN`'s worktree for imports. The sign-off commands do not. `git init` the checkout with `HOME` and `XDG_CONFIG_HOME` inside the temp tree so git does not read the user's config. Write a minimal `.maestro/config.yml` that `loadConfig` accepts, with `workflow.test_command: npm run test:quiet` and `workflow.lease_hook: deny` unless `--strategy grant` is passed. A rerun with no flag sets `deny` again. `--strategy grant` changes only that throwaway file. Add a `package.json` whose `test:quiet` script writes a marker file `f10-should-not-run` in the checkout, so a mistaken grant is visible.

Seed a worker-shaped held lease, not an ancestor holder. The reviewer runs `_lease-hook` from their own shell, so a holder the script starts is not an ancestor of that process. The ancestor rule would make the seeded row invisible on the pass step. Instead:

- Start one long-lived holder (`sleep infinity`, or `tail -f /dev/null` if `sleep` has no `infinity`) and record its pid and `procStart`.
- On a rerun, reuse the process when the pid is alive and `procStart` still matches. `--reset` kills that pid only when `/proc/<pid>` start time still matches the saved value, then removes only the marked temp tree. A recycled pid is not killed. `--reset` on an already-absent tree exits 0.
- With `node`, open the throwaway store through `openStore` and insert one running run `f10-signoff` whose `checkout` and `cwd` are the checkout realpath, plus one attempt `n: 1` with `pid` set to the holder, `ended_at` and `exit_code` unset, and `launched_at` set. Reuse the row on rerun.
- Call `openLease` so `leases.db` is the normal major-1 minor-2 file under the temp `MAESTRO_HOME`. Do not call `admitExplicit` for the seed. Insert one `granted` explicit row with `owner_key` `run:f10-signoff`, `run_id` `f10-signoff`, `attempt_n` 1, `command_key` `npm run test:quiet`, `checkout` equal to `run.checkout`, and `holder_pid`, `holder_start`, and `boot_id` taken from `procStart` and `bootId` in `src/runner/procs.ts`. If `bootId()` returns null, exit non-zero before writing the row. On rerun, update that holder triple in place. The unique explicit identity keeps a second row from appearing.

Print shell exports and ready-to-paste S14 commands so a reviewer can copy them without inventing paths. The exports include `MAESTRO_F10_BIN` (the absolute worktree `src/cli/bin.ts`), `HOME`, `CLAUDE_CONFIG_DIR`, and `MAESTRO_HOME`. Every printed hook and `lease exec` command uses `"$MAESTRO_F10_BIN"` and sets its cwd to the throwaway checkout. Do not print `node src/cli/bin.ts` or any other path relative to that checkout: `src/cli/bin.ts` is not in the throwaway tree. The QA plan's relative `node src/cli/bin.ts` wording is satisfied by these printed absolute commands; leave `qa-plan.md` unchanged. Uncovered steps unset `MAESTRO_RUN_ID`, because the seeded worker grant must not count as a controller ancestor pass. The pass step exports `MAESTRO_RUN_ID=f10-signoff`. The payload `cwd` is the throwaway checkout. Print payloads for `cd x && npm run test:quiet`, a foreground `npm run test:quiet` under grant, and `npm run test:quiet &`. Print the refusal command as `MAESTRO_LEASE_CAPACITY=1 node "$MAESTRO_F10_BIN" lease exec -- npm run test:quiet` with cwd set to that checkout. The seeded width occupies that capacity, so the wrapper must refuse and the marker file must stay absent.

Before finishing, run the script, follow the printed uncovered deny, grant, and background commands, run the capacity-1 refusal and confirm exit 75, the approved stderr sentence, no `wrap:` row, and no marker file, then export `MAESTRO_RUN_ID` and confirm the held command exits 0 with an empty stdout. Each of those commands must use the printed absolute bin with the throwaway checkout as cwd. Run `--reset`, confirm the temp tree is gone, run the script again, and confirm the second run reuses the same contract. Do not start Claude Code or any model CLI.
