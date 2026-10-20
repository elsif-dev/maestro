# Mux agents verification (spec 2.1, Task 1)

Date: 2026-10-19. Versions: Claude Code 2.1.303, codex-cli 0.163.0, opencode 2.0.32, cmux 0.1.0.
Method: one headless worker per runtime, run from a throwaway linked git worktree, told to spawn exactly one subagent. A stub script appended its argv, env and stdin to a file. Models: Claude `claude-sonnet-5`, Codex `gpt-6-luna`, OpenCode `opencode/big-pickle`. The worktree and scratch files were removed afterwards.

## Summary

| Runtime | Hook fired headless | Event | Subagent type is in | Spec differs? |
|---|---|---|---|---|
| Claude | yes (also with the sandbox on) | `SubagentStart` (and `SubagentStop`) | stdin JSON field `agent_type` | yes: there is **no** `$CLAUDE_SUBAGENT_TYPE` env var |
| Codex | yes, with `--enable hooks --dangerously-bypass-hook-trust` and per-run `-c hooks.<Event>=[...]` | `SubagentStart` | stdin JSON field `agent_type` (no description, no env var) | no extra surprises: see "Codex" |
| OpenCode | yes, but through the **v2 plugin API**, not `event` hooks | child `session.created` (has `parentID` and `agent`), and `session.tool.called` with tool name `subagent` | event `data.agent` (child `session.created`) and `data.input.agent` (`session.tool.called`) | yes: see "OpenCode" |

## Claude

Config that works (inside `--settings`, next to the sandbox object Miestro already builds):

```json
{"hooks":{"SubagentStart":[{"hooks":[{"type":"command","command":"<cmd>"}]}],
          "SubagentStop": [{"hooks":[{"type":"command","command":"<cmd>"}]}]}}
```

Run as `claude -p --model claude-sonnet-5 --output-format stream-json --verbose --permission-prompts none --settings <json> --permission-mode acceptEdits`.

- Fired headless: yes, both `SubagentStart` and `SubagentStop`, once each, about 7 s apart.
- Hook argv: only what the command string says. The hook is run through a shell.
- **Payload is stdin JSON.** `SubagentStart`:
  `{"session_id","transcript_path","cwd","prompt_id","agent_id":"a6cbc92696f3d2fee","agent_type":"general-purpose","hook_event_name":"SubagentStart"}`.
  `SubagentStop` adds `permission_mode`, `effort`, `stop_hook_active`, `agent_transcript_path`, `last_assistant_message`, `background_tasks`, `session_crons`.
- **No subagent env var.** The hook env has `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PROJECT_DIR`, `CLAUDECODE=1` and the inherited env, nothing about the subagent. Spec says `--detail "$CLAUDE_SUBAGENT_TYPE"`; that variable is empty. `_agent-event` must read stdin and take `agent_type` from it (for example `--detail-from-stdin agent_type`), or the hook command must parse stdin itself.
- **Hooks run outside the sandbox.** With `sandbox.enabled=true`, `allowWrite: []` and `denyWrite: [<checkout>]`, the hook still wrote a file outside the allowed paths. The spec's claim holds.
- Gotcha for argv shape: `--tools a,b,c` is variadic and swallows a trailing positional prompt (`Input must be provided…`); Miestro passes the prompt via `--append-system-prompt`, so confirm the real argv still gives the worker a user prompt. In the probe the prompt went on stdin.
- The sandboxed run used `--tools Read,Grep,Glob,Bash,Task` and the subagent spawned. Whether Miestro's `read`/`docs` tool list (`Read,Grep,Glob,Bash[,Edit,Write]`, no `Task`) lets a worker spawn subagents was not tested.

## Codex

Facts established:

