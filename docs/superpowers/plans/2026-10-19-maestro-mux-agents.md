# Maestro Mux Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every agent Maestro spawns shows up in the multiplexer under its
runtime's name. Its state is live, and the developer gets notifications
when a worker starts, asks a question, finishes, or spawns a native
subagent.

**Architecture:**

- `Multiplexer.reportAgent` is replaced by `agentEvent` and `notify`.
  cmux implements them with `agent hook emit` and `notification create`.
- The runner sends native lifecycle events.
- Launch, the worker server and conclusion raise notifications.
- Each runtime's native subagent hook calls one hidden command,
  `maestro _agent-event`, which forwards to the attempt's mux.

**Tech Stack:** TypeScript (Node ≥ 24.16), `node:test`. No new
dependencies.

**Spec:** `docs/superpowers/specs/2026-10-19-maestro-mux-agents-design.md`.
Read it with this plan. Spec 1, spec 2 and `AGENTS.md` still bind.

## Global Constraints

- **Code rules:**
  - Erasable TypeScript only; relative imports end in `.ts`; no new
    dependencies.
  - `process.env` may be read only in `src/config/`, `src/runner/` and
    the CLI bootstrap.
- **Event names, exactly:**

  | | Claude and Codex | OpenCode |
  |---|---|---|
  | Spawn | `SessionStart`, then `UserPromptSubmit` | Task 1's verified names |
  | Question opens | `PermissionRequest` | `permission.asked` |
  | Answered | `UserPromptSubmit` | Task 1's verified names |
  | Exit or crash | `SessionEnd` | Task 1's verified names |

- **cmux calls, exactly:**
  - `agent hook emit --source <runtime> --event <event> --terminal <ref.surface>`
  - `notification create --title <t> --body <b> --level <info|warning|error>`
- **Notification copy:** use the exact titles, bodies and levels in the
  spec's "Notifications" table. Bodies are truncated to 120 characters,
  with control characters stripped.
- **Error handling:**
  - The finish notification is sent only after the conclusion transaction
    commits.
  - Every agent and notify call is best effort; errors are swallowed.
  - `_agent-event` always exits 0.
