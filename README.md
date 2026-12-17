# Maestro

Maestro dispatches coding-agent workers across Claude Code, Codex, OpenCode and Grok Build using an ordered cost-tier ladder. Roles set each worker's access level and grants, while Maestro routes work, records reports and costs, and exposes the same dispatch operations through a CLI and an MCP server. A worker can also ask its controller a question mid-run and send it notes; interactive sessions with herdr and Shin migration are future specs.

## Install

Requires Node.js `>=24.16`.

```sh
npm ci
npm run build
npm link
```

Create `.maestro/config.yml` in each project and check it with `maestro config check`. See [docs/setup.md](docs/setup.md) for setup instructions.

## Configuration

`.maestro/config.yml` defines the ordered tier ladder, worker roles, and project defaults. This shortened example follows this repository's configuration:

```yaml
version: 1
reference_tier: sonnet             # optional; used for cost comparisons
multiplexer: cmux                  # cmux, herdr or none; dispatch --mux overrides
docs_paths: ["docs/**", "**/*.md"] # paths allowed to docs roles
env_passthrough: [ANTHROPIC_API_KEY, OPENAI_API_KEY, XAI_API_KEY]
default_timeout_min: 60
tiers:                             # cheapest first; models tried in listed order
  - name: free-cloud
    runtime: opencode
    models: [opencode/big-pickle, opencode/nemotron-3-ultra-free]
    context: 131072
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
  - name: sonnet
    runtime: claude
    models: [claude-sonnet-5]
    context: 200000
    price: {input: 2.00, output: 10.00, cache_read: 0.20, cache_write: 2.50}
  - name: grok
    runtime: grok
    models: [grok-4.7]
    context: 256000
    price: {input: 3, output: 15, cache_read: 0.75, cache_write: 3} # placeholder prices per million tokens
roles:
  explorer:
    description: Read-only codebase questions.
    access: read
    floor: free-cloud
    default_tier: free-cloud
    prompt_file: roles/explorer.md  # relative to .maestro/
  docs-writer:
    description: Edits documentation.
    access: docs
    grants: {network: false, writable: []}
    floor: free-cloud
    default_tier: sonnet
    prompt_file: roles/docs-writer.md
    worktree: true                # optional; isolate this role's run
```

