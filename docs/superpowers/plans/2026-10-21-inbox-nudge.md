# Inbox Nudge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hooks that tell workers and controllers, once per new message, that a Maestro inbox message is waiting. Workers also get a one-shot Stop block while a fix-request or stop is unread.

**Architecture:**
- A pure function `pendingReminder` in `src/inbox/nudge.ts` decides what to say, and stamps `deliveries.reminded_at` so each message is reminded about only once.
- A fast internal command, `maestro _inbox-pending`, is reached through a new tiny bin entry that skips loading the full CLI. It wraps that function in hook JSON.
- Runtime adapters and the Claude plugin register hooks that call the command.

**Tech Stack:** Node ≥24.16, erasable TypeScript, `node:sqlite`, `node:test`.

**Spec:** `docs/superpowers/specs/2026-10-21-inbox-nudge-design.md`

## Global Constraints

- Erasable TS only (no `enum`/`namespace`/parameter properties). Relative imports end in `.ts`.
- No new dependencies.
- Only `src/config/`, `src/runner/` and the CLI bootstrap read `process.env`. The OpenCode plugin is the documented exception.
- Migrations are append-only `{ id, sql }`. The new id is `2026-10-21-deliveries-reminded`.
- Tests never run a real model CLI or mux. Run the full suite with `npm run test:quiet`, and a single file with `node --test test/<path>.test.ts`.
- The hook never fails loudly: any error, missing DB, non-git cwd or bad stdin means no stdout and exit code 0.
- Reminders never include message bodies.
- Commit trailer, exactly:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01NkGVNBC7GyniEtjyectMBM
  ```

## Review Focus

1. **The controller hook fires in every project the user opens**, including non-git dirs and repos without `.maestro/`. It must be silent, exit 0 and not create a DB. Test it in Task 3.
2. **The maestro plugin loads inside `claude -p` workers too.** With `MAESTRO_RUN_TOKEN` set, `--controller` must print nothing. Test it in Task 3.
3. **A message read before its reminder fires** (delivered via `inbox`/`wait`) must not trigger a stale reminder or a Stop block. Test it in Task 2.
4. **Two hooks race** (parallel tool calls). The worst case is a duplicate reminder, never a crash: SQLITE_BUSY means silent exit 0. Pin it with a test where the store throws, in Task 3.
5. **The Stop hook must not loop.** With `stop_hook_active: true` it prints nothing, even with an unread fix-request. Test it in Task 3.

---

### Task 1: `reminded_at` on deliveries

**Files:**
- Modify: `src/store/migrations.ts` (append), `src/store/store.ts` (`Delivery` type), `src/store/sqlite.ts` (`DELIVERY_COLS`, the `deliveries()` select and mapping)
- Test: `test/store/inbox-tables.test.ts`, `test/store/migrations.test.ts`

**Interfaces:**
- Produces:
  - `Delivery.reminded_at?: number`, returned by `store.deliveries(...)`.
  - `store.casDelivery(id, recipient, states, { reminded_at })` works.

- [ ] **Step 1:** Write a failing test, `reminded_at round-trips through casDelivery and deliveries()`: insert a message to `r1`, then `casDelivery(id, "r1", ["sent"], { reminded_at: 5 })` returns `true`, and `deliveries({recipient:"r1"})[0].reminded_at === 5`. A fresh delivery has `reminded_at === undefined`. Add an assertion to the migrations test that the last migration id is `2026-10-21-deliveries-reminded`.
- [ ] **Step 2:** Run `node --test test/store/inbox-tables.test.ts test/store/migrations.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Append `{ id: "2026-10-21-deliveries-reminded", sql: "ALTER TABLE deliveries ADD COLUMN reminded_at INTEGER;" }`. Add `reminded_at` to the type, `DELIVERY_COLS`, the select and the mapping (null becomes undefined).
- [ ] **Step 4:** Re-run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `Add deliveries.reminded_at for inbox reminders`.

### Task 2: `pendingReminder` logic

**Files:**
- Create: `src/inbox/nudge.ts`
- Test: `test/inbox/nudge.test.ts`

**Interfaces:**
- Consumes: Task 1's `reminded_at`, plus `Who` from `src/inbox/inbox.ts`.
- Produces:
  ```ts
  export type Reminder = { text: string; blockStop: boolean };
  export function pendingReminder(store: Store, who: Who, o: { now: number; checkout?: string; event: "PostToolUse" | "UserPromptSubmit" | "Stop" }): Reminder | undefined;
  ```

