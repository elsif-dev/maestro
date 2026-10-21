# Maestro core: design (spec 1 of 4)

Status: design approved in conversation 2026-10-16; awaiting written-spec
review. Source premise: `PREMISE.md`. Research inputs: `docs/research/`.

## Scope and sequence

Maestro is a generic dispatcher, router and (later) messaging inbox for
coding-agent workers on Claude Code, Codex and OpenCode. The premise is
split into four specs:

1. **Core (this spec).** Contents:
   - config and routing;
   - headless runtime adapters for all three runtimes;
   - a SQLite run store;
   - the runner;
   - the CLI;
   - the stdio MCP server (controller tools);
   - the `none` and `cmux` multiplexers;
   - a Claude Code plugin;
   - this repo's own config, so the repo is built with Maestro.
2. **Inbox.** Typed messages, per-run tokens, `send`/`inbox`/`ask`, and
   worker-side MCP. See `docs/research/2026-10-16-messaging-prior-art.md`.
3. **Interactive.** Live sessions and nudges (Claude messaging
   socket/hooks, Codex `turn/steer`, OpenCode `prompt` API, mux
   send-keys); herdr adapter.
4. **Shin migration.** Shin adopts Maestro's config; its `bin/agent-dispatch`
   is replaced. No backward compatibility with Shin's formats is kept here.

**Done means:** the automated test suite covers the scenario checklist in
`docs/research/2026-10-16-shin-test-scenarios.md` and passes. No live model
runs are required.

**Self-bootstrapping.** The implementation plan is staged.

- **Milestone A** is built with the controller's native subagents. It
  contains:
  - config, store, routing, runner;
  - the `none` mux;
  - the three adapters;
  - the CLI and the MCP server;
  - the plugin;
  - `.maestro/config.yml`.
- **After milestone A**, every remaining task in this plan, and specs 2–4,
  is dispatched through Maestro's own MCP tools.

## Decisions

| Topic | Decision |
|---|---|
| Language | TypeScript, ESM, Node ≥ 24.x (pinned to a minimum patch that has the `node:sqlite` fixes, NUL truncation and CVE-2026-58041). Dependencies: `node:sqlite`, `yaml`, `zod`, `@modelcontextprotocol/server` (v2). One binary: `maestro`. |
| Process model | Stateless CLI and MCP calls share one SQLite file. A hidden `maestro _run <attempt>` wrapper supervises each worker. No daemon. |
| Database | `<main checkout>/.maestro/maestro.db`. The main checkout is found from `git rev-parse --path-format=absolute --git-common-dir`, so all worktrees share one DB. Each run records its checkout and cwd. |
| Config | One file, `<main checkout>/.maestro/config.yml` (tiers and roles), plus a git-ignored `.maestro/config.local.yml` merged over it. |
| Roles | A neutral YAML schema. Adapters map it to each runtime's flags. Maestro passes the role prompt itself; no per-runtime agent files are generated. |
| Multiplexers | `none` and `cmux` (0.1.0, protocol 9) in this spec; herdr in spec 3. |
| Sandboxing | Never bypassed by default. Each adapter turns the role's access level into that runtime's real controls, and says where a runtime is weaker. |

## Architecture

```
src/
  config/     load, merge local, validate (zod), locate main checkout
  store/      Store interface + SQLite impl, migrations
  routing/    resolve, settle (pre-launch fallback), after (post-launch), Probe
  runtimes/   Runtime interface; claude.ts codex.ts opencode.ts; view lines
  mux/        Multiplexer interface; none.ts cmux.ts
  dispatch/   launch, wait, resume, stop, conclude, report
  runner/     `_run`: process group, log, deadline, stop, exit
  costs/      pricing, grouping, table
  cli/        argument parsing, JSON output, exit codes
  mcp/        stdio server; tools call the same dispatch functions
plugin/       Claude Code plugin (MCP registration + skill)
test/         node:test suites, fakes, fixtures
```

Each module depends only on the interfaces below it. Only `config/` and
`runner/` read `process.env`. All other code receives env, clock and
probe as arguments, which keeps tests deterministic.

### Flow of `dispatch`

1. Load config and resolve the role.
2. `routing.resolve` picks a tier: the requested tier, else the role's
   default, else an error. The result is raised to the role's floor.
3. `routing.settle` walks up the ladder while the tier is unreachable,
   cannot provide the role's grants, or cannot fit the brief.
