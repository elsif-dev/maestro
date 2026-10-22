# Inbox nudge hooks

Agents learn about a waiting Maestro message only if they happen to call `inbox` (or `wait`, for a controller). This feature adds hooks that tell an agent once when a new message arrives, so a worker doesn't finish while ignoring a controller `send`, and a controller doesn't miss a worker's question.

## Decisions

- **Point, don't deliver.** The reminder names counts, kinds and senders and tells the agent to call `inbox`. It never includes bodies, so `inbox` stays the only thing that marks messages delivered and frames untrusted text.
- **Remind once per message.** An append-only migration adds `deliveries.reminded_at`. A reminder fires only when some pending delivery has `reminded_at IS NULL`, and it then stamps every pending delivery for that recipient. Later tool calls stay silent until another message arrives.
- **Worker Stop hook: block once.** While an unread (`sent`) `fix-request` or `stop` is addressed to the worker, its Stop hook returns `{"decision":"block","reason":…}`, unless the hook input has `stop_hook_active: true`. The block is independent of `reminded_at`. It cannot loop: the stop after a block carries `stop_hook_active`, and calling `inbox` marks the message delivered. Notes and answers never block.
- **Controller scoping by checkout.** The controller hook takes `cwd` from the hook input, resolves its git toplevel, and counts only messages to `controller` whose `run_scope` run has `checkout` equal to that toplevel. Runs launched with a per-run worktree record that worktree as `checkout` and are not matched in v1. This repo's roles don't use per-run worktrees.
- **Silent on anything unexpected.** No pending messages, an unknown run, a missing DB, bad stdin or any error all mean no output and exit 0, like `_agent-event`.

## Components

### 1. `maestro _inbox-pending` (internal command)

```
maestro _inbox-pending --event PostToolUse|Stop|UserPromptSubmit (--run <runId> | --controller) [--format json|text]
```

- Reads the hook JSON on stdin for `cwd` and `stop_hook_active`. A missing or invalid payload counts as `{}`.
- `--run` checks recipient `<runId>`. `--controller` checks recipient `controller`, scoped as described above. With `--controller`, if `MAESTRO_RUN_TOKEN` is set in `io.env` the command exits silently. The user's maestro plugin also loads inside `claude -p` workers, and their cwd is the same checkout.
- The pending set for a worker is deliveries in state `sent`. For the controller it is `sent` deliveries plus open questions (`sent` or `delivered`) that have not been reminded.
- **`--format json`** (default) is the Claude/Codex hook output:
  - PostToolUse and UserPromptSubmit print `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"<text>"}}`.
  - Stop prints the `decision: block` object, or nothing.
- **`--format text`** prints the bare reminder line (for OpenCode).
- Reminder text:
  - Worker: `Maestro: 2 unread messages from your controller (1 fix-request, 1 note). Call the maestro \`inbox\` tool now.`
  - Controller: `Maestro: 3 pending messages from your workers (1 question from dev-abc, 2 notes from reviewer-def). Call the maestro \`inbox\` tool, then \`answer\` any questions.`
- **Speed.** It runs on every tool call, so it must not load the full CLI, which takes about 270 ms today. The bin entry short-circuits `_inbox-pending` to a light module, `src/inbox/nudge-main.ts`, which imports only `config/checkout.ts`, `store` and `inbox/nudge.ts`. That module finds the main checkout, opens `<main>/.maestro/maestro.db` and runs one read query, plus one update when it reminds. Target: under 100 ms.
- **Logic.** The query and stamping live in `src/inbox/nudge.ts` as `pendingReminder(store, who, { checkout?, now }) → { text, blockStop } | undefined`. They are unit-tested against an in-memory store.

### 2. Worker hooks (`src/runtimes/*`, in `buildAttempt`)

`CommandSpec` gains `inboxNudge?: string[]`, which is `[...ctx.self, "_inbox-pending", "--run", run.id]`, built next to `agentEvent`.

- **Claude:** `sandboxSettings` adds `PostToolUse` and `Stop` hooks to the settings JSON beside `SubagentStart`, each running `shellQuoteArgv([...inboxNudge, "--event", E])`.
- **Codex:** add `-c hooks.PostToolUse=[…]` and `-c hooks.Stop=[…]` beside the existing `hooks.SubagentStart`. Codex accepts the same JSON output: `hookSpecificOutput.additionalContext` on PostToolUse, and `decision: "block"` with `reason` on Stop, gated by `stop_hook_active`. `--enable hooks --dangerously-bypass-hook-trust` is already passed.
- **OpenCode:** the plugin gets the prefix via a new env var, `MAESTRO_INBOX_NUDGE`, set the way `MAESTRO_AGENT_EVENT` is.
  - On a tool-after hook it runs `[...prefix, "--event", "PostToolUse", "--format", "text"]` with `execFile` (no shell) and appends any stdout to the tool output the model sees.
  - The exact v2 plugin hook name and shape (`tool.after` in opencode 2.1.1) must be verified during implementation.
  - If no hook can inject text, OpenCode workers go without the reminder and the docs say so. There is no OpenCode Stop block.

### 3. Controller plugin hook

- Add `plugin/hooks/hooks.json` with `PostToolUse` and `UserPromptSubmit` entries running `maestro _inbox-pending --controller --event <E>` (`maestro` on PATH, like `.mcp.json`).
- Register it in `plugin/.claude-plugin/plugin.json` if the plugin manifest needs an explicit `hooks` field.
- No Stop hook for controllers: they are interactive.

### 4. Docs

- Add one sentence to `ROLE_PREAMBLE`: Maestro may remind you that a message is waiting; when it does, call `inbox`.
- Add a short paragraph to `plugin/skills/maestro-dispatch` about the controller reminder and that it is scoped to the current checkout.

## Testing (test first)

- `nudge.ts`:
  - nothing pending gives `undefined`;
  - a new message gives text once, and the second call is silent;
  - another message reminds again;
  - only fix-request and stop set `blockStop`;
  - controller scoping excludes runs from other checkouts;
  - questions count until answered.
- Command:
  - JSON shape per event;
  - Stop is silent with `stop_hook_active`;
  - `--controller` is silent when `MAESTRO_RUN_TOKEN` is set;
  - garbage stdin gives exit 0 and no output.
- Runtimes: the Claude settings JSON, Codex argv and OpenCode env include the new hooks only when `inboxNudge` is set.
- OpenCode plugin: the handler appends stdout with an injected `execFile`, and errors are swallowed.
- Plugin: `hooks.json` parses and names `_inbox-pending --controller`.
- Migration: the new id is appended and existing ids are unchanged.
- No test runs a real model CLI or mux.

## Out of scope

- Delivering bodies in the hook.
- Scoping the controller for per-run-worktree runs.
- Push notifications through the mux. The herdr/cmux notify path is separate.
