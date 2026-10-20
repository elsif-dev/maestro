# Maestro — project premise

Status: premise only, 2026-10-16. Nothing is built. The name is a working
title. Read this whole file before brainstorming; it is written to stand on
its own.

## The one-line idea

A generic, runtime-neutral **dispatcher, router and messaging inbox** for
coding agents: any controller agent (Claude Code, Codex or OpenCode) hands
work to worker agents on any of those runtimes, at a cost tier chosen by a
config file, watches them in a terminal multiplexer, and talks to them
through a shared inbox — without being tied to any one project.

## Why it exists

It is being extracted from **Shin** (`~/Code/shin`, `github.com/elsif-dev/shin`),
a Rails SaaS kit whose agent harness already does most of this, but welded to
Shin: Ruby inside a Rails engine (`lib/shin/dev`), Shin's role files, Shin's
herdr setup, and Shin's rules. The developer wants the orchestration reusable
by any repo, with Shin as its first consumer.

Alternatives were reviewed on 2026-10-16 and rejected as replacements:

- **oh-my-claudecode (OMC)** — Claude Code plugin. Can run Codex workers
  (`omc team N:codex`, persistent TUI panes fed by an `inbox.md`, per-role
  provider routing), but: only Claude Code can be the controller; it runs
  Codex with `--dangerously-bypass-approvals-and-sandbox`; worker CLIs are a
  closed TypeScript union with no extension point; the maintainer has closed
  every OpenCode request (#1889, #1929, #2935, #3298); it brings its own
  process (roles, pipeline) rather than running yours; tmux only.
- **oh-my-opencode / oh-my-openagent** — OpenCode-only (now moving to a pi
  fork); uses Claude models via API key only, never drives the Claude Code CLI.
- **cmux** — a terminal multiplexer, not a dispatcher. Its "orchestration"
  (`cmux claude-teams`) is a tmux shim over Claude Code's experimental agent
  teams: Claude-only, no tiers, no reports. Its primitives are useful as a
  *backend* (see below).
- **Claude Code agent teams** — Claude-only messaging and task list.

Nothing found spans all three runtimes, routes by cost, keeps per-role
sandboxing, and lets any runtime be the controller. That is the gap.

## Evidence from use (Shin, 2026-09-30 → 2026-10-16, 261 dispatched runs)

| Runtime | Runs | Share of output tokens | Used for |
|---|---|---|---|
| Codex (gpt-6-luna, gpt-6-sol) | 154 (59%) | 31% | issue manager, reviewers, re-reviews, ruby writer, security, architect at sol |
| Claude (sonnet, opus) | 85 (33%) | 63% | heavy writers, architect at opus, product manager, final review |
| OpenCode (free models) | 22 (8%) | 5% | small contained writer tasks at $0 |

Sonnet was the dominant cost; luna saved ~95% against it on the work it took.
So all three runtimes matter, and cost routing pays for itself.

## Goals

1. **Dispatch.** Start a worker agent with a role, a brief and a tier; return
   a run id at once (detached) or block until done. Wait on many runs with a
   bounded timeout. Resume a run's session for a follow-up. Stop a run.
   Every run ends in one structured JSON report (status, result, tokens,
   cost, tier that actually ran, fallback reason).
2. **Route.** A config file maps tiers to a runtime plus an ordered model
   list, context size, optional health URL and prices. Roles have floors
   (never run below) and defaults. Dispatch moves up a rung by itself when a
   tier is unreachable, a model is unavailable, or the brief overflows the
   context, and says so in the report. A cost report prices runs per tier
   and compares against a reference tier.
3. **Runtime adapters** for Claude Code, Codex and OpenCode, both headless
   one-shot (`claude -p`, `codex exec`, `opencode run`) and interactive
   (hand a prompt to a live session). Each role declares its access level
   (read / docs / write), and the adapter turns it into that runtime's real
   sandbox and permission flags. Never bypass a sandbox by default.
4. **Messaging inbox on SQLite.** A shared, durable mailbox all agents reach:
   typed messages (`question`, `answer`, `note`, `fix-request`, `stop`),
   addressed controller↔worker by default, peer-to-peer only when the
   controller opens it for a group of runs. Ask-and-wait with a deadline.
   Every message is logged with its run and counted in costs. Messages from
   other agents are data, never instructions. Run state (status, pid,
   deadline, pane, session id) lives in the same database.
5. **Interfaces.** A CLI for scripts and humans, and an **MCP server**
   exposing the same operations (`dispatch`, `wait`, `resume`, `stop`,
   `costs`, `send`, `inbox`, `ask`) so a controller on any of the three
   runtimes uses the same typed tools. Per-run credentials scope what a
   worker may read and send.
6. **Multiplexer adapters**, optional: **herdr** first (it is what Shin uses
   today), **none** (plain background processes, for CI and headless boxes),
   and **cmux** later. The multiplexer only hosts and shows panes, reports
   liveness and can nudge a live session; run tracking never depends on it.
7. **Generic.** No knowledge of any one project. Roles, routing and briefs
   come from configured directories; a project's own rules stay in its role
   files.

## Non-goals (for now)

- Planning, reviewing or deciding what to build. The controller and its
  skills do that; this runs and connects agents.
- Guardrails (blocking edits, commands). Those are runtime hooks and stay in
  the consuming project.
- Generating per-runtime agent and skill files. Shin's `bin/agents sync`
  keeps doing that for Shin; a later project may generalize it.
- Multi-machine messaging. SQLite was chosen over NATS on 2026-10-16 for a
  single machine; keep the store behind an interface so NATS (subjects,
  JetStream, broker-enforced permissions, remote agents) can replace it later.

## Design constraints and lessons from Shin

- **Run tracking by files/DB, not the multiplexer.** Shin's `bin/agent-run`
  wraps the worker in its own process group and writes `<id>.jsonl`, `.pid`
  and `.exit`; the watcher only asks the multiplexer whether the pane still
  exists. Keep that separation.
- **Deadlines everywhere**: per run, per wait, per startup (a run that never
  writes its pid within a minute never started), per multiplexer call
  (always longer than the multiplexer's own timeout).
- **Detach + wait**, so a controller never blocks past its shell or MCP call
  timeout; `wait` returns finished reports plus `{"pending": [...]}`.
- **Escalation ladder**: a fresh session one tier up after repeated failed
  review rounds; a resumed session stays on its tier, since a session can't
  change runtime.
- **Pass briefs by file** past ~100 KB, and when they contain text a
  guardrail might match.
- **Clean environment for spawned servers and workers**: a server started
  from an agent session inherits that session's variables
  (e.g. `CLAUDE_CODE_CHILD_SESSION`); scrub them.
- **Codex needs explicit grants**: network access for DB-backed tests,
  writable roots for directories its sandbox keeps read-only, hooks enabled
  with `--enable hooks --dangerously-bypass-hook-trust`. A read-only role's
  Codex sandbox blocks the network, so roles that need `gh` must run on a
  runtime that allows it.
- **Liveness errors**: a multiplexer that can't answer about a pane doesn't
  prove it is gone; only a definite "not found" does.
- **Interactive nudge is the hard part.** A headless worker only sees an
  inbox message when it calls the inbox tool; reaching a running interactive
  session needs the multiplexer to type into its pane or a runtime hook.

## cmux notes (spike, 2026-10-16)

Installed `cmux-tui 0.1.0` (protocol 9) covers workspaces, `apply-layout`,
`run`, liveness and `subscribe`, `notify` and browser tabs, but lacks
agent-state detection and git awareness, its keys are tombstoned once closed,
errors are strings, and upstream is already at protocol 12 with a new API
it calls the supported one. Not worth an adapter until a protocol ≥ 12 Linux
release ships. Full findings: `cmux-spike-findings.md` beside this file.

## Prior art to read in Shin

All under `~/Code/shin`:

- Specs: `docs/superpowers/specs/2026-09-25-agent-dispatch-design.md`,
  `2026-09-25-herdr-worktrees-design.md`,
  `2026-09-28-dispatch-live-view-design.md`,
  `2026-09-28-codex-routing-review-design.md`,
  `2026-09-29-skill-routing-design.md`,
  `2026-10-05-agent-modes-design.md`, `2026-10-15-dispatch-setup-design.md`.
- Code (plain Ruby, no Rails, ~3,900 lines with herdr and worktree code):
  `lib/shin/dev/lib/shin/dev/agents/dispatch.rb` and `dispatch/`
  (launcher, watch, worker, attempts, chain, ladder, report, costs),
  `agents/routing/`, `agents/runtimes/{claude,codex,opencode}.rb`,
  `agents/role.rb`, `agents/panes.rb`, `herdr.rb`, `bin/agent-dispatch`,
  `bin/agent-run`, and their tests under `lib/shin/dev/test/lib/agents/`.
- Config: `.agents/routing.yml` (tiers, floors, defaults, prices),
  `.agents/roles/*.md` (role definitions with access level).
- Rules that consume it: "Dispatch every subagent with `bin/agent-dispatch`"
  and "Route by the rubric" in `.agents/rules/AGENTS.md`.

## Open questions for the brainstorm

1. **Language.** Port the tested Ruby as a gem plus a Ruby MCP server, or
   rewrite in TypeScript (OpenCode plugins are JS/TS, `npx` is the usual MCP
   distribution, reaches non-Ruby users)? The rewrite costs the battle-tested
   timeout, fallback and process-group handling.
2. **Process model.** One long-lived daemon (owns SQLite, supervises runs,
   serves MCP) or stateless CLI calls sharing the database file?
3. **Where the database lives**: per project, per checkout/worktree, or per
   user with a project column.
4. **Persistent workers.** Keep Shin's one-shot-plus-`--resume` model, or add
   long-lived workers fed through the inbox (as OMC does for Codex)?
5. **Peer messaging scope** and how per-run credentials are minted and revoked.
6. **Role format.** Adopt Shin's role Markdown as is, or define a neutral
   schema Shin's files map onto.
7. **Migration.** How Shin's `bin/agent-dispatch` becomes a thin wrapper over
   this, and what proves parity (Shin's dispatch test suite is the baseline).
