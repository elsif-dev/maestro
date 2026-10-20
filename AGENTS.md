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
- Tests never call a real model CLI or a real cmux session. Run them with `npm test`.
- Work test first.
- Never pass `--dangerously-bypass-approvals-and-sandbox`, `bypassPermissions` or `danger-full-access`.

## Dispatching work

After milestone A, dispatch implementation and review tasks through Maestro (the `maestro` MCP tools or the `maestro` CLI) with this repo's roles: `explorer`, `reviewer`, `ts-writer`, `docs-writer` (see `.maestro/config.yml`). Use native subagents only for read-only exploration under one minute.

Writer roles run in per-run git worktrees. Review a run's branch with `git diff <base>..<branch>` using the report's worktree base and branch, then merge the branch when ready.

## Commits

Every commit message ends with:

```
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01AGSeFDjrSCgyhqAU2bpL7d
```