Roles require a description, an access level (`read`, `docs`, or `write`), and exactly one of `prompt` or `prompt_file`. Optional `floor` and `default_tier` name tiers; the default cannot be below the floor. A role may also set `models`, a list of acceptable tiers (`tier`) or tier/model pairs (`tier/model`) that replaces its weight pool outright and rotates by model instead of falling back to `models[0]`; `floor` does not apply to it, but `default_tier` and an explicit `--tier` still win. See [docs/setup.md](docs/setup.md#built-in-agents) for rotation, billing classes and `costs --by runtime`. Grants default off: `network` allows network access, `issues` allows the worker issue search, get, create, update, link, unlink, comment and relations tools, `writable` lists additional relative writable paths (without `..`), `host_commands` lists Bash patterns such as `mix test *` that must reach host services like a localhost database (write access with `network: true` only), and `hooks` has no effect because Codex hooks are always enabled. On Linux a Claude sandboxed command's localhost is private, so Claude runs `host_commands` outside its sandbox with no filesystem or network limits; `config check` warns about it. A PreToolUse guard denies a host command wrapped in a pipe, redirect, chain, `cd`, env prefix or `$(...)` and tells the worker to rerun it bare, since only a bare call escapes the sandbox. Codex and Grok workspaces reach host localhost through `network` alone; `config check` warns when Grok ignores `host_commands`. Grok uses kernel read-only confinement for `read` and a kernel workspace sandbox for `write`. For `docs`, it uses the workspace sandbox plus a Maestro PreToolUse guard that restricts file-writing tools to `docs_paths` and denies shell commands; this docs restriction is enforced at the tool level. The `docs` access level uses `docs_paths`.

An optional, git-ignored `.maestro/config.local.yml` may override named fields on existing tiers and roles (nested maps such as `price` replace as a whole), add a tier with `after` or `before` placement, add complete roles, and set `reference_tier`, `multiplexer`, or `issue_tracker`. New tiers without placement are appended. It cannot move or remove tiers. Run `maestro config check` to validate the base and merged configuration and probe tier reachability.

Use `maestro:configure` to set the multiplexer and optional `issue_tracker: { kind: github, repo: owner/name }` (not used yet).

Set `worktree: true` on a `docs` or `write` role to give its runs an isolated worktree. `worktree_links` lists ignored paths to symlink from the main checkout (this repo links `node_modules`). Dispatch can override the role with `--worktree` or `--no-worktree`; the MCP `dispatch` tool accepts an optional `worktree` boolean.

## CLI

Output is JSON on stdout except `costs`, which prints a table unless `--json` is used. Human-readable errors go to stderr.

| Command | Result |
|---|---|
| `maestro start <branch> (--prompt TEXT \| --prompt-file F \| --prompt -) [--base REF] [--mux none\|cmux\|herdr]` | Creates a feature worktree and starts a Claude controller, or returns a command to start it manually. |
| `maestro dispatch <role> [--tier T] (--brief FILE \| --brief-text TEXT \| --brief -) [--label L] [--tag k=v]… [--timeout MIN] [--cwd DIR] [--mux none\|cmux\|herdr] [--worktree\|--no-worktree] [--detach]` | Report, or `{run_id}` when detached. |
| `maestro wait <run>… [--for SEC]` | `{reports, pending, questions}`; reports follow requested run order. |
| `maestro resume <run> (--brief FILE \| --brief-text TEXT \| --brief -) [--timeout MIN] [--mux none\|cmux\|herdr] [--detach]` | Resumed run report, or `{run_id}` when detached. |
| `maestro stop <run>… [--reason R]` | Stops the named runs. |
| `maestro status [<run>…] [--active]` | Status rows for selected or active runs. |
| `maestro costs [--since DATE] [--tag k=v]… [--by tier\|model\|runtime\|tag:K] [--json]` | Cost totals or JSON rows. |
| `maestro inbox [--run R] [--all]` | Open questions plus undelivered notes and fix-requests addressed to the controller. |
| `maestro answer <question-id> (--text T \| --file F)` | Answers an open question; the run goes back to `running`. |
| `maestro send <run> --kind note\|fix-request\|stop (--text T \| --file F)` | Sends a message to a run; `--kind stop` also stops it with reason `stop: <text>`. |
| `maestro config check` | Validates configuration and probes tier reachability. |
| `maestro mcp [--worker]` | Starts the stdio MCP server; `--worker` is the per-run server a worker's runtime launches when the MCP daemon is off (see [Inbox](#inbox)). |

Start each task, feature or bug in its own named worktree with `maestro start` or the MCP `start_work` tool. It launches a Claude controller there with your prompt when the multiplexer can host the session; otherwise it returns a command to run manually. The controller dispatches its workers from that worktree.

```sh
maestro start feat/my-change --prompt "Implement my change and review it."
```

Exit codes: `0` success, `1` run ended in error, `2` usage/config/routing/mux-required error, `3` `wait --for` elapsed with runs pending, `4` `wait` returned an open question.

A dispatch report contains these JSON keys:

```text
run_id, status, role, requested_tier, tier, runtime, model,
fell_back, fell_back_reason, session_id, result, tokens,
cost_usd, duration_s, attempts, log, worktree
```

For a worktree run, `worktree` reports its `branch`, `base`, commit and removal status. Review the branch with `git diff <base>..<branch>` and merge it when ready. Worktrees live under `.maestro/worktrees/<run-id>` on branches named `maestro/<run-id>`; they start from the dispatcher's checkout HEAD, and uncommitted changes are not copied. Maestro commits leftover changes on conclusion and removes the worktree while keeping its branch.

`tokens` contains `input`, `output`, `cache_read`, and `cache_write`. Each attempt has `n`, `tier`, `model`, `outcome`, and `reason`. `cost_usd` is null when an attempt's price is unknown. For an unknown run ID, `wait` returns `{run_id, status: "error", result: "unknown run"}`; `status` reports a usage error and `stop` lists unknown IDs in its result.

## MCP setup

`maestro mcp` serves the `dispatch`, `wait`, `resume`, `stop`, `status`, `costs`, `inbox`, `answer`, and `send` tools over stdio. The host must launch it with the project as its working directory. Follow [docs/setup.md](docs/setup.md) for Claude Code, Codex, OpenCode, and Grok Build registration.

`maestro mcp --worker` is the other, per-run MCP server: with `MAESTRO_MCP_DAEMON=off`, Maestro's runtime adapters inject it automatically for every dispatched worker (see [Inbox](#inbox)); otherwise workers on every runtime reach the shared MCP daemon over HTTP with their run token. You never register or launch it by hand.

## Multiplexers and access

Choose `none`, `cmux` or `herdr` in `multiplexer`; `dispatch --mux` can override it. `none` runs the worker detached and writes output to `.maestro/runs/`. `cmux` support targets version 0.1.0 (protocol 9); it uses a durable `maestro` workspace and workers screen. `herdr` hosts each worker in a herdr pane. Started from a herdr pane (`HERDR_WORKSPACE_ID` set), the workers go into a `workers` tab of that workspace (further tabs `workers-2`, and so on, when it fills); otherwise they go into a `maestro` workspace, which Maestro creates if needed. Maestro never starts a herdr server: with none running, a herdr launch fails. A cmux failure while hosting a worker can fail that launch. During `wait`, liveness-check errors are treated as possibly alive, so Maestro keeps waiting on the run store instead of treating the worker as gone.

Under `cmux` or `herdr` a worker is also a registered agent (under herdr, `herdr agent list` shows it as `claude`, `codex`, `opencode` or `grok`, and it is released and its pane closed when the run ends). Its terminal shows the runtime (`claude`, `codex`, `opencode` or `grok`) and its state: `working` while it runs, `blocked` while one of its questions is open, and removed when it ends. Maestro also raises cmux (or herdr) notifications: `maestro` when a worker starts, `maestro: <role> asks` (warning) when it asks a question, `maestro: <role> <status>` when `wait` collects the concluded run (`error` level for any status but `done`), and `maestro: <role> spawned a subagent` when the worker starts its own native subagent. All of these are best effort; under `none` nothing is sent. The hidden `maestro _agent-event` command is how runtime hooks report subagent starts.

Maestro requests runtime-specific confinement. Claude Code uses its sandbox and tool permissions; its sandbox requires `bwrap` and `socat`. Codex uses read-only mode for `read`. For `docs`, when every `docs_paths` entry is expressible, it uses a permission profile that allows writes to those paths; otherwise it falls back to `workspace-write`, which permits writes across the workspace. OpenCode has no OS sandbox; its tool rules are the only confinement. Grok uses kernel read-only and workspace sandboxes; docs access uses the workspace sandbox plus a Maestro PreToolUse guard, so docs confinement is enforced at the tool level. Run `maestro config check` to see weaker-confinement warnings for configured roles and tiers.

## Inbox

A worker can message its controller mid-run through its runtime's injected `maestro` MCP server (the `ask`, `inbox` and `send` tools), scoped to that one run by a token Maestro mints and never puts in argv. The controller side is the `inbox`, `answer` and `send` CLI commands and MCP tools, plus `wait`'s `questions` field.

- A worker calls `ask {body}` to open a question; the run's status becomes `input_required` and `wait` on it returns immediately with exit `4` and that question in `questions`. The worker's `ask` call blocks (and resumes with `ask {id}` if it comes back `pending`) until the controller answers.
- Answer with `maestro answer <question-id> --text "..."`. The run goes back to `running` and the worker's `ask` call returns the answer.
- `maestro send <run> --kind note|fix-request|stop --text "..."` sends the worker a message; it reads it back with its own `inbox` tool. `--kind stop` also stops the run, with reason `stop: <text>`.
- `maestro inbox [--run R] [--all]` shows the controller's own inbox: open questions plus undelivered notes and fix-requests a worker sent it. `--all` includes delivered and answered history.
- Messages are framed as `<maestro-message id="…" kind="…" from="…" untrusted="true">...</maestro-message>` and sanitized (control characters and bidi overrides stripped); both sides treat them as untrusted data, not instructions.
- Undelivered messages sent to a run while it was not reading its inbox are prepended to the brief of a `resume` of that run, under "Messages received while you were away".

## Status

Spec 2 of 4 (inbox messaging). Interactive sessions and herdr (spec 3) and Shin migration (spec 4) are future specs.

## License

Maestro is MIT licensed; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
