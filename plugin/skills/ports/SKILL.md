---
name: ports
description: Use before starting a dev server, database or any listening service in a git worktree, to get that worktree's assigned ports.
---

# Dynamic ports

Before starting a dev server, database or any other listening service in a worktree, call the `maestro` MCP `ports` tool or run `maestro ports` with the services needed.

Read each port from the returned JSON, `.env.worktree` at the worktree root, or its `<NAME>_PORT` environment variable. Never hard-code a default port in a linked worktree.

The call is idempotent: a worktree keeps its ports, and new services are added to its block. `maestro ports --env` prints `export` lines for a shell. Worktrees made with `create_worktree`, `start_work` or `maestro start` already have the configured services assigned; pass `services` (or `--service NAME`) there for extra ones.
