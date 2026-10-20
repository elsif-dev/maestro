# Maestro mux agents: design (spec 2.1)

Status: design approved in conversation 2026-10-19; awaiting written-spec
review. This spec extends spec 2 (`2026-10-19-maestro-inbox-design.md`)
and replaces its "Mux agent registration" section.

## Goal

The multiplexer should know about every agent Maestro spawns:

- **Identity.** Each dispatched worker appears as a named agent of its
  runtime (`claude`, `codex` or `opencode`), not an anonymous one.
- **State.** It shows whether that agent is working or blocked on a
  question.
- **Notifications.** The developer is told when:
  - a worker starts;
  - a worker asks a question;
  - a worker finishes;
  - a worker spawns its own native subagent.

**Done means:**
- the automated tests below pass;
- the verification probe shows each runtime's subagent hook reaching
  Maestro;
- a live run shows the identity, the states and all four notifications in
  cmux.

## Facts this design rests on (verified 2026-10-19, new noun-first cmux)

These are the observed behaviours, with the cmux command for each.

| Fact | Command |
|---|---|
| Registers the terminal as an agent with `extra.agent = <src>` and `source: "hook"`. The first registration on a terminal sets its identity; later sources are ignored. | `cmux agent hook emit --source <claude\|codex\|opencode> --event <native event> --terminal <id>` |
| Once a terminal is hook-registered, `--source socket` state reports are **ignored**. So the two sources cannot be combined, and the socket reports from spec 2's Task 11 are removed. | `cmux agent report …` |
| Creates a notification (default level `info`). | `cmux notification create --title <t> --body <b> [--level …]` |

How native events map to agent states:

| Runtime | `idle` | `working` | `blocked` | Agent removed |
|---|---|---|---|---|
| Claude | `SessionStart`, `Stop` | `UserPromptSubmit`, `PreToolUse`, `Notification` | `PermissionRequest` | `SessionEnd` |
| Codex | `SessionStart`, `Stop` | `UserPromptSubmit` | `PermissionRequest` | `SessionEnd` |
| OpenCode | `session.created`, `session.idle` | none found in the probe | `permission.asked` | not probed (see "Verification first") |

## Design

### One entry point: `maestro _agent-event`

There is a new hidden command,
`maestro _agent-event <run>/<n> <event> [--detail <text>]`. It:

1. loads the attempt;
2. builds that attempt's mux from `attempt.mux`;
3. calls `mux.agentEvent(ref, {source: attempt.runtime, event})`;
4. for a subagent event, also calls `mux.notify`.

It always exits 0, so a hook can never fail a worker. Runtime hooks and
plugins call only this command and never call cmux directly, which keeps
everything multiplexer-agnostic. Under `none` it does nothing.

### Multiplexer interface

`reportAgent(ref, state)` and its `AgentState` type are removed, and
replaced by:

```ts
agentEvent?(ref: unknown, e: { source: Runtime; event: string }): Promise<void>
notify?(ref: unknown, n: { title: string; body: string; level: "info" | "warning" | "error" }): Promise<void>
capabilities: Set<"agent" | "notify" | …>
```

cmux implements them as `agent hook emit --source <e.source> --event
<e.event> --terminal <ref.surface>` and `notification create --title
--body --level`. Errors are swallowed.

### Runner lifecycle (replaces the socket reports)

The runner keeps its existing behaviour: ordered reports, the wait for a
late pane ref, and the best-effort crash path. What it sends changes:

| Moment | Event sent |
|---|---|
| Spawn | `SessionStart`, then `UserPromptSubmit` (identity, then `working`) |
| Run becomes `input_required` | `PermissionRequest` for Claude and Codex, `permission.asked` for OpenCode (`blocked`) |
| Question answered or expired | `UserPromptSubmit` (`working`) |
| Worker exits | `SessionEnd` (the agent is removed; the finish notification covers the outcome) |
| Crash | `SessionEnd`, best effort; replaces spec 2's `unknown` |

### Notifications

They are raised through `mux.notify`, from the attempt's mux. All are
best effort.

