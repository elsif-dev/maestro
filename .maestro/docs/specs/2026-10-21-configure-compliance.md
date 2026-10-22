# Configure compliance check

**Status:** Approved
**Branch:** feat/configure-compliance

## Problem

`/maestro:configure` writes one static AGENTS.md block (`plugin/skills/configure/agents-block.md`). It lags behind Maestro's features, gives every project the same rules whatever it uses, and ignores text outside the block that contradicts Maestro (other workflow plugins, hand-run `git worktree`, hard-coded ports, a stale multiplexer). Nothing runs the check unless the user remembers to.

## Decisions (agreed with the user)

- **Trigger:** a plugin SessionStart hook. It runs in the main checkout only. It is silent when compliant, and otherwise prints one line suggesting `/maestro:configure`.
- **Stamp:** the begin marker carries the Maestro version, a short hash of the rendered block and the rule ids it contains.
- **Lint v1:** four groups of rules: other workflow plugins, manual git/gh, ports and multiplexer, and workflow contradictions.

## Design

New module `src/configure/`. It is pure and gets the config, file text and version as arguments. It does not read `process.env`.

### Facts (`facts.ts`)

`factsFor(cfg, version) → Facts`: tracker kind, service names, multiplexer, role names (custom roles plus enabled built-ins), whether any role has `models`, billing mode, `workflow.test_command`, `workflow.signoff_url`, pr gate config, and version.

### Manifest (`manifest.ts`)

`export const RULES: Rule[]`, where `Rule = { id, since, title, when(f): boolean, render(f): string }`.

The array order is the block order. It is the extension point: feat/merge-queue and feat/inbox-nudge each append one entry and add a test. Each rule's text is a short paragraph or a few bullets. The v1 rules are below; the condition is in parentheses.

