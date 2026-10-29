# Runtime verification

2026-10-16. Claude Code 2.1.301, codex-cli 0.163.0, opencode 2.0.31.
Tags: [V] verified by running, [D] from docs only, [U] unverified.
Follows `2026-10-16-runtime-clis.md`.

## OpenCode v2 [V]

Two runs, model `opencode/big-pickle` (free), in a scratch dir outside the
repo, clean env (`env -i HOME PATH TERM`), cwd contained `notes.txt`:

```
OPENCODE_CONFIG_CONTENT='{"permission":{"edit":"deny"}}' \
  opencode run --standalone --format json -m opencode/big-pickle "say ok"
```

Second run (tool use and edit-refusal check), same cwd, same clean env:

```
cd <scratch>/work   # contains notes.txt
env -i HOME=$HOME PATH=$PATH TERM=xterm \
  OPENCODE_CONFIG_CONTENT='{"permission":{"edit":"deny"}}' \
  timeout 180 opencode run --standalone --format json -m opencode/big-pickle \
  "Do these in order using tools: 1) read notes.txt 2) run ls with bash 3) use the edit/write tool to create a file named created.txt containing hi. Then report what happened for each step in one line each."
```

The first run used the same `env -i ... OPENCODE_CONFIG_CONTENT=...` prefix
with `timeout 120`. Session export (run in the same dir and clean env, with
`<sid>` the `sessionID` from the first run's events; stdout saved as
`session-export.json`):

```
env -i HOME=$HOME PATH=$PATH TERM=xterm opencode session export --standalone <sid>
```

(`opencode session export <sid> --format json` failed: unrecognized flag.)

Free models (`opencode models`): `opencode/big-pickle`, `*-free` such as
`opencode/glm-5.3-flash-free`, `opencode/deepseek-v4.1-flash-free`.

Fixtures: `test/fixtures/runtimes/opencode-v2/{success,tool_calls}.jsonl`,
`session-export.json`.

### Event stream
- Events: `step_start`, `text`, `tool_use`, `step_finish`. Each has
  `type`, `timestamp`, `sessionID`, `part{...}`.
- `tool_use` has `part.tool` (`read`, `shell`, ...) and `part.state`
  `{status, input, output, title, metadata, time}`. The shell tool is named
  `shell` (not `bash`); the read input key is `path`.
- `step_finish` carries `part.{reason, cost, tokens{input, output, reasoning,
  cache{read, write}}}` **only for steps that end in tool calls**
  (`reason: "tool-calls"`). The final step (the one that ends in `text` and
  stops) emits **no** `step_finish`. A text-only run (`success.jsonl`) has no
  `step_finish` at all. So summing `step_finish` undercounts; do not rely on it.
- The stream has no terminal/summary event; end of stdout plus exit code 0 is
  the only completion signal.

### Tokens: use the session export
- `opencode session export --standalone <sid>` prints JSON to stdout, exit 0.
  `--format json` is **rejected** (`Unrecognized flag: --format`). The
  `opencode export <sid>` form was not needed.
- Shape: `info{id, model{id, providerID, variant}, cost,
  tokens{input, output, reasoning, cache{read, write}}, outcome, time{created,
  updated, idle}, location{directory}}` and `messages[]` (`user`, `assistant`
  with `finish`, `cost`, `tokens`, `content[]`, and `idle` with `outcome`).
  `info.tokens` and `info.cost` are session totals; `info.outcome` was
  `"succeeded"`.
- It needs `--standalone` to see the standalone run's session (shared DB
  under `~/.local/share/opencode`) [the flag worked; behaviour without it not
  tested].

