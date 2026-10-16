# Setting up Miestro

Miestro is a CLI (`miestro`) and an MCP server (`miestro mcp`). Register the server with each host you dispatch from. The server finds the project from its working directory, so hosts must launch it in the project.

## Install

```
npm ci
npm run build
npm link        # puts `miestro` on PATH
```

Each project needs `.miestro/config.yml`. This repo's own config is the reference example. Create `.miestro/config.yml` by hand (copy this repo's `.miestro/config.yml` and adapt it), then validate it with `miestro config check`.

## Claude Code

Load the plugin from this repo for a session (it registers the MCP server and the `miestro-dispatch` skill):

```
claude --plugin-dir ./plugin
```

Or register only the server, with a project `.mcp.json`:

```json
{"mcpServers":{"miestro":{"command":"miestro","args":["mcp"]}}}
```

## Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.miestro]
command = "miestro"
args = ["mcp"]
```

## OpenCode

In `opencode.json`:

```json
{
  "mcp": {
    "miestro": {
      "type": "local",
      "command": ["miestro", "mcp"],
      "enabled": true
    }
  }
}
```

## Check it works

From the project:

```
miestro dispatch explorer --tier free-cloud --brief-text "List the files in src/mux and say what each does."
```

Expect `status: "done"`, a non-empty `result` and recorded tokens.
