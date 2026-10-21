# Maestro

Maestro is a TypeScript dispatcher for coding-agent workers on Claude Code, Codex and OpenCode, with a cost-tier ladder. This repo is built with Maestro itself.

- Spec: `docs/superpowers/specs/2026-10-16-maestro-core-design.md`
- Plan: `docs/superpowers/plans/2026-10-16-maestro-core.md`

## Rules

- Node `>=24.16`, ESM (`"type": "module"`).
- Source is erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- Runtime dependencies are only `yaml`, `zod` and `@modelcontextprotocol/server`. Dev dependencies are only `typescript` and `@types/node`. No native modules.
- Only `src/config/` and `src/runner/` read `process.env`; everything else gets `env`, a `Clock` and a `Probe` as arguments.
- `src/runtimes/opencode-plugin/` may read `process.env` as an out-of-process OpenCode entry point.
- Tests never call a real model CLI or a real cmux session. Run them with `npm test`; agents run the full suite with `npm run test:quiet` (totals and failure details only) and target single files with `npm run test:file -- <files>` (never bare `node --test`).
- Work test first.
- Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions` or `danger-full-access`.
- Always use the `maestro` MCP tools when one exists for the job, instead of manual Bash: `start_work`, `create_worktree` and `remove_worktree` rather than `git worktree`; `dispatch`, `wait`, `answer`, `resume`, `stop` and `status` rather than the `maestro` CLI; `issue_*` rather than `gh issue`; `ports` rather than picking ports by hand. Fall back to the CLI or Bash only when no MCP tool covers it or the MCP server is unavailable.
- Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries; never edit, reorder, remove or reuse an id.

## Dispatching work

1. A task, feature or bug starts.
2. Create a new worktree for it.
3. Spawn a Claude controller session in that worktree with the task, feature or bug prompt. `start_work` / `maestro start` does steps 2–3.
4. The controller dispatches implementation and review work through Maestro (the `maestro` MCP tools or CLI), using this repo's roles: `explorer`, `reviewer`, `dev`, `tech-writer` (see `.maestro/config.yml`). Planning agents `analyst`, `pm`, `ux-designer`, `architect` and `po` are also available. Runs use the controller's cwd (the worktree); roles do not use per-run worktrees.
   Omit `--tier` by default so the weight pool balances runtimes; pass it only when the plan names a tier or model, or to escalate after a weak result. Tag reviews with `reviews: <run_id>` so they prefer another runtime.

Use native subagents only for read-only exploration under one minute. The controller reviews each diff with `git diff` and the reviewer role, commits in its worktree, and the feature branch is merged when ready.

## Commits

Every commit message ends with:

```
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01AGSeFDjrSCgyhqAU2bpL7d
```

<!-- maestro:begin (managed by /maestro:configure; edits inside are replaced) -->
## Working with Maestro

Start every task, feature or bug in its own worktree with a controller session via the `start_work` MCP tool or `maestro start`. Do not work in the main checkout. Use `create_worktree` and `remove_worktree` to manage worktrees.

From the worktree, dispatch implementation, review, exploration and docs work through Maestro. Use the project's roles: the custom roles in `.maestro/config.yml` and the enabled built-in agents (such as `explorer`). Call `dispatch`, then keep calling `wait` with pending run IDs until none remain. Answer worker questions with `inbox` and `answer`, send corrections with `send`, continue finished runs with `resume`, end runs with `stop`, and check `status` and `costs`. Use native subagents only for read-only exploration under one minute.

Review each diff with `git diff`, and with the `reviewer` role when the project has one. Commit in the worktree; merge the feature branch when ready.

Track tasks, bugs and features with the `issue_create`, `issue_get`, `issue_search` and `issue_update` MCP tools or `maestro issue`.

### Dynamic ports

Each git worktree gets its own ports for this project's services. In a
worktree, start services only on their assigned ports: read
`<NAME>_PORT` from the environment or `.env.worktree` at the worktree
root. Never hard-code a default port. If a service has no assigned port,
get one with the `maestro` MCP `ports` tool or `maestro ports <service>`
before starting it.
<!-- maestro:end -->