**Semantics:**
- **Pending set.**
  - Worker `runId`: deliveries to `runId` in state `sent`.
  - Controller: deliveries to `controller` in state `sent`, plus `question` deliveries in `delivered`. Only messages whose `run_scope` run has `checkout === o.checkout` count. If `o.checkout` is undefined, the controller pending set is empty.
- Call `expireOverdue(store, now)` first, so expired questions don't count.
- **`PostToolUse`/`UserPromptSubmit`.**
  - If no pending delivery has `reminded_at === undefined`, return `undefined`.
  - Otherwise stamp every pending delivery's `reminded_at = now` (CAS from its current state, inside `store.tx`) and return the text with `blockStop: false`.
- **`Stop`** (workers only; return `undefined` for the controller).
  - Return `{ text, blockStop: true }` when the pending set has a `fix-request` or `stop`. `text` is the worker reminder.
  - Do not stamp anything. Ignore `reminded_at`.
- **Copy (exact).** Kinds are pluralized by adding `s` (`note`→`notes`, `fix-request`→`fix-requests`, `question`→`questions`). Groups are listed in order of first appearance (oldest first).
  - Worker: `` Maestro: 2 unread messages from your controller (1 fix-request, 1 note). Call the maestro `inbox` tool now. `` With one message, write `1 unread message`.
  - Controller: `` Maestro: 3 pending messages from your workers (1 question from dev-abc, 2 notes from reviewer-def). Call the maestro `inbox` tool, then `answer` any questions. `` Groups are by (kind, sender). With one message, write `1 pending message`.
  - Stop reason: the worker text, plus ` Do this before you finish.`

- [ ] **Step 1: Write failing tests** with `openStore(tmpDb())` as in `test/inbox/inbox.test.ts`, seeding runs and using `send`/`askQuestion`:
  - `silent when nothing is pending`
  - `reminds once per new message`: a controller `send` note to run R gives exactly `Maestro: 1 unread message from your controller (1 note). Call the maestro \`inbox\` tool now.`, and a second call gives `undefined`.
  - `a newer message reminds again and counts all pending`: after the first reminder, a fix-request makes the text say `2 unread messages … (1 note, 1 fix-request)`.
  - `delivered messages never remind`: `readInbox` before the hook gives `undefined` (Review Focus 3).
  - `Stop blocks only for fix-request or stop`: a note alone gives `undefined`; a fix-request gives `blockStop: true` with text ending `Do this before you finish.`; after `readInbox` it gives `undefined`.
  - `Stop does not consume the reminder`: Stop, then PostToolUse, still reminds.
  - `controller counts only runs from its checkout`: runs in `/a` and `/b` each ask a question; `checkout: "/a"` mentions only the `/a` run; with no checkout it gives `undefined`.
  - `controller keeps counting an open question until answered`: after a reminder, a new note reminds again and counts `1 question` and `1 note`; after `answer`, the question is gone.