| id | when | content |
|---|---|---|
| `worktrees` | always | start_work / `maestro start` per task; not in main; create_worktree/remove_worktree |
| `mcp-over-bash` | always | Prefer `maestro` MCP tools over Bash/CLI, with the mapping list; fall back only when there is no tool |
| `dispatch` | always | dispatch → wait loop; inbox/answer/send/resume/stop/status/costs; native subagents only for <1 min read-only work |
| `routing` | always | Omit `--tier` unless the plan names one or you are escalating; tag reviews `reviews: <run_id>` |
| `model-rotation` | any role has `models`, or billing set | Roles rotate across their `models`; billing mode (`api`/`subscription`) shapes cost reports; don't pin `--model` |
| `roles` | always | Use the project's roles, listed by name from facts; review diffs with `git diff` + `reviewer` when that role exists |
| `testing` | always | Full suite command = `workflow.test_command`; before the PR, dispatch `qa` on the cheapest cloud tier to run it once |
| `workflow` | `pm` role available | idea → prd → feature-start; ux-review before the PRD when the `ux-designer` role is available |
| `finish` | tracker github | pull-request (`pr_create`) → `pr_watch` → `pr_merge` (gates; signoff via `/maestro:signoff` when `signoff_url`/gates require it) → notify starter → `remove_worktree` on own branch last |
| `tracker` | tracker github | `issue_*` tools; triager → pm `prioritise epic` (today's Track-tasks paragraph) |
| `task-tree` | always | task_tree_create/task_add/task_update for multi-step work |
| `report-bug` | always | Bugs in Maestro itself go to `/maestro:report-bug`, not the project tracker |
| `ports` | services non-empty | Today's Dynamic ports section |
| `multiplexer` | mux ≠ none | Worktrees open as `<mux>` workspaces; use the configured mux only |

### Render (`render.ts`)

`renderBlock(facts) → { text, hash, ids }`. The begin line is:

```
<!-- maestro:begin v=<VERSION> h=<8-hex sha256 of body> rules=<id,id,…> (managed by /maestro:configure; edits inside are replaced) -->
```

The output is deterministic: the same facts and version always give byte-identical output.

### Check (`check.ts`)

`checkInstructions({ text, facts, file }) → Report`:

```ts
{
  file: "AGENTS.md" | "CLAUDE.md",
  block: "current" | "outdated" | "broken" | "legacy" | "missing",
  stamp: { v, h, rules } | null,
  edited: boolean,              // body hash ≠ stamped h (hand edits)
  missing: [{ id, title, since }], // expected rules not in the stamp (unstamped: rendered text not found)
  removed: [{ id }],            // stamped rules no longer expected
  conflicts: [{ line, text, rule, suggestion }],
  proposed: string,             // whole file with only the block replaced/appended (classification rules as in today's skill)
}
```

The target file resolution and the current/outdated/broken/legacy/missing rules stay as the skill describes them today; they move into code.

### Lint (`lint.ts`)

`LINT_RULES: { id, group, pattern, when?(f), negatable, suggestion }[]` runs on lines **outside** the block. When a rule is `negatable`, a line that matches `never|don't|do not|instead of|rather than|avoid|disabled` is skipped, so "use `start_work` rather than `git worktree`" does not trip. v1 rules:

- **plugins:** `superpowers:` / brainstorming / writing-plans / subagent-driven-development / executing-plans skill instructions; `docs/superpowers/` as the place for new specs → use `/maestro:idea`, `/maestro:prd`, `/maestro:feature-start`, `.maestro/docs/`.
- **git/gh:** `git worktree add|remove` → `start_work`/`create_worktree`/`remove_worktree`. `gh issue create|edit|close` (tracker github) → `issue_*`. `gh pr create|merge` → `pr_create`/`pr_merge`.
- **ports/mux:** `localhost:<n>`, `127.0.0.1:<n>` or `PORT=<n>` (services configured) → `<NAME>_PORT` from `.env.worktree` / `ports`. Naming `cmux` when the mux is herdr, or vice versa → the configured mux.
- **workflow:** work, commit or push directly in/to main → a worktree. "never remove your (own) worktree" → `remove_worktree` on your own branch as the last step. Always pinning `--tier` → omit it. Bypass flags (`--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions`, `danger-full-access`, `--dangerously-skip-permissions`) used affirmatively → remove.

Suggestions are advisory only. Code never edits outside the block.

### Entry points

- CLI `maestro configure check [--json] [--hook]`. It runs from any cwd, resolves the main checkout with `findMainCheckout`, and loads the config.
  - `--json` prints the Report.
  - Plain mode prints a short human summary.
  - `--hook` is for SessionStart. It exits 0 and prints nothing when the cwd is a linked worktree, when there is no `.maestro/config.yml`, on any error, or when `block === "current"` and there are no conflicts. Otherwise it prints SessionStart hook JSON whose `additionalContext` and `systemMessage` are one line, for example: `Maestro: AGENTS.md block is outdated (2 new rules since 0.2.0, 1 conflict) — run /maestro:configure.` Budget: no network and no subprocess beyond the one `git rev-parse`.
- MCP tool `configure_check` returns the Report.
- `plugin/hooks/hooks.json`: SessionStart → `maestro configure check --hook`, with timeout 5s.

### Skill (`plugin/skills/configure/SKILL.md`)

The "AGENTS.md instructions" section is replaced: call `configure_check` (or the CLI with `--json`). Then:

1. Show the block diff built from `proposed`.
2. Explain `missing`/`removed` with their `since`.
3. List each conflict as `line N: text → suggestion`.
4. Ask with AskUserQuestion: **Apply the block update (Recommended)**, **Apply block + selected suggestions**, or **Leave unchanged**. The second option asks a follow-up multiSelect over the conflicts.

The skill writes `proposed` for the block. For selected conflicts it makes targeted line edits and shows the diff. It never commits. `agents-block.md` is deleted.

## Testing

Test first. Tests live in `test/configure/` and use fixture AGENTS.md/CLAUDE.md files under `test/fixtures/configure/`:

- render snapshots per fact set and determinism;
- each classification;
- missing/removed/edited;
- each lint rule, positive and negated;
- the `--hook` cases: silent in a worktree, with no config, when compliant, and one line otherwise;
- MCP tool registration;
- a skill text test that it references `configure_check` and no longer references `agents-block.md`.

## Coordination

- chore/maestro-workflow (PR #16) owns AGENTS.md text outside the block. After it merges, we rebase and regenerate this repo's block. The PR proposes, rather than silently makes, removing the duplicated "How work flows here" bullets and moving the MCP-over-Bash rule into the block. The "superpowers disabled here" line stays outside.
- `src/version.ts` (0.1.0) and `plugin.json` (0.2.0) disagree. The stamp uses `VERSION`. Align `VERSION` to 0.2.0 and set `since` values against it.
