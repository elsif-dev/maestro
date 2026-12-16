# Maestro

Maestro is a TypeScript dispatcher for coding-agent workers on Claude Code, Codex and OpenCode, with a cost-tier ladder. This repo is built with Maestro itself.

- Canonical docs: `.maestro/docs/` (PRDs, UX reviews and feature stage docs) and `docs/setup.md` (how to install, configure and use Maestro).
- History: `docs/superpowers/` holds the specs and plans from before the Maestro workflow (start with `specs/2026-10-16-maestro-core-design.md`). Read them for background; do not add to them.

## Rules

- Node `>=24.16`, ESM (`"type": "module"`).
- Source is erasable TypeScript only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- Runtime dependencies are only `yaml`, `zod` and `@modelcontextprotocol/server`. Dev dependencies are only `typescript` and `@types/node`. No native modules.
- Only `src/config/` and `src/runner/` read `process.env`; everything else gets `env`, a `Clock` and a `Probe` as arguments.
- `src/runtimes/opencode-plugin/` may read `process.env` as an out-of-process OpenCode entry point.
- Tests never call a real model CLI or a real cmux session. Run them with `npm test`; agents run the full suite with `npm run test:quiet` (totals and failure details only) and target single files with `npm run test:file -- <files>` (never bare `node --test`).
- Work test first.
- Find the root cause before fixing a bug or failing test; do not patch symptoms.
- Verify before claiming done: run the tests or command and read the output; report what actually ran.
- Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions` or `danger-full-access`.
- Always use the `maestro` MCP tools when one exists for the job, instead of manual Bash: `start_work`, `create_worktree` and `remove_worktree` rather than `git worktree`; `dispatch`, `wait`, `answer`, `resume`, `stop` and `status` rather than the `maestro` CLI; `issue_*` rather than `gh issue`; `ports` rather than picking ports by hand. Fall back to the CLI or Bash only when no MCP tool covers it or the MCP server is unavailable.
- Migrations in `src/store/migrations.ts` are append-only `{ id, sql }` entries; never edit, reorder, remove or reuse an id.

## How work flows here

- Ideas: `/maestro:idea` shapes a concept, then `/maestro:prd` turns it into an approved PRD and feature backlog under `.maestro/docs/prd/`.
- Features and tasks: `/maestro:feature-start` runs the issue through its stages (design, ux, hld, qa-plan, plan, build, verify, finish); stage docs live under `.maestro/docs/`.
- UI changes: `/maestro:ux-review` for live mockups before the PRD or design.
- Pull requests: `/maestro:pull-request` opens and fixes the PR; `/maestro:signoff` records user verdicts when a feature needs them; `/maestro:pr-merge` merges through the gates.
- Bugs: file with `/maestro:report-bug` (bugs in Maestro itself) or the `issue_*` tools; the `triager` role dedupes, links and audits them.
- The superpowers plugin is disabled for this repo in `.claude/settings.json`; do not invoke superpowers skills here.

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

<!-- maestro:begin v=0.2.0 h=e95dd9e5 rules=worktrees,mcp-over-bash,dispatch,routing,model-rotation,tune,roles,testing,workflow,finish,tracker,task-tree,report-bug,branch-bugs,multiplexer (managed by /maestro:configure; edits inside are replaced) -->
## Working with Maestro

### Worktrees

Start every task, feature or bug in its own worktree with a controller session via `start_work` or `maestro start`. Do not work in the main checkout. Use `create_worktree` and `remove_worktree` to manage worktrees.

### MCP tools

Prefer Maestro MCP tools over Bash or the CLI: `start_work`, `create_worktree`, `remove_worktree` for worktrees; `dispatch`, `wait`, `answer`, `resume`, `stop`, `status` for runs; `issue_*` for issues; `ports` for ports. Fall back only when no MCP tool covers the job or the server is unavailable.

### Dispatch

From the worktree, call `dispatch`, then `wait` with pending run IDs until none remain. Use `inbox` and `answer` for questions, `send` for corrections, `resume` to continue, `stop` to end, and `status` and `costs` to inspect runs. Use native subagents only for read-only exploration under one minute.

### Routing

Omit `--tier` unless the plan names a tier or model, or to escalate after a weak result. Tag reviews `reviews: <run_id>` to prefer another runtime.

### Model rotation

Roles rotate across their configured models; do not pin `--model`. Billing mode (subscription) shapes cost reports.

### Budget tuning

When subscription budgets are uneven, run `/maestro:tune` to review and rebalance runtime shares.

### Roles

Use this project's roles: `analyst`, `architect`, `dev`, `explorer`, `merge-queue`, `pm`, `po`, `qa`, `reviewer`, `tech-writer`, `triager`, `ux-designer`. Review each diff with `git diff` and the `reviewer` role.

### Testing

Run the full suite with `npm run test:quiet`. Before the PR, dispatch `qa` on the cheapest cloud tier to run it once.

### Feature workflow

Use `/maestro:idea` → `/maestro:prd` → `/maestro:feature-start`; run `/maestro:ux-review` before the PRD.

### Finish

Use `/maestro:pull-request` (`pr_create`), then `pr_watch` and `pr_merge` with its gates. Notify the starter, then call `remove_worktree` on your own branch last.

### Tracker

Track tasks, bugs and features with `issue_create`, `issue_get`, `issue_search` and `issue_update` or `maestro issue`. Dispatch `triager` to file tickets; dispatch `pm` with `prioritise epic <ref>` for each ref in `needsPriority`.

### Task tree

For multi-step work, use `task_tree_create`, `task_add` and `task_update`.

### Maestro bugs

Report bugs in Maestro itself with `/maestro:report-bug` instead of the project tracker.

### Branch-only bugs

Branch-only bugs are never filed. Before filing a bug, check whether it reproduces on main or its faulty code exists on main (`git merge-base` or `origin/main`); if unsure, treat it as branch-only. File bugs on main without extra confirmation; public `/maestro:report-bug` reports keep their dry run, preview and confirmation. The worktree's lead tracks branch-only bugs in its task tree (`task_add`) or a gitignored notes file under `.maestro/runs/`, and resolves or explicitly carries over each one before `pr_create` or merge. Workers report bugs to their controller, which decides.

### Multiplexer

Worktrees open as `herdr` workspaces. Use the configured multiplexer only.
<!-- maestro:end -->