- [ ] **Step 2:** Run `node --test test/inbox/nudge.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `pendingReminder` per the semantics above.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** Commit: `Add pendingReminder for inbox nudges`.

### Task 3: `_inbox-pending` command and fast bin entry

**Files:**
- Create: `src/inbox/nudge-cli.ts`, `src/cli/bin.ts`
- Modify:
  - `package.json`: `"bin": { "maestro": "dist/cli/bin.js" }`.
  - `src/cli/context.ts`: export `BIN_FILE` next to `MAIN_FILE`, same `.ts`/`.js` logic.
- Test: `test/cli/inbox-pending.test.ts`

**Interfaces:**
- Consumes: `pendingReminder` (Task 2), `findMainCheckout` (`src/config/checkout.ts`), `openStore`.
- Produces:
  ```ts
  // src/inbox/nudge-cli.ts
  export type NudgeIo = { stdout: { write(s: string): unknown }; stdin: AsyncIterable<Uint8Array | string>; env: Record<string, string>; cwd: string; now?: () => number; openStore?: (path: string) => Store };
  export async function runInboxPending(args: string[], io: NudgeIo): Promise<0>;
  // src/cli/context.ts
  export const BIN_FILE: string;
  ```
- Args: `--event PostToolUse|UserPromptSubmit|Stop`, one of `--run <id>` | `--controller`, and optional `--format json|text` (default `json`). Parse by hand; a bad arg means silent exit 0.

**Behaviour:**
1. Read all of stdin and `JSON.parse` it. On failure, use `{}`. Take `cwd` from the payload (string) or else `io.cwd`, and `stop_hook_active === true`.
2. `--controller` with `io.env.MAESTRO_RUN_TOKEN` set returns silently.
3. Find the main checkout with `findMainCheckout(cwd)`; it throws outside git, which means silent. If `<main>/.maestro/maestro.db` doesn't exist, return silently: never create a DB.
4. For `--controller`, set `checkout` to `git rev-parse --show-toplevel` in `cwd`.
5. Stop with `stop_hook_active` returns silently before opening the store.
6. Call `pendingReminder`.
   - `json`: Stop with `blockStop` prints `{"decision":"block","reason":text}`. Other events print `{"hookSpecificOutput":{"hookEventName":event,"additionalContext":text}}`.
   - `text`: prints `text\n` (non-Stop events only).
7. Wrap everything in try/catch. Always return 0. Close the store.

`src/cli/bin.ts` holds the process bootstrap:
- If `process.argv[2] === "_inbox-pending"`, it dynamically imports `../inbox/nudge-cli.ts` and calls `runInboxPending` with `process.stdin`, the env, the cwd and `process.stdout`.
- Otherwise it dynamically imports `./main.ts` and runs `main(...)` exactly as main.ts's own bootstrap does.
- main.ts's bootstrap stays, so `node main.js` still works.

- [ ] **Step 1: Write failing tests** calling `runInboxPending` with an in-memory stdin and a temp git repo containing `.maestro/maestro.db` (follow the temp-repo helpers in `test/helpers`):
  - `prints PostToolUse additionalContext JSON for a worker`: parse stdout and assert the `hookSpecificOutput` shape and the exact Task 2 text.
  - `Stop prints decision block for an unread fix-request`
  - `Stop is silent when stop_hook_active` (Review Focus 5)
  - `--format text prints the bare line`
  - `--controller is silent when MAESTRO_RUN_TOKEN is set` (Review Focus 2)
  - `--controller scopes to the payload cwd toplevel`
  - `silent in a non-git dir and in a repo without .maestro, and creates no DB` (Review Focus 1): assert `existsSync(.maestro/maestro.db) === false` afterwards.
  - `silent on garbage stdin and unknown args`
  - `silent when the store throws`: pass an `openStore` that throws `SQLITE_BUSY` (Review Focus 4).
  - `bin.ts runs _inbox-pending without loading main.ts`: spawn `node src/cli/bin.ts _inbox-pending --event PostToolUse --run x` in a non-git temp dir with stdin `{}`. Expect exit 0 and empty stdout.
- [ ] **Step 2:** Run `node --test test/cli/inbox-pending.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `nudge-cli.ts`, `bin.ts`, `BIN_FILE` and the package.json bin change.
- [ ] **Step 4:** Re-run. Expected: PASS. Then `npm run typecheck` and `npm run build`, and check that `time node dist/cli/bin.js _inbox-pending --event PostToolUse --run x < /dev/null` takes under 100 ms here.
- [ ] **Step 5:** Commit: `Add _inbox-pending hook command with a fast bin entry`.

### Task 4: Claude and Codex worker hooks

**Files:**
- Modify:
  - `src/runtimes/runtime.ts`: `CommandSpec.inboxNudge?: string[]`.
  - `src/runtimes/claude.ts`: `sandboxSettings`.
  - `src/runtimes/codex.ts`: `rest`.
  - `src/dispatch/launch.ts`: `buildAttempt`.
- Test: `test/runtimes/claude.test.ts`, `test/runtimes/codex.test.ts`, `test/dispatch/launch-wait.test.ts`

**Interfaces:**
- Consumes: `BIN_FILE` (Task 3).
- Produces: `spec.inboxNudge = [ctx.self[0]!, BIN_FILE, "_inbox-pending", "--run", run.id]`, set in `buildAttempt` next to `agentEvent`. The runtimes append `"--event", E`.

- [ ] **Step 1: Write failing tests:**
  - Claude: with `inboxNudge: ["node","/b.js","_inbox-pending","--run","r1"]`, the parsed `--settings` JSON has `hooks.PostToolUse[0].hooks[0].command === shellQuoteArgv([...nudge,"--event","PostToolUse"])`, the same for `Stop`, and still has `SubagentStart`. Without `inboxNudge`, there is no `PostToolUse`/`Stop`.
  - Codex: argv contains `-c` then ``hooks.PostToolUse=[{hooks=[{type="command",command=${q(shellQuoteArgv([...nudge,"--event","PostToolUse"]))}}]}]``, and likewise `hooks.Stop`. Without `inboxNudge` it has neither. Use the same `q` as the existing SubagentStart assertion.
  - Launch: the attempt's argv/settings for a claude run contain `_inbox-pending` and `--run <run.id>`.
