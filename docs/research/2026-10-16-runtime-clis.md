# Runtime CLIs: headless, resume, sandbox, MCP, live injection

2026-10-16. Versions installed: Claude Code 2.1.301, codex-cli 0.163.0,
opencode v2.0.31 (v2 architecture, which runs a background service).

Tags: [V] verified locally, [D] from the docs, [U] unverified.

## Headless one-shot runs

**Claude**
- `claude -p [prompt]` (reads stdin when no prompt is given)
  `--model M --output-format stream-json --verbose`
  `--session-id <uuid>` (lets the caller pre-assign the session id).
- The `init` event and the final `result` event both carry `session_id`.
- The `result` event has `is_error`, `result`, `total_cost_usd` and
  `usage{input_tokens, output_tokens, cache_read_input_tokens,
  cache_creation_input_tokens}`. [D]

**Codex**
- `codex exec --json -m M [-|PROMPT]`. A piped stdin is appended as a
  `<stdin>` block.
- Events: `thread.started{thread_id}`, `item.*`,
  `turn.completed{usage{input_tokens, cached_input_tokens, output_tokens,
  reasoning_output_tokens}}`, then `turn.failed` / `error`.
- No cost field.
- `--ignore-user-config`, `--ignore-rules` and `--ephemeral` are
  available. [V help]

**OpenCode**
- `opencode run --format json -m provider/model [--agent R] [--auto]
  [--standalone] [-f file] message`.
- The JSON events are `step_start`, `text` and tool events, each carrying
  `sessionID`.
- **No final usage event.** Get tokens and cost with
  `GET /api/session/{id}`, which returns `{cost, tokens{input, output,
  reasoning, cache{read, write}}, outcome}`, or per message with
  `/message`. [V]
- `--standalone` runs a private server, but its sessions still land in the
  shared `~/.local/share/opencode/opencode.db`.

## Resume

- Claude: `-p --resume <id>`.
- Codex: `codex exec resume <id> [PROMPT|-]`. Resume takes no `-s`; set the
  sandbox with `-c sandbox_mode=…`.
- OpenCode: `opencode run -s <id>`.

## Access levels

**Claude**
- Permission modes: `--permission-mode
  acceptEdits|auto|bypassPermissions|manual|dontAsk|plan`.
- Tool control: `--tools`, `--allowedTools` / `--disallowedTools` with
  rules such as `Edit(docs/**)`. `--permission-prompts none` denies
  anything that would prompt in `-p`.
- The OS sandbox (`--settings '{"sandbox":{…}}'`) covers **Bash only**
  (Linux needs bwrap and socat). Its keys:
  `filesystem.allowWrite/denyWrite`, `network.allowedDomains`,
  `failIfUnavailable`.
- Mapping:
  - read: `dontAsk`, tools `Read,Grep,Glob,Bash`, sandboxed Bash with no
    writes;
  - docs: `Edit(docs/**)` / `Write(docs/**)` plus a Bash sandbox with
    `allowWrite: [docs]`;
  - write: `acceptEdits` plus sandbox.

**Codex**
- `-s read-only|workspace-write|danger-full-access` and
  `-c approval_policy="never"`.
- Grants: `-c sandbox_workspace_write.network_access=true`,
  `.writable_roots=[…]`, `--add-dir`.
- Newer `[permissions.<name>]` profiles (filesystem globs read/write/deny,
  network allow-lists) could make the docs level real [D, syntax U].
- `shell_environment_policy.inherit=none|core|all`.

**OpenCode**
- **No OS sandbox.** Only tool-level allow/deny, for example
  `permission:{edit:{"*":"deny","docs/**":"allow"}, bash:"deny"}`, passed
  through `OPENCODE_CONFIG_CONTENT` or the `permissions` field of
  `POST /api/session`.
- Bash can write anywhere unless denied. Real confinement needs an external
  wrapper (bwrap).

## Per-run MCP server

- Claude: `--mcp-config '<json>' --strict-mcp-config` with
  `{"mcpServers":{"miestro":{"command","args","env":{…}}}}`, plus
  `--allowedTools "mcp__miestro__*"`.
- Codex: `-c 'mcp_servers.miestro.command="…"' -c
  'mcp_servers.miestro.args=[…]' -c 'mcp_servers.miestro.env={K="v"}'`.
- OpenCode: `OPENCODE_CONFIG_CONTENT='{"mcp":{"servers":{"miestro":
  {"type":"local","command":[…],"environment":{…}}}}}'` with
  `--standalone` (the shared service won't see a per-run env) [semantics U].

## Live injection (for spec 3)

**Claude**
- Cross-session socket `CLAUDE_CODE_MESSAGING_SOCKET` / `_TOKEN`, also
  bound by `-p` sessions. Message line format undocumented [U].
  `crossSessionInbound: accept|hold|refuse` can be set with `--settings`.
- Hooks: `additionalContext` (UserPromptSubmit/PostToolUse/…) and
  `Stop decision:block` + reason. `asyncRewake` wakes Claude on exit 2.
- Channels: research preview, hidden flags.

**Codex**
- `codex queue --thread <id> --message`.
- App-server `turn/steer{threadId, expectedTurnId, input}`.
- Hooks with additionalContext and Stop block; they need hook trust.

**OpenCode**
- `POST /api/session/{id}/prompt {"text", "delivery":"steer"|"queue"}`
  over HTTP basic auth (user `opencode`, password in
  `~/.config/opencode/service.json`).
- Also an SSE stream at `/api/event`, and plugins.

## Env to scrub in spawned workers

- Claude: `CLAUDECODE`, `CLAUDE_CODE_*` (SESSION_ID, CHILD_SESSION,
  MESSAGING_SOCKET/TOKEN, ENTRYPOINT, EXECPATH, …), `CLAUDE_PID`,
  `CLAUDE_EFFORT`, `CLAUDE_PROJECT_DIR`, `CLAUDE_ENV_FILE`, `AI_AGENT`.
- Codex: `CODEX_SANDBOX*`, `CODEX_SESSION_ID`, `CODEX_TOOL_CALL_ID`,
  `CODEX_NON_INTERACTIVE` [partly U].
- OpenCode: `OPENCODE_TERMINAL`, `OPENCODE_SESSION_ID`.
- Multiplexers and other integrations: `CMUX_TUI_SOCKET`,
  `CMUX_MUX_SOCKET`, `HERDR_*`, `MOSHI_SOCKET_PATH`, `SHIN_*`.
- The OpenCode background service leaks the env of whoever started it, so
  use `--standalone`.