4. Insert the run, write the brief to `.maestro/runs/<run>.brief.md`, and
   insert attempt 1. This is one transaction.
5. `mux.host(argv = [node, maestro, _run, <attempt>], cwd, cleanEnv,
   label)` starts the runner. The pane ref is stored on the attempt.
6. With `--detach`, return `{run_id}`. Otherwise run `wait`.
7. The runner builds the runtime argv, spawns it in a new process group,
   streams stdout and stderr to `.maestro/runs/<run>.<n>.jsonl`, and
   records `pid`, `pgid`, `pid_start` and `started_at`. It enforces the
   deadline and stop request, and records `exit_code`/`ended_at` with a
   compare-and-set.
8. `wait` polls the store at 100 ms, and checks mux liveness at most every
   2 s. For an ended attempt it calls `runtime.parse(log)`. Then either
   `routing.after` records a new attempt (rerun) or the run is concluded
   with its report.

## Config

Example, abridged. The full annotated example, merge rules and the list of
validation messages are in `docs/research/2026-10-16-config-schema-draft.md`.
The table at the end of this section settles that draft's open questions.

```yaml
version: 1
reference_tier: sonnet            # optional; enables the cost "saving" column
multiplexer: cmux                 # cmux | none; `--mux` overrides
docs_paths: ["docs/**", "**/*.md"]
env_passthrough: [ANTHROPIC_API_KEY, OPENAI_API_KEY]
default_timeout_min: 60
tiers:                            # ordered: the escalation ladder, cheapest first
  - name: free-cloud
    runtime: opencode
    models: [opencode/big-pickle, opencode/nemotron-3-ultra-free]
    context: 131072
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
  - name: luna
    runtime: codex
    models: [gpt-6-luna]
    context: 200000
    price: {input: .10, output: .50, cache_read: .01, cache_write: .125}
  - name: sonnet
    runtime: claude
    models: [claude-sonnet-5]
    context: 200000
    price: {input: 2.00, output: 10.00, cache_read: .20, cache_write: 2.50, cache_write_1h: 4.00}
roles:
  explorer:
    description: Finds code and answers questions about the codebase.
    access: read
    floor: free-cloud
    default_tier: free-cloud
    prompt_file: roles/explorer.md     # relative to .maestro/
  ts-writer:
    description: Writes and edits TypeScript.
    access: write
    grants: {network: false, writable: []}
    prompt: |
      You own TypeScript sources and tests. …
```

Rules:

- **Tiers**
  - `name` is unique and may not be `controller`.
  - `runtime` is one of `claude | codex | opencode`.
  - `models` is a non-empty list, tried in order.
  - `context` is in tokens. The brief estimate is characters ÷ 4, and must
    stay within 75% of `context`.
  - `health` is an optional URL, probed with a 2 s total deadline.
  - `price` is optional, in USD per million tokens. Keys: `input`,
    `output`, `cache_read`, `cache_write`, and an optional
    `cache_write_1h` that falls back to `cache_write`.
- **Roles**
  - `description` is required.
  - `access` is `read | docs | write`.
  - `grants` (all off by default):
    - `network` (bool);
    - `writable` (relative paths without `..`);
    - `host_commands` (Bash patterns that need host services such as a
      localhost database; `write` access with `network: true` only);
    - `hooks` (bool: Codex runs with hooks enabled).
  - `floor` and `default_tier` are optional and must name tiers; the
    default may not be below the floor.
  - Exactly one of `prompt` or `prompt_file`.
- **Local merge** (`config.local.yml`)
  - It may override named fields of existing tiers and roles; nested maps
    such as `price` are replaced whole.
  - It may add a new tier with at most one of `after:`/`before:`; with
    neither, the tier goes on top.
  - It may add new complete roles, set `reference_tier`/`multiplexer`, and
    add a `billing` note that is shown only in the costs footer.
  - It may not move or remove tiers.
- **Validation**
  - All errors are collected, formatted `<file>: <path>: <message>`.
  - Unknown keys are errors.
  - The committed file is validated alone, then the merged result.
  - `maestro config check` also probes each tier's reachability and prints
    the weaker-confinement warnings (see Runtimes).

Open questions from the draft, settled:

| Question | Decision |
|---|---|
| A runtime-wide `runtimes:` block? | None; the `hooks` grant covers the need. |
| Which price for savings? | The reference tier's effective price, including local overrides. |
| `context` unit | Tokens. |
| A `roles_dir` for discovery? | None. |

