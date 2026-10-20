# Inbox MCP injection probe (2026-10-19)

Throwaway stdio MCP server (`probe-server.mjs`, not committed; uses
`@modelcontextprotocol/server`) with one tool, `probe_write {}`. It writes
`{runtime, token: $MAESTRO_RUN_TOKEN, cwd}` to
`/home/fugufish/Code/maestro/.maestro/probe-<runtime>.json` (the MAIN
checkout's `.maestro`) and returns `ok`. It also logs a line to a scratch file
on startup, to prove it started and what token it saw.

Conditions: one headless worker per runtime, `read` access as Maestro
configures it, cwd = a linked worktree (`.claude/worktrees/probe`), env from
`env -i HOME PATH TERM LANG USER XDG_RUNTIME_DIR MAESTRO_RUN_TOKEN=probe-<runtime>`
(no `CMUX_*` / `CLAUDE_CODE_*`). Prompt: "Call the probe_write tool once,
then reply done." No bypass flags anywhere.

## Summary

| Runtime | Server started | Token expanded | DB-dir write from sandbox | Tool name | Verdict |
|---|---|---|---|---|---|
| Claude (`claude-sonnet-5`) | yes | yes | yes | `mcp__probe__probe_write` | works as specified |
| Codex (`gpt-6-luna`) | yes | yes | yes (under `-s read-only`) | `probe_write` on server `probe` (`mcp_tool_call`) | works, but needs one extra `-c` (**RULING NEEDED**) |
| OpenCode (`opencode/big-pickle`) | yes | yes | not exercised | not exposed to the model | **RULING NEEDED** |

## Claude

Command (cwd = worktree; `$S` = scratch dir, `<node>` = `process.execPath`):

```
env -i HOME PATH TERM LANG USER XDG_RUNTIME_DIR MAESTRO_RUN_TOKEN=probe-claude \
claude -p --model claude-sonnet-5 --output-format stream-json --verbose \
  --append-system-prompt "You are a probe worker." --permission-prompts none \
  --settings '{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"filesystem":{"allowWrite":[],"denyWrite":["<worktree>"]}}}' \
  --tools Read,Grep,Glob,Bash \
  --mcp-config '{"mcpServers":{"probe":{"command":"<node>","args":["$S/probe-server.mjs","claude"],"env":{"MAESTRO_RUN_TOKEN":"${MAESTRO_RUN_TOKEN}"}}}}' \
  --strict-mcp-config --allowedTools mcp__probe__probe_write   < prompt
```

Env keys: HOME PATH TERM LANG USER XDG_RUNTIME_DIR MAESTRO_RUN_TOKEN.

1. Server started: yes. `system/init` listed `mcp_servers: [{name: probe, status: connected}]`.
2. Token expanded: yes. File had `"token":"probe-claude"`; `${MAESTRO_RUN_TOKEN}` in the
   `env` block expands from the worker env.
3. Write allowed: yes. `{"runtime":"claude","token":"probe-claude","cwd":"<worktree>"}` landed in the
   main checkout's `.maestro/`, with `denyWrite` on the worktree. MCP servers run outside
   the Bash sandbox (as the 2026-10-16 notes predicted), so no extra grant is needed.
4. Tool name: `mcp__probe__probe_write` (so the worker server named `maestro` gives
   `mcp__maestro__ask|inbox|send`, matching the spec). Result `is_error:false`, reply "done".
5. `--allowedTools` alone was enough under `--permission-prompts none`; no denials.

Note: `--tools Read,Grep,Glob,Bash` does not hide MCP tools; `--allowedTools` is what lets them run.

## Codex

Command (cwd = worktree):

```
env -i HOME PATH TERM LANG USER XDG_RUNTIME_DIR MAESTRO_RUN_TOKEN=probe-codex \
codex exec --json -m gpt-6-luna -s read-only \
  -c 'mcp_servers.probe.command="<node>"' \
  -c 'mcp_servers.probe.args=["$S/probe-server.mjs","codex"]' \
  -c 'mcp_servers.probe.env_vars=["MAESTRO_RUN_TOKEN"]' \
  -c 'mcp_servers.probe.default_tools_approval_mode="approve"' \
  -c 'approval_policy="never"' --ignore-user-config --skip-git-repo-check -   < prompt
```

Run 1 (spec's three `-c` flags only): the server started, but the call failed with
`MCP tool call requires approval, but approval policy is never` (`status: failed`, nothing
written). Run 2 (retry) added `default_tools_approval_mode="approve"` and succeeded.

1. Server started: yes (startup log written both runs).
2. Token expanded: yes. `env_vars=["MAESTRO_RUN_TOKEN"]` forwards the worker env; file had `"token":"probe-codex"`.
3. Write allowed: yes, from `-s read-only`. The `-s read-only` sandbox does not confine the
   MCP server process; the write to the main checkout's `.maestro/` succeeded.
4. Tool name: JSONL `mcp_tool_call` item with `server:"probe"`, `tool:"probe_write"`.

**RULING NEEDED (Codex):** the spec's injection table lacks an approval setting. With
`approval_policy="never"` every MCP call is refused. Smallest fix: add
`-c mcp_servers.maestro.default_tools_approval_mode="approve"` to the injection (scoped to the
Maestro server only; it does not loosen shell or file approvals). Per-tool alternative not tried.
On resume (`codex exec resume`) the `-c` form is the same.

## OpenCode

Command (cwd = worktree; stdin must be `/dev/null`):

```
env -i HOME PATH TERM LANG USER XDG_RUNTIME_DIR MAESTRO_RUN_TOKEN=probe-opencode \
  OPENCODE_CONFIG_CONTENT='{"permission":{"edit":"deny"},"mcp":{"probe":{"type":"local","command":["<node>","$S/probe-server.mjs","opencode"],"environment":{"MAESTRO_RUN_TOKEN":"{env:MAESTRO_RUN_TOKEN}"}}}}' \
opencode run --standalone --format json -m opencode/big-pickle --auto -- "<prompt>"  < /dev/null
```

Run 1 hung with no output and the server never started; it was killed after about 2 minutes. It had inherited
the caller's stdin (not a tty). Run 2 (retry, stdin `</dev/null`, `timeout 100`) completed.

1. Server started: yes. Startup log line written, and OpenCode's own log said
   `mcp connected server=probe tools=1`.
2. Token expanded: yes. The server saw `MAESTRO_RUN_TOKEN=probe-opencode` via
   `"environment": {"MAESTRO_RUN_TOKEN": "{env:MAESTRO_RUN_TOKEN}"}`.
3. Write from sandbox: NOT EXERCISED. OpenCode has no OS sandbox, so nothing is expected to block it, but the
   model never called the tool (no `tool_use` event, no file).
4. Tool name: not exposed to the model. The model reported its catalog as `glob, grep, read, shell,
   subagent, skill, webfetch, websearch, question, execute` plus seven built-in `opencode` tools, and no
   `probe_write` or `probe_*` tool, even though the server connected with 1 tool. In OpenCode 2.0.32 MCP
   tools appear not to be listed directly (possibly reached via `execute`; not verified).

**RULING NEEDED (OpenCode):** the budget (one run plus one retry) is spent. Options: (a) allow one
more free-model run to find how v2 exposes MCP tools (try telling the worker to look for the tool via
`execute`, or `--agent` with tool permissions `"probe_*": "allow"` / `permission.mcp`), or (b) ship OpenCode with
`"inbox": "unavailable"` until that is established. Recommendation: (a), since it costs $0.

## Other findings

- Do not run OpenCode with inherited stdin; `opencode run` hangs. Give it `</dev/null`.
- The `${...}` / `{env:...}` references expanded correctly on Claude and OpenCode; Codex needs `env_vars` (forwarding), no expansion syntax.
- Probe artifacts removed: `.maestro/probe-*.json` deleted, worktree removed.

## OpenCode follow-up

Result: works in OpenCode 2.0.32. MCP tools are not model-level tools; they are
reached through the **Code Mode** `execute` tool as `tools.<server>.<tool>(args)`.
The earlier "no tool" answers were the model not knowing to use `execute`.

Findings (2 more free-model runs, `opencode/big-pickle`, clean env, `</dev/null`, linked worktree cwd):

- No-model checks: `opencode api --standalone get /openapi.json` lists the v2 routes
  (`GET /api/mcp` returned `[]` before any session, so it is not a useful probe).
  The published schema (opencode.ai/config.json) shows v2 puts servers under `mcp.servers.<name>`
  with an extra `codemode` boolean (legacy `mcp.<name>` still connects, per the first probe).
- Run 3 (`mcp.servers.probe`, `codemode:false`, original prompt): server connected
  (`mcp connected server=probe tools=1`), but the model's catalog still showed only
  `execute` and the built-ins; no `probe_write`. `codemode:false` did not expose a direct tool.
- Run 4 (`codemode:true`, prompt names `execute`): the model called
  `execute` with `return await tools.probe.probe_write();`. Result `ok`, file written to the
  main checkout's `.maestro/probe-opencode.json` with `"token":"probe-opencode"` and
  `cwd` = the worktree. (A first attempt `tools.probe["probe_write"]({})` said "Unknown tool", the
  plain call form `tools.probe.probe_write()` worked.) Under `permission.edit:"deny"` the MCP write was
  allowed: OpenCode has no OS sandbox and MCP servers are outside tool rules.

Exact working config (`OPENCODE_CONFIG_CONTENT`; `<node>` = `process.execPath`):

```json
{"permission":{"edit":"deny"},
 "mcp":{"servers":{"probe":{"type":"local","codemode":true,
   "command":["<node>","<main>","mcp","--worker"],
   "environment":{"MAESTRO_RUN_TOKEN":"{env:MAESTRO_RUN_TOKEN}"}}}}}
```

Command: `opencode run --standalone --format json -m opencode/big-pickle --auto -- "<prompt>"` with stdin `/dev/null`.

Consequences for the adapter (rulings for the developer):

1. Use the v2 shape `mcp.servers.maestro` (or the legacy `mcp.maestro`, which connected but was not re-tested end to end with `codemode`); the spec table's legacy entry is probably fine but the v2 one is verified.
2. The worker prompt for OpenCode must say how to call the tools: "Maestro tools `ask`, `inbox`, `send` are called with the `execute` tool as `await tools.maestro.send({...})`". Without it the model does not find them.
3. In the OpenCode JSONL the call shows as `tool_use` with `tool:"execute"`, not `maestro_send`; the adapter's `view` will show `execute`.

## Live check (Task 10), 2026-10-19

Run with the built CLI on the new noun-first cmux. The controller ran
these steps and saw these results:

1. **Dispatch.** `maestro dispatch explorer --tier free-cloud` (OpenCode,
   opencode/big-pickle, `$0`), brief: "Ask your controller which file to
   summarise, using the maestro ask tool, then summarise that file in one
   line."
2. **Question raised.**
   - `maestro wait` exited **4**. It returned one framed question:
     `<maestro-message … kind="question" … untrusted="true">Which file
     should I summarise?</maestro-message>`.
   - `status` showed `input_required` with `open_questions: 1`.
   - `cmux --session maestro agent list` showed the worker's terminal as
     **blocked**.
3. **Answered.** `maestro answer <id> --text README.md` exited 0. The
   agent changed to **working**.
4. **Finished.** `maestro wait` exited **0**: `status: done`, 34 s,
   `inbox: "ok"`. The result summarised README.md with file:line
   references. The agent ended **done**.
