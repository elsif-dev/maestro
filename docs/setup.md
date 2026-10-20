# Setting up Maestro

Maestro is a CLI (`maestro`) and an MCP server (`maestro mcp`). Register the server with each host you dispatch from. The server finds the project from its working directory, so hosts must launch it in the project.

There is a second, per-run MCP server, `maestro mcp --worker`: it gives a dispatched worker its `ask`, `inbox` and `send` tools, scoped to that one run by a token in its env. You never register or launch this one yourself — Maestro's runtime adapters inject it into each worker's own launch (argv, MCP config and env) automatically.

## Install

```
npm ci
npm run build
npm link        # puts `maestro` on PATH
```

Each project needs `.maestro/config.yml`. This repo's own config is the reference example. Create `.maestro/config.yml` by hand (copy this repo's `.maestro/config.yml` and adapt it), then validate it with `maestro config check`.

The `maestro:configure` skill can set the multiplexer and `issue_tracker: { kind: github, repo: owner/name }` (not used yet).

### Start a feature in its own worktree

Start each task, feature or bug with `maestro start` (or the MCP `start_work` tool). It creates a named worktree and starts a Claude controller session there with the prompt; when the configured multiplexer cannot host it, the result includes a command to run manually. The controller dispatches its workers from its worktree.

```sh
maestro start feat/my-change --prompt "Implement my change and review it."
```

### Run a role in a worktree

Set `worktree: true` on a `docs` or `write` role to isolate its run. Override the role for one CLI dispatch with `--worktree` or `--no-worktree`; the MCP `dispatch` tool accepts the optional `worktree` boolean. This repo links `node_modules` into each worktree through the top-level `worktree_links` setting.

Maestro creates the worktree at `.maestro/worktrees/<run-id>` on branch `maestro/<run-id>`, based on the dispatcher's checkout HEAD. Uncommitted changes are not copied. When the run concludes, Maestro commits leftover changes, removes the worktree and keeps the branch. Review the report's `worktree.base` and `worktree.branch` with `git diff <base>..<branch>`, then merge the branch when ready.

## Claude Code

Load the plugin from this repo for a session (it registers the MCP server and the `maestro-dispatch` skill):

```
claude --plugin-dir ./plugin
```

Or register only the server, with a project `.mcp.json`:

```json
{"mcpServers":{"maestro":{"command":"maestro","args":["mcp"]}}}
```

## Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.maestro]
command = "maestro"
args = ["mcp"]
```

## OpenCode

In `opencode.json`:

```json
{
  "mcp": {
    "maestro": {
      "type": "local",
      "command": ["maestro", "mcp"],
      "enabled": true
    }
  }
}
```

## Check it works

From the project:

```
maestro dispatch explorer --tier free-cloud --brief-text "List the files in src/mux and say what each does."
```

Expect `status: "done"`, a non-empty `result` and recorded tokens.