## Store

SQLite: WAL, `busy_timeout=5000`, `synchronous=NORMAL`, and short `BEGIN
IMMEDIATE` writes. Migrations are versioned with `PRAGMA user_version`.
The rest of the code sees only a `Store` interface, so NATS can replace it
later.

- `runs`:
  - `id` (`YYYYMMDDTHHMMSS-<role>-<hex6>`)
  - `role`, `requested_tier`, `label`, `tags` (JSON object)
  - `brief_path`, `checkout`, `cwd`
  - `timeout_s`, `deadline_at`, `created_at`
  - `status` (`pending | running | done | error | stopped | timeout |
    never_started`)
  - `parent_run_id` (for resumes)
  - `concluded_at`, `report` (JSON)
- `attempts`:
  - `run_id`, `n`
  - `tier`, `runtime`, `model`, `argv` (JSON), `env_keys` (JSON)
  - `mux`, `pane_ref` (JSON)
  - `launched_at`, `pid`, `pgid`, `pid_start`, `started_at`, `ended_at`,
    `exit_code`
  - `stop_requested_at`, `stop_reason`
  - `session_id`, `error_kind` (`model_unavailable | context_exceeded |
    rate_limited | other`), `fallback_reason`
  - `tok_input`, `tok_output`, `tok_cache_read`, `tok_cache_write`,
    `cost_usd`
  - `log_path`
  - Primary key `(run_id, n)`.
- `panes`:
  - `mux`, `ref`, `screen`, `run_id`, `n`, `claimed_at`
  - The pane registry. Pane claims run inside a transaction.
- `mux_state`:
  - `mux`, `key`, `value`
  - Holds e.g. the cmux workspace UUID key.

Every state transition is a compare-and-set `UPDATE … WHERE <current
state>`. The first exit write wins. A run is concluded exactly once,
guarded by `concluded_at IS NULL`.

## Runner (`maestro _run <run>/<n>`)

1. Load the attempt and build the argv via the runtime adapter.
2. Spawn it `detached` (new session and process group), with stdout and
   stderr going to the log fd, cwd set to the run's cwd, and env set to the
   attempt's clean env.
3. Record the pid, its `/proc` start time and `started_at`. The start time
   guards against pid reuse before any signal is sent.
4. Poll every 250 ms for `stop_requested_at` and the deadline. On either,
   send SIGTERM to the group, then SIGKILL after 1 s.
5. Trap HUP, INT and TERM and forward them to the group. cmux's
   `terminal <id> close` and Ctrl-C reach only the runner.
6. Under a mux, render the live view from the log to the runner's own
   stdout:
   - one line per tool call, cut to 140 chars;
   - agent messages;
   - a usage line.
   The log is never teed, and a view failure never affects the run.
7. On child exit, or when spawn fails, compare-and-set `exit_code` and
   `ended_at`.

A sandboxed controller that cannot signal the worker still works: the
runner enforces stop requests and deadlines itself.

## Routing and fallback

**Before launch** (`settle`), each fallback moves up one rung:

| Reason | Trigger |
|---|---|
| `unreachable` | Binary not on PATH, or health probe fails |
| `grants` | The runtime cannot provide the role's grants |
| `context` | The brief does not fit |

The top rung failing any of these is an error (exit 2).

**After launch** (`after`, decided from the parsed attempt):

| Error kind | Next step |
|---|---|
| `model_unavailable` | The tier's next model, else the next usable rung |
| `context_exceeded` | The first rung above that fits, skipping the tier's other models |
| `rate_limited` | The next untried model or candidate, then the next usable rung |

Unreachable rungs are skipped. At the top of the ladder the run ends in
error.

Never rerun:

- a stopped, timed-out or killed attempt;
- a resume.

If the controller dies after recording a rerun attempt but before hosting
it, the next `wait` hosts it, exactly once.

**Resume** (`maestro resume <run-id>`):

- creates a new run with `parent_run_id` set;
- uses the parent's last session id, tier, runtime and model;
- skips floor, context and reachability checks;
- when the parent's last attempt never started, resumes with no session: the
  child's brief is the parent's original brief, then the resume's own brief.

Escalation across review rounds is the controller's policy, not
Maestro's.

## Runtime adapters

Interface:

