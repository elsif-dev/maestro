The skill writes the fenced block, including both markers, into the project's agent instructions file. The paragraph starting `Track tasks` is optional when issue tracking is disabled.

```markdown
<!-- maestro:begin (managed by /maestro:configure; edits inside are replaced) -->
## Working with Maestro

Start every task, feature or bug in its own worktree with a controller session via the `start_work` MCP tool or `maestro start`. Do not work in the main checkout. Use `create_worktree` and `remove_worktree` to manage worktrees.

From the worktree, dispatch implementation, review, exploration and docs work through Maestro. Use the project's roles: the custom roles in `.maestro/config.yml` and the enabled built-in agents (such as `explorer`). Call `dispatch`, then keep calling `wait` with pending run IDs until none remain. Answer worker questions with `inbox` and `answer`, send corrections with `send`, continue finished runs with `resume`, end runs with `stop`, and check `status` and `costs`. Use native subagents only for read-only exploration under one minute.

Review each diff with `git diff`, and with the `reviewer` role when the project has one. Commit in the worktree; merge the feature branch when ready.

Track tasks, bugs and features with the `issue_create`, `issue_get`, `issue_search` and `issue_update` MCP tools or `maestro issue`. Dispatch `triager` to file tickets, then dispatch `pm` with `prioritise epic <ref>` for each ref in `needsPriority`.

### Dynamic ports

Each git worktree gets its own ports for this project's services. In a
worktree, start services only on their assigned ports: read
`<NAME>_PORT` from the environment or `.env.worktree` at the worktree
root. Never hard-code a default port. If a service has no assigned port,
get one with the `maestro` MCP `ports` tool or `maestro ports <service>`
before starting it.
<!-- maestro:end -->
```