- **Codex flags:**
  - Every Codex worker gets `--enable hooks --dangerously-bypass-hook-trust`
    (the developer's decision, 2026-10-19).
  - `--dangerously-bypass-approvals-and-sandbox` stays forbidden.
- **Worker env:** gains `MAESTRO_AGENT_EVENT`, a JSON array of the argv
  prefix `<node> <main> _agent-event <run>/<n>`.
- **Testing:** tests never use a real model or a real cmux. The only live
  runs are in Tasks 1 and 6.
- **Commits:** end with the trailer lines in `AGENTS.md`.

## Review Focus

Each line names a case the spec implies but its tests don't directly
exercise, and the task whose tests must cover it.

1. **A subagent's description contains quotes, `$(…)` or newlines.** The
   hook command must not let it run shell code. Pass it as data (stdin or
   a JSON field), never interpolated into a command string (Task 5).
2. **A worker spawns ten subagents quickly.** That gives ten
   notifications with no crash. `_agent-event` processes are short-lived
   and don't keep store handles open (Task 4).
3. **Under the `none` multiplexer.** Hooks still run but make no calls,
   and nothing is printed to the worker's stdout (Tasks 4 and 5).
4. **A question body is 5 KB and multi-line.** The notification body is
   its first line, ≤120 characters, with no control characters (Task 4).
5. **A conclusion transaction that rolls back.** No finish notification
   is sent (Task 4).

---

### Task 1: Live probe of native subagent hooks (native subagent, no product code)

**Files:**
- Create: `docs/research/2026-10-19-mux-agents-verification.md`

- [ ] **Step 1:** For each runtime, run one headless worker from a linked
  git worktree that is told to spawn exactly one subagent. Use Claude on
  sonnet, Codex on luna and OpenCode on a free model. The worker gets a
  stub hook or plugin that appends its argv, env and stdin to a file in
  the scratchpad.
  - **Claude:** add `hooks.SubagentStart` to `--settings`.
  - **Codex:** find how `codex exec` takes per-run hooks (try a `-c hooks…`
    override, then a per-run hooks file via `CODEX_HOME` or a flag), with
    `--enable hooks --dangerously-bypass-hook-trust`.
  - **OpenCode:** a local plugin file listed in `OPENCODE_CONFIG_CONTENT`
    `plugin`. Find the event emitted when the task tool or a subagent
    starts.
- [ ] **Step 2:** Also find:
  - OpenCode's event names for "working" and for session end, if they
    exist (feed them to a throwaway cmux session with `agent hook emit`
    and read back `agent list`);
  - how each runtime hands the subagent type or description to the hook
    (stdin JSON field, env var, or event payload).
- [ ] **Step 3:** For each runtime, record: the exact config that works,
  whether the hook fired headless, the event name, the payload field, and
  anything that differs from the spec. Clean up the probe worktree,
  sessions and files, then commit the doc.

### Task 2: Mux interface and cmux agentEvent/notify; fake cmux

**Files:**
- Modify: `src/mux/mux.ts` (add `agentEvent?` and `notify?`, and the
  capabilities `"agent"` and `"notify"`; keep `reportAgent` until Task 3
  removes it), `src/mux/cmux.ts`, `test/helpers/fake-cmux.ts`
- Test: `test/mux/cmux.test.ts`, `test/helpers/fake-cmux.test.ts`

**Interfaces:**
- Produces:

```ts
type AgentEvent = { source: Runtime; event: string };
type Notice = { title: string; body: string; level: "info" | "warning" | "error" };
agentEvent?(ref: unknown, e: AgentEvent): Promise<void>
notify?(ref: unknown, n: Notice): Promise<void>
```

- [ ] **Step 1: Write the failing tests.**
  - The fake implements `agent hook emit`:
    - the first source on a terminal sets `extra.agent`, with source
      `hook`;
    - later sources are ignored;
    - the spec's event-to-state table applies;
    - `SessionEnd` removes the agent.
  - The fake ignores `agent report --source socket` on a hook-registered
    terminal.
  - The fake implements `notification create` and `notification list`.
  - cmux `agentEvent` issues exactly
    `agent hook emit --source claude --event SessionStart --terminal <surface>`.
  - cmux `notify` issues exactly `notification create … --level warning`.
  - Errors are swallowed.
  - `capabilities` includes `agent` and `notify`.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement. Keep `reportAgent` working, so the branch
  still typechecks.
- [ ] **Step 4:** Run `test/mux/*` and `test/helpers/fake-cmux.test.ts`.
  Commit.

### Task 3: Runner sends native lifecycle events

**Files:**
- Modify: `src/runner/run.ts`
- Test: `test/runner/run.test.ts`

**Interfaces:**
- Consumes: Task 2's `agentEvent`.
- Produces: `lifecycleEvents(runtime: Runtime): {spawn: string[]; blocked: string; resumed: string; end: string}`,
  using the Global Constraints names, and Task 1's names for OpenCode.

- [ ] **Step 1: Write the failing tests.**
  - On the fake cmux, a worker that asks, is answered and exits produces
    the events
    `SessionStart, UserPromptSubmit, PermissionRequest, UserPromptSubmit, SessionEnd`
    in order.
  - The fake's states are `idle → working → blocked → working`, then the
    agent is removed.
  - Identity is the runtime, checked for each of Claude, Codex and
    OpenCode, using OpenCode's names for OpenCode.
  - The crash path sends `SessionEnd`, best effort.
  - The existing ordering, late-pane-ref and frozen-clock tests still pass
    after being adapted to events.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement. Replace the `reportAgent` queue with an
  `agentEvent` queue and keep the rest of the existing machinery. Then
  remove `reportAgent` and `AgentState` from `src/mux/mux.ts` and
  `src/mux/cmux.ts`, along with their tests.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Commit.

### Task 4: `_agent-event` command and the notifications

**Files:**
- Create: `src/mux/agent-notify.ts`
- Modify: `src/cli/main.ts` and `src/cli/args.ts` (hidden `_agent-event`),
  `src/dispatch/launch.ts` (start notification after a successful host),
  `src/mcp/worker.ts` (question notification after `askQuestion`),
  `src/dispatch/wait.ts` (finish notification after the conclusion
  commits)
- Test: `test/mux/agent-notify.test.ts`, `test/cli/cli.test.ts`,
  `test/dispatch/launch-wait.test.ts`, `test/mcp/worker.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces:

```ts
function attemptMux(o: { cfg: Config; store: Store; env: Record<string,string>; runId: string; n?: number }): { mux: Multiplexer; ref: unknown; attempt: Attempt } | undefined
function notifyStarted(o: { mux; ref; role: string; tier: string; label: string }): Promise<void>
function notifyQuestion(o: { mux; ref; role: string; body: string }): Promise<void>
function notifyFinished(o: { mux; ref; role: string; status: string; result: string }): Promise<void>
function noticeBody(text: string): string   // first line, control chars stripped, ≤120 chars
// CLI: maestro _agent-event <run>/<n> <event> [--detail <text>] — always exit 0, prints nothing
```

- [ ] **Step 1: Write the failing tests.**
  - The exact copy for each notification, from the spec's table.
  - Review Focus 4: a 5 KB multi-line question gives the first line,
    ≤120 characters.
  - Review Focus 5: a conclusion whose transaction throws sends no
    finish notification; a successful one sends exactly one.
  - `_agent-event r/1 SubagentStart --detail "Explore"` on the fake cmux
    sends `agent hook emit --source <runtime> --event SubagentStart`
    plus `notification create --title "maestro: <role> spawned a subagent" --body "Explore" --level info`.
  - An unknown attempt exits 0 with no output.
  - Review Focus 3: under `none`, no calls and no output.
  - Review Focus 2: ten `_agent-event` processes in parallel all exit 0,
    and ten notifications are recorded.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement. `_agent-event` opens and closes its own
  store and never throws out.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`. Commit.

### Task 5: Runtime subagent hooks

**Files:**
- Create: `src/runtimes/opencode-plugin.ts` (built to
  `dist/runtimes/opencode-plugin.js`)
- Modify: `src/runtimes/runtime.ts` (`CommandSpec.agentEvent?: string[]`,
  the argv prefix), `src/runtimes/claude.ts`, `src/runtimes/codex.ts`,
  `src/runtimes/opencode.ts`, `src/runtimes/env.ts` (allowlist adds
  `MAESTRO_AGENT_EVENT`), `src/dispatch/launch.ts` (fills
  `spec.agentEvent` from `ctx.self` + `["_agent-event", "<run>/<n>"]`)
- Test: `test/runtimes/*.test.ts`, `test/runtimes/opencode-plugin.test.ts`

**Interfaces:**
- Consumes: Task 1's verified configs; Task 4's `_agent-event`.

- [ ] **Step 1: Write the failing tests.**
  - **Exact argv and settings per runtime:**
    - Claude: the `--settings` JSON has `hooks.SubagentStart` running the
      `_agent-event` prefix with `SubagentStart`.
    - Codex: always carries `--enable hooks --dangerously-bypass-hook-trust`,
      never `--dangerously-bypass-approvals-and-sandbox`, plus the
      verified per-run hooks config.
    - OpenCode: `OPENCODE_CONFIG_CONTENT.plugin` contains the built plugin
      path.
  - **Review Focus 1:** a subagent description of
    `"; rm -rf ~ #` and `$(touch /tmp/pwn)` reaches `_agent-event` as a
    single literal `--detail` argument, and no shell expansion happens.
    Hooks get the detail from the runtime's stdin JSON, or the plugin
    passes it as an argv element, never through a shell string.
  - **Plugin unit test:** the handler, given a fake `$`/spawn, runs
    `$MAESTRO_AGENT_EVENT SubagentStart --detail <agent>`.
  - **No agent event set:** argv is unchanged, so the existing exact
    tests stay green.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement. If a Claude command hook can't pass the
  detail without a shell, run a tiny wrapper (`<node> <main> _agent-event
  <run>/<n> SubagentStart --detail-from-stdin`) that reads the hook's
  stdin JSON itself. Add `--detail-from-stdin` to `_agent-event` (Task 4
  owns the command, so make this small extension here).
- [ ] **Step 4:** Run `npm test`, `npm run typecheck` and `npm run build`
  (the plugin's `.js` exists). Commit.

### Task 6: Live check and docs

- [ ] **Step 1:** For each runtime, dispatch one worker in real cmux that
  spawns one subagent and asks one question.
  - `cmux agent list` shows the runtime name, then `working`, then
    `blocked` while the question is open.
  - Answer it.
  - `cmux notification list` shows the started, asks, subagent and
    finished notifications.
- [ ] **Step 2:** Update `README.md` (multiplexers section) and
  `plugin/skills/maestro-dispatch/SKILL.md` (what the developer sees in
  cmux). Record the results in the verification doc. Commit.