```ts
command(spec) -> {argv, env, stdin?}
parse(log) -> {model, sessionId, isError, result, tokens, errorKind}
view(event) -> string[]
```

`spec` carries the role, prompt, brief, model, access, grants, resume
session, `docs_paths` and checkout.

Shared rules:

- Briefs over 100 KB are passed as a file path the prompt tells the worker
  to read.
- The worker env is built from an allowlist, never a scrub list:
  - `HOME`, `PATH`, `TERM`, `LANG`, `LC_*`, `USER`, `SHELL`,
    `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`;
  - the config's `env_passthrough`;
  - `MAESTRO_RUN_ID`.

| | Claude Code | Codex | OpenCode |
|---|---|---|---|
| Fresh | `claude -p --model M --output-format stream-json --verbose --append-system-prompt <role> --permission-prompts none --settings <json> <access flags>` with the brief on stdin | `codex exec --json -m M -s <sandbox> -c approval_policy="never" --ignore-user-config --skip-git-repo-check [grants] -` with role + brief on stdin | `opencode run --standalone --format json -m M --auto <role+brief or -f file>` with `OPENCODE_CONFIG_CONTENT=<permission json>` |
| Resume | add `--resume <sid>` | `codex exec resume <sid> … -c sandbox_mode="…"` (no `-s`) | add `-s <sid>` |
| read | `--tools Read,Grep,Glob,Bash`; Bash sandbox with no writes | `-s read-only` | `permission.edit: deny` |
| docs | adds `Edit(<docs_paths>)`/`Write(<docs_paths>)`; Bash sandbox writes nothing (the checkout's `denyWrite` beats `allowWrite`; verified); `writable` is refused, which yields the `grants` fallback | `workspace-write` (**weaker**: the whole workspace) | `edit: {"*": deny, <docs_paths>: allow}`, `bash: deny` |
| write | `--permission-mode acceptEdits`; Bash sandbox writes the checkout + `writable` | `workspace-write` + `-c sandbox_workspace_write.writable_roots=[…]` | default |
| `network` grant | `sandbox.network` allows all, plus `allowLocalBinding` (host localhost on macOS only) | `-c sandbox_workspace_write.network_access=true` (impossible under `read`, which yields the `grants` fallback) | n/a (no sandbox) |
| `host_commands` grant | `sandbox.excludedCommands` + `permissions.allow` `Bash(<pattern>)` (unsandboxed; `config check` warns) | n/a (`network_access` reaches host localhost) | n/a (no sandbox) |
| `hooks` grant | n/a | `--enable hooks --dangerously-bypass-hook-trust` | n/a |
| Sandbox | `sandbox.enabled: true`, `failIfUnavailable: true` (needs bwrap + socat) | built in | **none**: tool rules only; `config check` warns |
| Tokens | the `result` event's `usage`: `cache_read_input_tokens`→`cache_read`, `cache_creation_input_tokens`→`cache_write` | `turn.completed.usage`: `input − cached_input`, `cached_input`→`cache_read`; reasoning→output | sum of the `step_finish` tokens; if there are none (v2), `opencode session export <sid>` after exit |
| Model unavailable | `/issue with the selected model/` | `/is not supported/` | an error before any `step_start` |
| Context exceeded | `/prompt is too long/i` | `context_length_exceeded` | `/context size has been exceeded/i` |

Plan tasks verify against the installed CLIs before any code depends on
them:

- the OpenCode v2 token path and `--standalone` + `OPENCODE_CONFIG_CONTENT`
  semantics;
- Claude's `--permission-prompts`, `--tools` and the sandbox settings keys;
- whether Codex permission profiles can confine `docs` to `docs_paths`. If
  they can, the Codex `docs` row uses them and the "weaker" note goes.

Workers get no Maestro MCP server in this spec.

## Multiplexers

```ts
interface Multiplexer {
  name: "none" | "cmux";
  capabilities: Set<"panes" | "label" | "close">;
  host(o: {runId, attemptN, argv, cwd, env, label}): Promise<PaneRef>;
  alive(ref): Promise<boolean>;   // false only on a definite "not found"
  close(ref): Promise<"closed" | "gone">;
  label(ref, text): Promise<void>; // errors swallowed
}
// Throws MuxUnavailable when unreachable or timed out; never read as "gone".
```

### `none`

`host` spawns the runner detached (`setsid`), with output going to
`.maestro/runs/<run>.<n>.view.log`. `alive` is answered from the store's
pid/exit state.

### `cmux` (calls verified against a cmux build from upstream main, fd3b2b1, on 2026-10-19)

- **Calls**
  - Routed calls use `cmux --socket <path> --json …`; `server ensure` is
    invoked directly with `--session <s>` and a minimal server env.
  - Strip `CMUX_TUI_SOCKET`, `CMUX_MUX_SOCKET`, `CLAUDE_CODE_*` and
    `HERDR_*` from the adapter env.
  - Each call has a 12 s deadline.
- **Session**
  - The session is named `maestro` unless configured otherwise.
  - `server ensure --session <s>`, run with only `HOME`, `PATH`, `TERM`
    and `XDG_RUNTIME_DIR` in its env, starts a detached server if none
    is running. The server's env is inherited by every pane.
- **Workspace**
  - `workspace create --empty --name <s> --correlation-key <uuid>`
    creates the durable keyed workspace.
  - The key is stored in `mux_state`. If a replayed id is absent from
    `workspace list`, the key is rotated and creation is retried.
- **Workers screen**
  - Screens are read with `workspace <id> screen list`; `workers` and
    `workers-N` are the worker screens.
  - If a screen is missing, `workspace <id> screen create --name <name>
    --correlation-key <uuid>` creates it, then `pane <id> run` starts the
    runner. The starter shell terminal is closed.
- **Pane claims**
  - Done in a store transaction.
  - Reuse a pane whose run has concluded. Otherwise:
    1. `pane <id> split --right --cwd <cwd>` on the newest pane;
    2. confirm the new pane appears in the screen layout;
    3. `pane <id> run --cwd <cwd> --name <label> -- env -i <K=V…>
       <argv>`;
    4. close the split's starter shell with `terminal <id> close`.
  - Panes from an earlier session, or no longer listed, are dropped from
    the registry.
- **Pane refs**
  - A ref contains workspace, screen, pane, and `surface` fields; the
    `surface` value is the `term_...` terminal id. It also carries `tab`.
- **Liveness and errors**
  - `alive` calls `terminal <term_id> show`; it is alive when
    `running` is true or `lifecycle` is `running`.
  - Exit 1 with JSON `code: "selector.not_found"` is gone. Exit 3 with
    JSON `code: "server.unavailable"`, or plain-text stderr on exit 3,
    is unavailable, as are timeouts and spawn failures. Any other error
    is an ordinary error.
  - In `alive`, only gone returns false. Unavailable and ordinary errors
    both raise `MuxUnavailable`, and `wait` keeps waiting on the store.
- **Close and label**
  - Close uses `terminal <term_id> close`; label uses
    `tab <tab_id> rename --name <text>`. If the ref has no tab id, the
    adapter reads it with `terminal <term_id> show`. Label errors are
    swallowed.
- **Focus**: there is no `--no-focus`, so focus changes are accepted.

The multiplexer never decides run state. A run is tracked by the store
alone; a pane that is definitely gone while the attempt has no exit makes
`wait` stop the run with reason "pane closed".

## CLI

All output is JSON on stdout except `costs` (a table; `--json` gives rows).
Human-readable errors go to stderr.

| Command | Behaviour |
|---|---|
| `maestro dispatch <role> [--tier T] (--brief FILE \| --brief-text TEXT \| --brief -) [--label L] [--tag k=v]… [--timeout MIN] [--cwd DIR] [--mux none\|cmux] [--detach]` | Prints the report, or `{run_id}` with `--detach`. |
| `maestro wait <run>… [--for SEC]` | Prints `{reports: […], pending: […]}`, reports in the order asked. |
| `maestro resume <run> (--brief …) [--detach]` | |
| `maestro stop <run>… [--reason R]` | |
| `maestro status [<run>…] [--active]` | |
| `maestro costs [--since DATE] [--tag k=v] [--by tier\|model\|tag:K] [--json]` | |
| `maestro config check` | |
| `maestro mcp` | Starts the stdio MCP server. |
| `maestro _run <run>/<n>` | Hidden; the runner. |

Exit codes:

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | run ended in error |
| 2 | usage, config, routing or mux-required error |
| 3 | `wait --for` elapsed with runs pending |

Report:

```json
{"run_id": "…", "status": "done|error|stopped|timeout|never_started",
 "role": "…", "requested_tier": "…", "tier": "…", "runtime": "…", "model": "…",
 "fell_back": false, "fell_back_reason": null, "session_id": "…",
 "result": "…", "tokens": {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0},
 "cost_usd": 0.0, "duration_s": 0,
 "attempts": [{"n": 1, "tier": "…", "model": "…", "outcome": "…", "reason": null}],
 "log": ".maestro/runs/<run>.<n>.jsonl"}
```

An unknown id gives `{run_id, status: "error", result: "unknown run"}`.

## Costs

- **Cost** = Σ over kinds of `tokens[k] × price[k] / 1e6`.
  - Missing kinds count as 0.
  - Failed attempts count.
  - A malformed or missing price gives an "unknown" cost, never a crash.
- **Saving** prices the same tokens at `reference_tier`'s price. The column
  is blank without a reference price.
- **Grouping** is by tier and model (the default), or by a tag key.
- **Filters**: `--since`, `--tag`.
- **Footer**: the `billing` note from the local config, if any.

## MCP server

`maestro mcp` runs over stdio, using the TypeScript SDK v2. Its tools are
`dispatch`, `wait`, `resume`, `stop`, `status` and `costs`. Their arguments
mirror the CLI flags, and they call the same `dispatch/` functions.

- `dispatch` always detaches and returns `{run_id}`.
- `wait` blocks for at most `for` seconds (default 50, max 110). It sends a
  progress notification every 10 s and returns `{reports, pending}`.
- `costs` returns the rows.

The server finds the project from its cwd (hosts launch it in the
project). Every call is the controller acting; per-run identities arrive
in spec 2.

## Plugin and self-hosting

- `plugin/` is a Claude Code plugin.
  - `.claude-plugin/plugin.json` and `.mcp.json` register `maestro mcp`.
  - A `skills/maestro-dispatch/SKILL.md` skill covers:
    - when to dispatch rather than work inline;
    - how to choose a tier (role floor and default, the cheapest tier that
      can do the task);
    - always detach and then `wait` in loops;
    - how to read reports and fallback reasons;
    - resume for follow-ups;
    - `stop`.
- `docs/setup.md` has the Codex (`config.toml` `[mcp_servers.maestro]`)
  and OpenCode (`opencode.json` `mcp`) registrations.
- This repo's `.maestro/config.yml` has tiers matching the developer's
  current Shin ladder and roles `explorer` (read), `reviewer` (read),
  `ts-writer` (write), `docs-writer` (docs). Its `CLAUDE.md`/`AGENTS.md`
  says to dispatch implementation tasks through Maestro once milestone A
  passes.

## Errors and deadlines

| Deadline | Value |
|---|---|
| Per run | `--timeout`, default `default_timeout_min` |
| Per `wait` | `--for` |
| Startup | No pid by min(launch + 60 s, deadline + 10 s) means `never_started` |
| Per mux call | 12 s |
| Per health probe | 2 s |
| Stop grace | TERM, then KILL after 1 s; if no exit appears within 2 s, the stopper records the exit itself |

A run concludes once; late exits and log lines change nothing. A run with
a stored report but no conclusion is concluded by the next `wait`.

## Testing

- `node --test`, with no live model runs.
- The checklist is `docs/research/2026-10-16-shin-test-scenarios.md`
  (sections A–L).
- Fakes:
  - PATH stubs for `claude`, `codex`, `opencode` that record argv and env
    to a calls file and replay fixtures by argv prefix, optionally
    sleeping;
  - a fake `cmux` script backed by a flock'd JSON state file (workspaces,
    screens, panes, terminals, tabs, correlation keys, exit codes and
    messages as observed);
  - a fake clock and a fake probe;
  - a local HTTP server for health probes.
- Real process groups are used where a kill must be proven: a TERM-trapping
  worker, a stop request, HUP to the runner.
- Fixtures:
  - Shin's `claude/`, `codex/`, `opencode/` JSONL files, copied unchanged;
  - new OpenCode v2 fixtures recorded during the verification task.
- The suite runs in CI with `none` and the fake cmux. Nothing touches a
  real cmux session.

## Out of scope (spec 1)

- The inbox and messaging, worker-side MCP and per-run tokens (spec 2).
- Interactive workers, nudges and herdr (spec 3).
- Shin migration (spec 4).
- Generating per-runtime agent files.
- Guardrails.
- Multi-machine use.
- Choosing work automatically by difficulty.