- `codex exec` takes `-c key=value` overrides (TOML-parsed), `--enable hooks`, and `--dangerously-bypass-hook-trust` ("Run enabled hooks without requiring persisted hook trust for this invocation").
- `codex features list` shows `hooks  stable  true`. Hook events present in the 0.163.0 binary: `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `Interrupt`, plus `Stop`. Hook input wire fields include `session_id`, `turn_id`, `agent_type`, `transcript_path`, `hook_event_name`, `model`, `permission_mode`.
- Hooks are read from `hooks.json` (as in `~/.codex/hooks.json`: `{"hooks":{"<Event>":[{"hooks":[{"type":"command","command":"…","timeout":10}]}]}}`) and from `config.toml`. Trust is persisted in `config.toml` as `[hooks.state."<path>/hooks.json:<event>:<i>:<j>"] trusted_hash = "sha256:…"`.
- A worker told to "spawn a subagent" in a repo whose `AGENTS.md` limits subagents refused. Phrasing it as read-only exploration under one minute and naming `spawn_agent` made it comply (`spawn_agent` and `wait_agent` calls appear in the rollout).

Verified 2026-10-19 with `--dangerously-bypass-hook-trust` approved. Run: `CODEX_HOME=<tmp, auth.json copied> codex exec --json -m gpt-6-luna -s read-only -c approval_policy="never" --ignore-user-config --skip-git-repo-check --enable hooks --dangerously-bypass-hook-trust -c <hooks> -` with the prompt on stdin.

1. **Per-run form that works** (one `-c` per event, TOML inline tables, no `hooks.json` needed):
   `-c 'hooks.SessionStart=[{hooks=[{type="command",command="<stub>"}]}]' -c 'hooks.SubagentStart=[{hooks=[{type="command",command="<stub>"}]}]'`
   It works together with `--ignore-user-config`, so the user's own hooks do not fire. Without the bypass flag it did not fire (earlier probe).
2. **`SubagentStart` fires in headless `codex exec`**: once, about 3 s after `SessionStart`, when the worker called `spawn_agent`. `SessionStart` also fired. `SubagentStop` was not registered, so not observed.
3. **Subagent type is in stdin JSON `agent_type`** (value `default`). `SubagentStart` stdin: `{"session_id","turn_id","transcript_path","cwd","hook_event_name":"SubagentStart","model","permission_mode","agent_id","agent_type":"default"}`. There is **no description field** and **no subagent env var** (hook env is the inherited env plus `CODEX_HOME`). Hook argv is empty beyond the command string. Note `permission_mode` reads `bypassPermissions` here because of the trust-bypass flag, not the sandbox (the run used `-s read-only`).
4. **Hooks run outside the sandbox**: with `-s read-only`, the hook appended to a file in the scratchpad. Same as Claude.

Other notes: with a throwaway `CODEX_HOME` under `/tmp`, codex warns it cannot create PATH aliases (harmless). Using a throwaway `CODEX_HOME` also keeps the user's own `~/.codex/hooks.json` hooks (herdr, moshi) from firing during a probe.

## OpenCode

**The plugin API in opencode 2.0.32 differs from the spec's assumption.**

- A `plugin` entry in `OPENCODE_CONFIG_CONTENT` pointing at a single `.js` file is rejected (`configured plugin path must be a directory`). A **directory** containing `index.js` loads (`loading plugin id=<dir> entrypoint=<dir>/index.js`). A plugin that is not a default-exported definition fails with `Plugin must export a default definition with an id and an effect or setup function`. So `dist/runtimes/opencode-plugin.js` must live in its own directory as `index.js` (or be a package), and the `plugin` array lists the directory path. Spec says "listed in `plugin`", which holds, but with a directory.
- The default export must be `{ id: string, setup(ctx) }`. In v2 the legacy `server()` factory (and its `event`/`tool.execute.*` hooks, as used by herdr's plugin for v1) is **not called**; only `setup(ctx)` is.
- `ctx` has: `app, location, options, agent, aisdk, command, credential, event, experimental, generate, model, provider, integration, mcp, permission, plugin, reference, rpc, skill, storage, tool, vcs, websearch, worktree, session, shell`. `ctx.event.subscribe(cb)` returns an object that is an **async iterable** (the callback form logged nothing; `for await (const e of ctx.event.subscribe(...))` works). Hooks `tool.hook`, `session.hook`, `shell.hook`, `permission.hook` registered without error (their payloads were not probed).
- Plugin code runs in the opencode process, so `process.env.MIESTRO_AGENT_EVENT` is available if the worker env carries it. Verified for env passing only in the sense that `S_OUT` set by the probe reached the plugin.
- Setup works: the working probe plugin:

```js
import { appendFileSync } from "node:fs";
const out = process.env.S_OUT;
const log = (kind, data) => { try { appendFileSync(out, JSON.stringify({ t: Date.now(), kind, data }) + "\n"); } catch {} };
export default {
  id: "probe.events",
  async setup(ctx) {
    const it = ctx.event.subscribe(() => {});            // returns an async iterable
    (async () => { for await (const e of it) log("event", e); })();
  },
};
```

Run as `OPENCODE_CONFIG_CONTENT='{"plugin":["<abs dir>"]}' opencode run --standalone --format json -m opencode/big-pickle --auto -- "<prompt>"`. Without `--standalone` isolation the user's own global plugins also load; they ran harmlessly here.

**Subagent events (headless, fired).** The tool the model calls is named `subagent` (not `task`); it takes `{agent, description, prompt}`. Order observed for one subagent:

1. `session.tool.input.started` `{name:"subagent", id}` then `session.tool.input.ended` (text is the raw JSON args).
2. `session.tool.called` `data.input = {"agent":"general","description":"Reply hi","prompt":"…"}`, `executed:false`.
3. **`session.created` for the child**: `data = {sessionID, projectID, location, parentID:"<parent session>", slug, title:"Reply hi", agent:"general", model:{…}}`. The root session's `session.created` has **no** `parentID` and no `agent`.
4. `session.tool.progress` with `metadata.sessionID` = child and `status:"running"`.
5. Child runs its own `session.execution.started` … `session.execution.succeeded`.
6. `session.tool.success` on the parent; the content is `<subagent sessionID="…" state="completed">hi…`.

Best trigger for `SubagentStart --detail <agent>`: `session.created` where `data.parentID` is set, detail `data.agent` (`general` here). Alternative: `session.tool.called` with the tool name `subagent` (the tool name is on `session.tool.input.started`, not on `called`) and `data.input.agent`. A subagent end is the child's `session.execution.succeeded` (or `session.tool.success` on the parent).

Other v2 event types seen in a run (deltas omitted): `session.created`, `session.inbox.enqueued/delivered`, `session.execution.started`, `session.execution.succeeded`, `session.instructions.updated`, `session.step.started/streamed/ended`, `session.reasoning.started/delta/ended`, `session.text.started/delta/ended`, `session.tool.*`, `session.usage.updated`, `session.renamed`, `location.shutdown`, and `*.updated` for integration/model/provider/agent/command/skill/websearch/reference/plugin. v1 names (`session.idle`, `permission.asked`, `session.status`) were **not** seen in this run (no permission prompt was raised, so `permission.asked` is unobserved).

**Run reliability:** the first subagent run with the unusable plugin hit a transport error ("socket connection was closed unexpectedly") after the 110 s timeout; a later run completed in about 30 s. One run was wasted on a plugin that failed to load, so a bad plugin makes the run hang rather than fail fast.

### OpenCode events fed to cmux (`agent hook emit --source opencode`, throwaway session `probe21`)

State read back with `agent list` after emitting on a terminal. Rule: `session.created` only registers the terminal (idle) and does **not** reset the state of an already-registered one; unmapped events do nothing, even when they would be the first event.

| Native event (source `opencode`) | Result |
|---|---|
| `session.created`, `SessionStart`, `Stop` | registers / stays `idle` |
| `session.idle` | `idle` (from blocked too) |
| `permission.asked`, `PermissionRequest`, `question.asked`, `session.error` | `blocked` |
| `permission.replied`, `question.replied` | `idle` when it was idle; **no change when blocked** |
| `UserPromptSubmit`, `user_prompt_submit` | **`working`** |
| `session.deleted`, `session.end`, `SessionEnd` | agent **removed** |
| `PreToolUse`, `session.status`, `session.busy`, `session.working`, `session.running`, `session.active`, `session.execution.started/succeeded/failed`, `session.step.*`, `message.*`, `tool.execute.*`, `session.tool.*`, `session.interrupted`, others tried | no change |

Consequences for the spec table: for OpenCode "working" can only be reached with the names `UserPromptSubmit`/`user_prompt_submit`, and "agent removed" with `session.deleted`/`session.end`/`SessionEnd`. The v2 events that mean working (`session.execution.started`) and finished (`session.execution.succeeded`) are not recognised by cmux, so the plugin must **translate**: `session.execution.started` -> `UserPromptSubmit`, `session.execution.succeeded` -> `session.idle`, root-session end (`location.shutdown`, or the process exit) -> `session.deleted`. (v1 `session.deleted` was not observed from opencode itself.)

### Claude/Codex subagent events and cmux

`SubagentStart` and `SubagentStop` emitted with `--source claude` / `--source codex` register the terminal as idle (when new) and **do not change state**. They are only useful for the Miestro-side notification.

## Item 4: `_agent-event` reaching Miestro

`_agent-event` does not exist in the product yet (Task 1 has no product code), so the probe used a stub in its place: Claude's hook stub did run and received the stdin payload. Codex hooks fire headless with the bypass flag (above). OpenCode's plugin ran in-process and could log events but was not wired to a command. The end-to-end `_agent-event` check belongs to the later tasks.

## Differences from the spec (summary)

1. Claude: no `$CLAUDE_SUBAGENT_TYPE`; use stdin JSON `agent_type`.
2. OpenCode: plugin entry must be a directory with `index.js`; default export `{id, setup(ctx)}`; events come from `ctx.event.subscribe` (async iterable); the subagent tool is named `subagent`; child `session.created` carries `parentID` and `agent`.
3. OpenCode -> cmux: event names must be translated (`session.execution.*` is unknown to cmux); the spec's "working: none found" can be solved with `UserPromptSubmit`, and the end with `session.deleted`.
4. Codex: per-run hooks work as `-c 'hooks.<Event>=[{hooks=[{type="command",command="..."}]}]'` with `--enable hooks --dangerously-bypass-hook-trust`; type comes from stdin `agent_type`.

## Live check (Task 6)

Run 2026-10-19 on the real cmux 0.1.0 (session `miestro`), from a fresh `npm run build` of this worktree, one `explorer` worker per runtime, brief: spawn one subagent, then ask `continue?`, then reply `done`. Runs: Claude `sonnet` `20261020T012139-explorer-149c9d`, Codex `luna` `20261020T012140-explorer-4c40ec`, OpenCode `free-cloud` `20261020T012142-explorer-beadeb`, plus a Claude run `20261020T012350-explorer-621e2b` behind a logging `cmux` shim on PATH. All four concluded `done` after the questions were answered with `miestro answer`.

| Item | Result |
|---|---|
| Started notification | Appeared for all runs: `miestro` / `explorer@<tier> started: <label>` (info). |
| Asks notification | Appeared for all runs: `miestro: explorer asks` (warning), body = first line of the question. |
| Finish notification | Appeared for all runs: `miestro: explorer done` (info), body = result (`done` or `hi`). |
| Subagent notification | **Did not appear for any runtime.** |
| Agent identity and states | **Not produced by the product.** `cmux agent list` showed no `claude`/`codex`/`opencode` agent for any worker terminal (only `source: socket`, `extra.agent: null`, `done` rows from earlier runs). |

### Defect: `cmux agent hook emit` blocks when run from the product

Observed with the logging shim: for the shim run the only hook call logged was `agent hook emit --source claude --event SessionStart --terminal <term>`; the following `UserPromptSubmit` never followed. The same call stayed alive in `ps` for minutes for every worker (`SessionStart` for claude, codex and opencode `session.created`, and codex's `SubagentStart` forwarded by `_agent-event`), and each had `wchan=unix_stream_read_generic` with fd 0 a socket.

Cause (reproduced): `cmux agent hook emit` reads its stdin until EOF. The mux calls it through `execFile`, which leaves the child's stdin as an open pipe that is never closed.

```
$ ( sleep 6 | timeout 10 cmux --socket …/miestro.sock --json agent hook emit --source claude --event UserPromptSubmit --terminal <term> ); echo took 6s
$ cmux --socket …/miestro.sock --json agent hook emit --source claude --event UserPromptSubmit --terminal <term>   # stdin not a pipe: returns in 0.02 s
```

Consequences:
- The runner's chained lifecycle events stop at the first `SessionStart`, so no identity or `working`/`blocked` state is ever registered, and the `SessionEnd` never runs.
- `_agent-event` awaits `mux.agentEvent` before it calls `mux.notify`, so the subagent notification is never raised either (Codex's `SubagentStart` hook did fire; its `emit` hung).
- The 12 s `CALL_TIMEOUT_MS` did not clear them: the hung `cmux` processes outlived it.
- Fix direction (not applied, per the task): give the `agent hook emit` call a closed stdin (`stdio: ["ignore", …]` or write `''` and end it), and in `_agent-event` raise the notification regardless of the emit result (or before it).
- Registering a terminal by hand (`cmux … agent hook emit … </dev/null`) works: `claude`, `source: hook`, `working`.

### Other observations
- Claude's `explorer` role has no subagent tool (the worker said so and asked, as its first question, whether to skip the step), so no Claude subagent was spawned. The Codex `SubagentStart` hook fired; the OpenCode worker used the `subagent` tool. Neither produced a notification because of the defect above.
- The first live attempt used a first sample of `agent list` taken a few seconds after dispatch; the lack of any hook-registered agent persisted for the whole run.
- A manual `agent hook emit` on a worker terminal I touched during diagnosis left stray `claude` hook agents on `term_0f16ee57…` and `term_0de01ffa…`.