- [ ] **Step 2:** Run the three files. Expected: FAIL.
- [ ] **Step 3:** Implement. In Claude, build the `hooks` object from whichever of `agentEvent` and `inboxNudge` are set.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** Commit: `Install inbox nudge hooks for Claude and Codex workers`.

### Task 5: OpenCode worker reminder

**Files:**
- Modify: `src/runtimes/opencode.ts`, `src/runtimes/opencode-plugin/index.ts`
- Test: `test/runtimes/opencode.test.ts`, `test/runtimes/opencode-plugin.test.ts`

**Interfaces:**
- Consumes: `spec.inboxNudge` (Task 4).
- Produces:
  - Env `MAESTRO_INBOX_NUDGE = JSON.stringify(spec.inboxNudge)`, set beside `MAESTRO_AGENT_EVENT`. The plugin is also loaded when only `inboxNudge` is set.
  - In the plugin:
    ```ts
    export async function inboxNudgeText(prefix: string | undefined, exec?: (file: string, args: string[]) => Promise<string>): Promise<string>;
    ```
    It returns trimmed stdout of `[...prefix, "--event", "PostToolUse", "--format", "text"]` run with `execFile` (no shell), or `""` on any error or a bad prefix.

- [ ] **Step 1: Verify the hook API.** Find how an opencode 2.1.1 plugin observes a finished tool call and changes what the model sees. Start from the existing `setup(ctx)` plugin shape and the `"tool.after"` string in the binary; the v1 equivalent was `"tool.execute.after"(input, output)` with a mutable `output.output`. Record the finding in a comment in the plugin.
  - If no supported hook can append text, skip Steps 3–4's plugin wiring. Keep only `inboxNudgeText` and its tests, and add a line saying OpenCode workers get no reminder to the docs in Task 6.
- [ ] **Step 2: Write failing tests:**
  - `opencode.test.ts`: env has `MAESTRO_INBOX_NUDGE` when `inboxNudge` is set.
  - `opencode-plugin.test.ts`:
    - `inboxNudgeText` returns the injected exec stdout, and calls it with argv ending `--format text`;
    - it returns `""` when exec rejects and when the prefix is malformed;
    - if a hook was found in Step 1, the hook appends `"\n\n" + text` to the tool output when the text is non-empty and leaves it unchanged when empty.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run both files. Expected: PASS.
- [ ] **Step 5:** Commit: `Remind OpenCode workers of waiting inbox messages`.

### Task 6: Controller plugin hook and docs

**Files:**
- Create: `plugin/hooks/hooks.json`
- Modify:
  - `plugin/.claude-plugin/plugin.json`: add `"hooks": "./hooks/hooks.json"` only if Claude Code doesn't auto-discover `hooks/hooks.json`. Check the current plugin docs; auto-discovery is the default.
  - `src/inbox/framing.ts` (`ROLE_PREAMBLE`)
  - `plugin/skills/maestro-dispatch/SKILL.md`
- Test: `test/skills.test.ts` (or a new `test/plugin-hooks.test.ts`), `test/inbox/framing.test.ts` if it pins the preamble

**Interfaces:**
- `hooks.json`:
  ```json
  {"hooks":{
    "PostToolUse":[{"hooks":[{"type":"command","command":"maestro _inbox-pending --controller --event PostToolUse","timeout":10}]}],
    "UserPromptSubmit":[{"hooks":[{"type":"command","command":"maestro _inbox-pending --controller --event UserPromptSubmit","timeout":10}]}]
  }}
  ```

- [ ] **Step 1: Write failing tests:**
  - `hooks.json` parses;
  - both events' commands contain `_inbox-pending --controller`;
  - there is no `Stop` entry;
  - `ROLE_PREAMBLE` contains `may remind you`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Create `hooks.json` and make the doc edits:
  - Append to `ROLE_PREAMBLE`: ``Maestro may remind you that a message is waiting; when it does, call `inbox`.``
  - In maestro-dispatch, add a short paragraph: the controller gets a one-time reminder after a tool call or prompt when its own runs (runs whose checkout is this worktree) have questions or messages waiting; respond with `inbox`/`answer`. Workers are reminded of your `send`s, and a worker with an unread fix-request or stop is asked once to read it before finishing.
- [ ] **Step 4:** Run the tests, then `npm run test:quiet`. Expected: all PASS.
- [ ] **Step 5:** Commit: `Add controller inbox reminder hook and document nudges`.
