# Miestro

Miestro dispatches coding-agent workers across Claude Code, Codex and OpenCode using an ordered cost-tier ladder. Roles set each worker's access level and grants, while Miestro routes work, records reports and costs, and exposes the same dispatch operations through a CLI and an MCP server. The current spec covers dispatch and non-interactive workers; inbox messaging, interactive sessions with herdr, and Shin migration are future specs.

## Install

Requires Node.js `>=24.16`.

```sh
npm ci
npm run build
npm link
```

Create `.miestro/config.yml` in each project and check it with `miestro config check`. See [docs/setup.md](docs/setup.md) for setup instructions.

## Configuration

`.miestro/config.yml` defines the ordered tier ladder, worker roles, and project defaults. This shortened example follows this repository's configuration:

```yaml
version: 1
reference_tier: sonnet             # optional; used for cost comparisons
multiplexer: cmux                  # cmux or none; dispatch --mux overrides
docs_paths: ["docs/**", "**/*.md"] # paths allowed to docs roles
env_passthrough: [ANTHROPIC_API_KEY, OPENAI_API_KEY]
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
roles:
  explorer:
    description: Read-only codebase questions.
    access: read
    floor: free-cloud
    default_tier: free-cloud
    prompt_file: roles/explorer.md  # relative to .miestro/
  docs-writer:
    description: Edits documentation.
    access: docs
    grants: {network: false, writable: []}
    floor: free-cloud
    default_tier: sonnet
    prompt_file: roles/docs-writer.md
```

Roles require a description, an access level (`read`, `docs`, or `write`), and exactly one of `prompt` or `prompt_file`. Optional `floor` and `default_tier` name tiers; the default cannot be below the floor. Grants default off: `network` allows network access, `writable` lists additional relative writable paths (without `..`), and `hooks` enables Codex hooks. The `docs` access level uses `docs_paths`.

An optional, git-ignored `.miestro/config.local.yml` may override named fields on existing tiers and roles (nested maps such as `price` replace as a whole), add a tier with `after` or `before` placement, add complete roles, and set `reference_tier` or `multiplexer`. New tiers without placement are appended. It cannot move or remove tiers. Run `miestro config check` to validate the base and merged configuration and probe tier reachability.

## CLI

Output is JSON on stdout except `costs`, which prints a table unless `--json` is used. Human-readable errors go to stderr.

| Command | Result |
|---|---|
| `miestro dispatch <role> [--tier T] (--brief FILE \| --brief-text TEXT \| --brief -) [--label L] [--tag k=v]… [--timeout MIN] [--cwd DIR] [--mux none\|cmux] [--detach]` | Report, or `{run_id}` when detached. |
| `miestro wait <run>… [--for SEC]` | `{reports, pending}`; reports follow requested run order. |
| `miestro resume <run> (--brief FILE \| --brief-text TEXT \| --brief -) [--timeout MIN] [--detach]` | Resumed run report, or `{run_id}` when detached. |
| `miestro stop <run>… [--reason R]` | Stops the named runs. |
| `miestro status [<run>…] [--active]` | Status rows for selected or active runs. |
| `miestro costs [--since DATE] [--tag k=v]… [--by tier\|model\|tag:K] [--json]` | Cost totals or JSON rows. |
| `miestro config check` | Validates configuration and probes tier reachability. |
| `miestro mcp` | Starts the stdio MCP server. |

Exit codes: `0` success, `1` run ended in error, `2` usage/config/routing/mux-required error, `3` `wait --for` elapsed with runs pending.

A dispatch report contains these JSON keys:

```text
run_id, status, role, requested_tier, tier, runtime, model,
fell_back, fell_back_reason, session_id, result, tokens,
cost_usd, duration_s, attempts, log
```

`tokens` contains `input`, `output`, `cache_read`, and `cache_write`. Each attempt has `n`, `tier`, `model`, `outcome`, and `reason`. `cost_usd` is null when an attempt's price is unknown. For an unknown run ID, `wait` returns `{run_id, status: "error", result: "unknown run"}`; `status` reports a usage error and `stop` lists unknown IDs in its result.

## MCP setup

`miestro mcp` serves the `dispatch`, `wait`, `resume`, `stop`, `status`, and `costs` tools over stdio. The host must launch it with the project as its working directory. Follow [docs/setup.md](docs/setup.md) for Claude Code, Codex, and OpenCode registration.

## Multiplexers and access

Choose `none` or `cmux` in `multiplexer`; `dispatch --mux` can override it. `none` runs the worker detached and writes output to `.miestro/runs/`. `cmux` support targets version 0.1.0 (protocol 9); it uses a durable `miestro` workspace and workers screen. A cmux failure while hosting a worker can fail that launch. During `wait`, liveness-check errors are treated as possibly alive, so Miestro keeps waiting on the run store instead of treating the worker as gone.

Miestro requests runtime-specific confinement. Claude Code uses its sandbox and tool permissions; its sandbox requires `bwrap` and `socat`. Codex uses read-only mode for `read`. For `docs`, when every `docs_paths` entry is expressible, it uses a permission profile that allows writes to those paths; otherwise it falls back to `workspace-write`, which permits writes across the workspace. OpenCode has no OS sandbox; its tool rules are the only confinement. Run `miestro config check` to see weaker-confinement warnings for configured roles and tiers.

## Status

Spec 1 of 4. Inbox messaging (spec 2), interactive sessions and herdr (spec 3), and Shin migration (spec 4) are future specs.