| When | Raised from | Title | Body | Level |
|---|---|---|---|---|
| Worker hosted | `hostAttempt` | `maestro` | `<role>@<tier> started: <label>` | `info` |
| Question opens | Inbox `askQuestion`, on its CLI and worker-server callers | `maestro: <role> asks` | First line of the question, ≤120 chars, control characters stripped | `warning` |
| Run concluded | Conclusion in `wait.ts`. The notify call runs **after** the conclusion transaction commits, never inside it. | `maestro: <role> <status>` | First line of the result, ≤120 chars | `info` for `done`, `error` for every other status |
| Native subagent started | `_agent-event … SubagentStart --detail <type>` | `maestro: <role> spawned a subagent` | The subagent type or description, ≤120 chars | `info` |

### Native subagent hooks, per runtime

The worker env gains `MAESTRO_AGENT_EVENT`, which holds the exact argv
prefix for `_agent-event` with this attempt's `<run>/<n>` as a JSON array.
It is added to the worker env allowlist.

- **Claude:** the per-run `--settings` JSON gains
  `hooks.SubagentStart = [{hooks:[{type:"command", command:"<node> <main> _agent-event <run>/<n> SubagentStart --detail \"$CLAUDE_SUBAGENT_TYPE\""}]}]`.
  Use the exact variable name or stdin field the probe finds. Claude runs
  hooks outside its sandbox.
- **Codex:**
  - Every Codex worker now gets `--enable hooks
    --dangerously-bypass-hook-trust`. This is the developer's explicit
    decision (2026-10-19); before it, the flags came only with the
    `hooks` grant.
  - A per-run hooks config adds a `SubagentStart` command hook with the
    same `_agent-event` call. The probe establishes how a per-run hooks
    file is given to `codex exec` (`-c hooks…` or a file).
  - `--dangerously-bypass-approvals-and-sandbox` stays forbidden.
- **OpenCode:**
  - Maestro ships `src/runtimes/opencode-plugin.ts`, built to
    `dist/runtimes/opencode-plugin.js`.
  - It is listed in `OPENCODE_CONFIG_CONTENT`'s `plugin` array.
  - On OpenCode's subagent/task event (the probe finds the name), it runs
    `$MAESTRO_AGENT_EVENT SubagentStart --detail <agent>`.

## Verification first

The plan's first task is a live probe on each runtime, using the cheapest
or free tier, of a worker that spawns one subagent. It records:

1. Whether the subagent hook or plugin fires in headless mode, and the
   exact event name and payload field carrying the subagent type.
2. How Codex takes a per-run hooks config.
3. The OpenCode event that maps to `working` (if any) and the one that
   ends an agent (if any).
4. That `_agent-event` reached Maestro, using a probe stub.

The results go in `docs/research/2026-10-19-mux-agents-verification.md`.
The adapters follow them, and anything that differs from this spec is
recorded there.

## Errors

| Case | Result |
|---|---|
| Hook or plugin fails | The worker never fails because of it (`_agent-event` always exits 0) |
| Notification or `agentEvent` fails | Swallowed |
| `_agent-event` with an unknown attempt | Exits 0, prints nothing |
| Mux has no `agent` or `notify` capability | No calls are made |

## Testing

- **Fake cmux:**
  - Gains `agent hook emit`, applying the identity rule (first
    registration wins) and the event-to-state map above.
  - Socket reports on a hook-registered terminal are ignored.
  - Gains `notification create` and `notification list`.
- **Runner:**
  - The event sequence `SessionStart`, `UserPromptSubmit`,
    `PermissionRequest`, `UserPromptSubmit`, `SessionEnd` for an
    ask/answer run on each runtime, using OpenCode's names for OpenCode.
  - The resulting fake states are `idle`, `working`, `blocked`,
    `working`, then removed.
  - Identity equals the runtime.
- **Notifications:**
  - One each for start, question and finish, with the exact titles,
    bodies and levels in the table above.
  - The finish notification is sent after the conclusion commits: a
    failing notify does not roll back the conclusion.
- **`_agent-event`:**
  - It forwards to the attempt's mux.
  - A subagent event raises the notification.
  - An unknown attempt exits 0.
  - Under `none`, no calls are made.
- **Adapters:**
  - Exact argv and settings for the Claude hook, the Codex hooks flags
    and config, and the OpenCode plugin entry.
  - Codex always carries `--enable hooks --dangerously-bypass-hook-trust`,
    and never `--dangerously-bypass-approvals-and-sandbox`.
- **Plugin:** a unit test drives the OpenCode plugin's handler with a
  fake `$`, and checks that it runs the `_agent-event` command.
- **Live check:** dispatch one worker per runtime that spawns a subagent.
  `cmux agent list` shows the runtime name and the states, and
  `cmux notification list` shows all four notifications.