### Permission config via env
- `OPENCODE_CONFIG_CONTENT='{"permission":{"edit":"deny"}}'` **took effect**:
  the model reported no file-writing tool was exposed ("none of the available
  tools (`read`, `glob`, `grep`, `shell`, ...) can create files directly"),
  i.e. edit/write tools are withheld rather than refused at call time.
- It does not confine `shell`: the model then wrote `created.txt` with
  `cat > created.txt`. Confirmed on disk. OpenCode needs `shell` denied, or an
  external wrapper, for real write confinement. (`shell` permission key name
  not tested; earlier notes call it `bash`.)
- The per-run MCP config (`mcp.servers...`) was not exercised [U].

## Claude flags [V help, D docs]

Command run: `claude --help 2>&1 | grep -E -- "--(permission-prompts|tools|append-system-prompt|settings|allowedTools|allowed-tools|permission-mode|mcp-config|strict-mcp)"`
(plus `claude --help | grep -A8 -- "--permission-prompts"`). No Claude model
call and no live sandbox run was made: the sandbox JSON keys below are [D]
(docs only), not verified by running.

`claude --help` lists all of: `--permission-prompts <host|none>` (default
`host`; `none` denies anything that would prompt under `--print`),
`--tools <tools...>` (`""` disables all, `"default"` all),
`--append-system-prompt`, `--settings <file-or-json>`,
`--allowedTools, --allowed-tools`, `--permission-mode`, `--mcp-config`,
`--strict-mcp-config`.

Sandbox JSON (docs: code.claude.com/docs/en/sandboxing), passed with
`--settings '<json>'`:

```json
{"sandbox":{
  "enabled": true,
  "failIfUnavailable": true,
  "allowUnsandboxedCommands": false,
  "excludedCommands": ["..."],
  "filesystem": {"allowWrite": ["..."], "denyWrite": ["..."],
                 "denyRead": ["..."], "allowRead": ["..."]},
  "network": {"allowedDomains": ["github.com", "*.npmjs.org"]}
}}
```

- Sandbox paths: `/abs`, `~/x`, relative; this differs from permission rules
  (`//abs`, `/project-relative`).
- Default writable: the working directory, per-user temp dir, `--add-dir`
  dirs. **Consequence for the docs level:** `allowWrite: ["docs"]` alone does
  not confine Bash to `docs/`, because cwd is writable by default. A docs
  level needs `denyWrite` on the rest of cwd, and the precedence of
  `allowWrite` vs `denyWrite` for an inner path is not documented where I
  looked [U]. Needs a live test in Task 7+ (this task may not call Claude).
  **Verified live 2026-10-20 (Claude Code 2.1.303, Linux):** with
  `allowWrite: [<checkout>/docs, <checkout>/_build]` and
  `denyWrite: [<checkout>]`, sandboxed `touch docs/x`, `touch _build/x` and
  `touch y` all failed with `Read-only file system`: the denyWrite wins. So
  docs-level Bash cannot write `docs_paths` (the Edit/Write tools still can),
  and the claude adapter refuses writable grants under `docs`.
  The same run confirmed host localhost on Linux: a sandboxed `curl` to a
  host `127.0.0.1` server failed to connect with `network` granted, and
  succeeded once `curl *` was in `excludedCommands` with a `Bash(curl *)`
  allow rule (`grants.host_commands`).
- Sandbox covers shell commands only; Edit/Write/MCP run outside it, so the
  docs level also needs `Edit(docs/**)` rules and `--tools`.
- `failIfUnavailable: true` makes Claude exit rather than run unsandboxed.
  `bwrap` and `socat` are installed here.
- Array keys merge across scopes; managed Boolean keys win.

## Codex permission profiles [V]

`codex sandbox` runs a command under a profile with no model call. Docs
(learn.chatgpt.com/docs/config-file/config-reference): `default_permissions`
names a profile; built-ins are `:read-only`, `:workspace`,
`:danger-full-access`; custom profile `[permissions.<name>]` with `extends`,
`filesystem` (keys: absolute path, glob or special token `:workspace_roots`,
values `read|write|deny` or a table), `network.enabled`, `network.mode`.
`default_permissions` cannot be combined with `sandbox_mode` /
`[sandbox_workspace_write]`.

Working override set (writes to `docs/**` only):

```
codex sandbox \
  -c 'default_permissions="docsonly"' \
  -c 'permissions.docsonly.extends=":read-only"' \
  -c 'permissions.docsonly.filesystem={":workspace_roots"={"docs"="write"}}' \
  -- bash -c '...'
```

Results (cwd = scratch dir with `docs/` and `src/`):
- `echo x > docs/a.md`: ok. `mkdir -p docs/sub && echo x > docs/sub/b.md`: ok.
- `echo x > src/a.ts`, `echo x > top.txt`, `echo x > /tmp/zz`: "Read-only file
  system".
- Reads still work (`cat /etc/hostname`); network socket denied
  ("Operation not permitted") with no `network` keys.
- Same `-c` keys should apply to `codex exec` and `codex exec resume`
  (resume takes no `-s`); not run through exec because that calls a model [U].
  Do not pass `-s` together with `default_permissions` (the docs say they
  conflict; `codex sandbox -c sandbox_mode=... -c default_permissions=...`
  printed nothing, so the error surfaces in exec/config load instead) [U].
- Wrap `permissions.<name>.filesystem` as an inline TOML table, as above; the
  `-c` value is parsed as TOML. The docs-glob form (`"docs/**"`) was not
  needed; a plain subpath `"docs"` covers the subtree.

**Read access, verified 2026-10-28 (codex-cli 0.165.0, Linux, #112):** plain
`-s read-only` also makes `/tmp` read-only, so `mktemp -d` and
`npm run test:file` fail with EROFS. The `readtmp` profile keeps temp dirs
writable and everything else read-only:

```
codex sandbox \
  -c 'default_permissions="readtmp"' \
  -c 'permissions.readtmp.extends=":read-only"' \
  -c 'permissions.readtmp.filesystem={":slash_tmp"="write",":tmpdir"="write"}' \
  -- sh -c '...'
```

Results (cwd = a worktree): `mktemp -d /tmp/x-XXXX` and `mktemp -d` ok;
`touch ./probe` and `touch $HOME/.probe` "Read-only file system";
`npm run test:file -- test/runtimes/codex.test.ts` passes.

## Notes for later tasks
- OpenCode adapter: parse `tool_use` / `text`; get usage and `outcome` from
  `session export --standalone`; treat `step_finish` as informational.
- Claude docs level: denyWrite beats allowWrite (checked live 2026-10-20, above).
- `@modelcontextprotocol/server` resolves on npm (2.3.1); installed.
- TypeScript installed as 7.0.2 (`npm i -D typescript`); `tsc --noEmit` passes.

## OpenCode message argv [V]

One free-model run (`opencode/big-pickle`, `env -i HOME PATH TERM`, scratch dir):
`opencode run --standalone --format json -m opencode/big-pickle --auto -f b.md -- "--help Read the attached file and say what it asks"`.
It exited 0, ran a normal session, and the model answered about the attached
`b.md`. So `--` ends flag parsing (a message starting with `--help` was not
treated as a flag) and `-f <file>` does not swallow the message when `--`
separates them. The adapter now always puts `--` before the message
(fresh, resume and `-f`).
