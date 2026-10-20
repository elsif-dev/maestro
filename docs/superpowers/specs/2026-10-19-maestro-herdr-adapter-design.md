# Maestro herdr adapter: design (spec 2.2)

Status: design approved in conversation 2026-10-19; awaiting written-spec
review. This spec builds on spec 2.1
(`2026-10-19-maestro-mux-agents-design.md`) and targets its
`Multiplexer` interface (`agentEvent`, `notify`), not `reportAgent`.

## Goal

Maestro can host its workers in [herdr](https://herdr.dev), a terminal
workspace manager for coding agents, the same way it hosts them in cmux:

- `multiplexer: herdr` in config, `--mux herdr` on the CLI and
  `mux: "herdr"` in the MCP tools.
- Workers run in herdr panes. Maestro knows whether each pane is alive and
  can close or label it.
- Each worker shows up as a herdr agent of its runtime with a live state,
  and spec 2.1's notifications show up as herdr notifications.

**Done means:**
- the automated tests below pass;
- a live run from inside herdr shows one worker per runtime in a
  `workers` tab of the dispatcher's workspace, as a herdr agent named
  after its runtime, moving through `working` and `blocked`, then released.

## Order of work on this branch

1. Execute the spec 2.1 plan
   (`docs/superpowers/plans/2026-10-19-maestro-mux-agents.md`) unchanged,
   on cmux.
2. Then implement this spec on top of it, with its own plan.

## Facts this design rests on (herdr 0.9.1, probed 2026-10-19)

| Fact | Command |
|---|---|
| Opens a shell pane next to `<pane>` and returns `.result.pane` (`pane_id`, `tab_id`, `workspace_id`, `terminal_id`). | `herdr pane split <pane> --direction right --cwd <dir> --no-focus` |
| Creates a tab whose `.result.root_pane` is a shell pane. | `herdr tab create --workspace <ws> --label <l> --cwd <dir> --no-focus` |
| Creates a workspace (`.result.workspace`, `.result.tab`, `.result.root_pane`). There are no correlation keys, so a workspace is found again by its label in `workspace list`. | `herdr workspace create --label <l> --cwd <dir> --no-focus` |
| Types the command and Enter into the pane's shell. With `exec`, the pane closes when the process exits. | `herdr pane run <pane> "exec …"` |
| Lists live panes with their `terminal_id`. A pane moved to another tab gets a new `pane_id`. | `herdr pane list [--workspace <ws>]` |
| Missing pane: exit 1, `{"error":{"code":"pane_not_found",…}}`. | `herdr pane get\|close <pane>` |
| No server: exit 1, `{"error":{"code":"server_not_running",…}}`. | any command with `--session <s>` |
| Makes the pane an agent of kind `<agent>` in state `<s>` (`idle\|working\|blocked\|unknown`). It appears in `agent list`. | `herdr pane report-agent <pane> --source maestro --agent <agent> --state <s>` |
| Removes that agent. | `herdr pane release-agent <pane> --source maestro --agent <agent>` |
| Sets the pane's label. | `herdr pane rename <pane> <label>` |
| Shows a notification. If the user disabled them it returns `{"shown":false,"reason":"disabled"}` with exit 0. | `herdr notification show <title> --body <b> --sound none\|done\|request` |
| Inside a herdr pane the env carries `HERDR_ENV=1`, `HERDR_SESSION`, `HERDR_WORKSPACE_ID`, `HERDR_TAB_ID`, `HERDR_PANE_ID` and `HERDR_SOCKET_PATH`. | — |

## Design

### Wiring

- `src/mux/mux.ts` exports `type MuxName = "none" | "cmux" | "herdr"`,
  and `Multiplexer.name` uses it.
- The five places that hard-code `"none" | "cmux"` use `MuxName`: the
  config schema (`multiplexer`), `parseMux` and the usage text in
  `src/cli/args.ts`, the MCP `dispatch` and `resume` tools, `launch.ts`
  (`resolveMux`, `LaunchOpts.mux`) and `run.ts` (the attempt's own mux).
- `muxFor("herdr", …)` returns `herdrMux({ env, store, runsDir })`.
- New files: `src/mux/herdr.ts` and `src/mux/herdr-errors.ts`.

### Pane ref

```ts
export type HerdrRef = { session: string | null; workspace: string; tab: string; pane: string; terminal: string };
```

- `session` is `env.HERDR_SESSION` when `host()` runs, or `null` when the
  dispatcher is not inside herdr.
- Every herdr call passes `--session <session>` when it is non-null, and
  leaves the flag out when it is null (herdr's default session). The call
  env is the adapter's env with every `HERDR_*` key removed. So the
  runner and the `_agent-event` hook processes, which run with the
  worker's allowlisted env, all reach the same server.
- `terminal` is the stable key. A pane can be moved, which changes its
  `pane_id`. Every method that acts on a pane first resolves the current
  `pane_id` by finding `terminal` in `pane list`. If the terminal is not
  listed, the pane is gone.

### `host()`

1. **Workspace.** If `env.HERDR_WORKSPACE_ID` is set and appears in
   `workspace list`, use it. Otherwise use the workspace labelled
   `maestro`, creating it with `workspace create --label maestro --cwd
   <h.cwd> --no-focus` if it does not exist. Maestro never starts or stops
   a herdr server. If none is running, `host()` throws `MuxUnavailable`.
2. **Slot.** Call `store.panes.claim` with the namespace
   `herdr:<session ?? "default">:<workspace>` as its `mux` key (and the
   same key for `release`). This counts panes per workspace without any
   store change. Screens are tabs labelled `workers`, `workers-2`, …,
   with at most 4 panes each, as with cmux.
   - `listLive` lists the workspace's panes in tabs whose label matches
     `^workers(-\d+)?$` and returns them as `LivePane`s.
   - There is no `reuse`. The pane closes with its runner, so a concluded
     run never leaves a live pane behind.
3. **Create.** In `create(screen)`:
   - If the workspace has no tab labelled `screen`, call `tab create
     --workspace <ws> --label <screen> --cwd <h.cwd> --no-focus` and
     use its root pane.
   - Otherwise split the newest pane of the lowest-numbered tab with that
     label: `pane split <pane> --direction right --cwd <h.cwd>
     --no-focus`.
   - A workspace created in step 1 keeps its root tab as a plain shell.
     Workers always go in `workers` tabs, as in any other workspace.
4. **Launch.** Write `<runsDir>/<run>.<n>.launch.sh` with mode `0600`:

   ```sh
   rm -- "$0"
   exec env -i 'K=V' … 'argv0' 'argv1' …
   ```

   Every word is single-quoted, with `'` written as `'\''`. Then run
   `pane run <pane> "exec sh '<path>'"`. Only the path is typed into the
   shell, so no env value reaches the screen, scrollback, shell history
   or herdr's argv. The runner replaces the shell, so the pane closes
   when the runner exits. If `pane run` fails, `host()` deletes the
   script itself.
5. **Ref.** Resolve to the `HerdrRef` of the pane the runner was started
   in.

**Known gap:** herdr has no correlation keys. Two dispatchers that both
find no `workers` tab at the same moment can each create one. Later
splits always pick the lowest-numbered tab with that label, so the
second tab only looks untidy and is never wrong.

### `alive`, `close` and `label`

- **`alive(ref)`:** `pane list --workspace <ref.workspace>`. Returns true
  if `ref.terminal` is listed. If it is not, it falls back to an
  unscoped `pane list`, because the pane may have moved to another
  workspace, and returns false only when the terminal is not there
  either. `server_not_running`, a timeout or an unclassified error throws
  `MuxUnavailable`. A malformed ref throws `MuxUnavailable`, as cmux
  does.
- **`close(ref)`:** resolve the pane, then `pane close <pane>`, returning
  `"closed"`. A missing terminal or `pane_not_found` returns `"gone"`.
  Anything else throws `MuxUnavailable`.
- **`label(ref, text)`:** resolve the pane, then `pane rename <pane>
  <text>`. Errors are swallowed.

### `agentEvent(ref, { source, event })`

Herdr tracks agents by state, not by hook event, so the adapter maps each
event to a state with spec 2.1's table:

| Event | herdr call |
|---|---|
| `SessionStart`, `Stop`, `session.created`, `session.idle` | `pane report-agent <pane> --source maestro --agent <source> --state idle` |
| `UserPromptSubmit`, `PreToolUse`, `Notification`, plus OpenCode's working event if spec 2.1's verification found one | `… --state working` |
| `PermissionRequest`, `permission.asked` | `… --state blocked` |
| `SessionEnd`, plus OpenCode's end event if found | `pane release-agent <pane> --source maestro --agent <source>` |
| `SubagentStart` and any other event | no call |

- The map is a module constant in `herdr.ts`, kept in step with the event
  names recorded in `docs/research/2026-10-19-mux-agents-verification.md`.
- `--agent <source>` makes the pane show as a `claude`, `codex` or
  `opencode` agent. That covers spec 2.1's identity goal.
- The runner already sends events in order through one promise chain, so
  `--seq` is not used.
- Errors are swallowed.

### `notify(ref, { title, body, level })`

`notification show <title> --body <body> --sound <sound>`, where the
sound is `request` for `warning` and `done` for `info` and `error`.
Herdr has no levels, so the sound carries the urgency. A `shown:false`
result is a success. Errors are swallowed.

### Capabilities

`new Set(["agent", "notify"])`, the same as cmux after spec 2.1.

## Errors

`herdr-errors.ts` exports `classify(exit, output)`. `output` is stderr,
or stdout if stderr is empty; herdr prints error JSON on stderr, but
both are checked.

| Case | Class |
|---|---|
| Exit 0 | `ok` |
| Exit 1 with error code `pane_not_found`, `tab_not_found` or `workspace_not_found` | `gone` |
| Error code `server_not_running`, a timed-out or killed call, or a binary that cannot be spawned | `unavailable` |
| Exit 2 (CLI syntax), unparsable output, or any other code | `error` |

| Method | `gone` | `unavailable` | `error` |
|---|---|---|---|
| `host` | throws `MuxUnavailable` | throws `MuxUnavailable` | throws |
| `alive` | `false` | throws `MuxUnavailable` | throws `MuxUnavailable` |
| `close` | `"gone"` | throws `MuxUnavailable` | throws `MuxUnavailable` |
| `label`, `agentEvent`, `notify` | swallowed | swallowed | swallowed |

Calls time out after 12 s, as with cmux. Error messages never contain
env values, because they never appear in herdr's argv.

## Testing

Tests never call a real herdr.

- **Fake herdr** (`test/helpers/fake-herdr.ts`, built like
  `fake-cmux.ts`): a node script backed by a locked JSON state file of
  workspaces, tabs, panes and terminals. It supports:
  - `workspace list/create`, `tab list/create/rename`, `pane
    list/get/split/run/rename/close`, `pane report-agent`, `pane
    release-agent`, `agent list` and `notification show`, all returning
    herdr's JSON shapes and error codes;
  - `pane run <pane> "exec sh '<path>'"`, which spawns the script for
    real. A pane whose process has died is pruned, as in herdr.
  - Test hooks: `move(pane)` gives a pane a new id with the same
    terminal, `freeze()` makes every call fail with `server_not_running`,
    and `calls()` returns every argv received.
- **`test/mux/herdr.test.ts`:**
  - With `HERDR_WORKSPACE_ID` set, the first worker gets a new `workers`
    tab in that workspace; workers 2–4 split into it; the fifth gets
    `workers-2`.
  - Without herdr env, a `maestro` workspace is created once and reused
    by later hosts.
  - The launch script is `0600`, deletes itself, and the runner sees
    exactly `h.env`. No `K=V` value appears in any argv the fake
    received.
  - `alive` returns true while the runner runs, false after it exits, and
    throws `MuxUnavailable` when frozen. After `move()` it still returns
    true, and `close` and `label` act on the new pane id.
  - `close` on a gone pane returns `"gone"`.
  - `agentEvent` produces the event-to-state sequence for each runtime;
    `SessionEnd` releases the agent; `SubagentStart` makes no call.
  - `notify` maps `warning` to `request` and the other levels to `done`.
  - When frozen, `label`, `agentEvent` and `notify` resolve without
    throwing.
- **`test/mux/herdr-errors.test.ts`:** the classification table above.
- **Wiring:** `--mux herdr` is accepted by the CLI and the MCP tools, the
  config schema accepts `multiplexer: herdr`, and `muxFor("herdr")`
  returns a mux named `herdr`.
- **Live check** (the only use of a real herdr, after the automated tests
  pass): from a herdr pane, dispatch one worker per runtime with `--mux
  herdr`. `herdr agent list` shows each runtime and its states, and the
  workers sit in a `workers` tab of the dispatcher's workspace.
