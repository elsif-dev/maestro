# Miestro herdr Adapter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `multiplexer: herdr` hosts Miestro's workers in herdr panes,
with spec 2.1's agent states and notifications.

**Architecture:**

- `src/mux/herdr.ts` implements `Multiplexer` over the `herdr` CLI.
  `src/mux/herdr-errors.ts` classifies herdr's results.
- Workers go in `workers` tabs of the dispatcher's herdr workspace, slotted
  by `store.panes.claim`. Each one is started through a 0600 launch
  script that deletes itself.
- Agent events are mapped to `pane report-agent` states, and
  notifications go through `notification show`.
- A `MuxName` type replaces the hard-coded `"none" | "cmux"`.

**Tech Stack:** TypeScript (Node ≥ 24.16), `node:test`. No new
dependencies.

**Spec:** `docs/superpowers/specs/2026-10-19-miestro-herdr-adapter-design.md`.
Read it with this plan.

**Precondition:** the spec 2.1 plan
(`docs/superpowers/plans/2026-10-19-miestro-mux-agents.md`) has been fully
executed on this branch. `AgentEvent`, `Notice`, `agentEvent?`, `notify?`
and the `"agent" | "notify"` capabilities exist in `src/mux/mux.ts`, and
`docs/research/2026-10-19-mux-agents-verification.md` records the
OpenCode event names.

## Global Constraints

- **Code rules** (`AGENTS.md`):
  - Erasable TypeScript only; relative imports end in `.ts`; no new
    dependencies.
  - `process.env` is read only in `src/config/` and `src/runner/`. The
    adapter gets `env` as an argument.
- **Tests** never call a real herdr. The only live use is in Tasks 1
  and 6, against a named test session (`herdr --session miestro-probe`)
  for the probe. Never run `herdr server stop` on the user's own session.
- **herdr calls:**
  - `--session <ref.session>` is passed when it is non-null and left out
    when it is null.
  - The call env is the adapter env without any `HERDR_*` key.
  - The timeout is 12 000 ms.
- **Names, exactly:**
  - agent `--source miestro`;
  - tabs `workers`, `workers-2`, … (`/^workers(-\d+)?$/`), at most 4 panes
    each;
  - fallback workspace label `miestro`;
  - claim namespace `herdr:<session ?? "default">:<workspace>`;
  - launch script `<runsDir>/<run>.<n>.launch.sh`, mode `0600`;
  - typed command `exec sh '<path>'`.
- **Sound map:** `warning` → `request`; `info` and `error` → `done`.
- **Commits:** end with the trailer lines in `AGENTS.md`.

## Review Focus

1. **An env value, argv word or runsDir path contains `'`, `$`, a
   backtick, a space or a newline.** The runner must receive it byte for
   byte, and nothing in it may run as shell code (Task 3).
2. **A label, notification title or body that starts with `-`** (for
   example `--clear`). herdr must take it as text, not as a flag
   (Tasks 1, 3 and 4).
3. **`HERDR_WORKSPACE_ID` names a workspace that has since been closed.**
   `host()` falls back to the `miestro` workspace instead of failing
   (Task 3).
4. **`pane run` fails after the script was written.** The script is
   deleted, the claim reservation is released, and `host()` throws
   (Task 3).
5. **The user's interactive shell in herdr is not POSIX** (fish, nu).
   The typed `exec sh '<path>'` must still start the runner (Task 1
   records it; Task 3 pins the exact typed text).

---

### Task 1: Live probe of the unverified herdr facts (no product code)

**Files:**
- Create: `docs/research/2026-10-19-herdr-adapter-probe.md`

- [ ] **Step 1:** Start an isolated server with `herdr --session
  miestro-probe server` in the background. Record each of the following
  with the exact command and its output:
  1. Whether error JSON goes to stdout, stderr or both, and its exit code,
     for `pane_not_found`, a missing tab, a missing workspace and
     `server_not_running`. Record the exact `code` strings.
  2. That `--session miestro-probe` works with an env of only `HOME` and
     `PATH`.
  3. That `pane list --workspace <ws>` filters, and the shape of
     `tab list --workspace <ws>` (label and order fields).
  4. That `pane rename <p> -- --clear`, or `pane rename <p> --clear`
     followed by a positional, sets the label literally. Record which
     form works. Do the same for `notification show` with a title and a
     body that start with `-`.
  5. That `pane run <p> "exec sh '/tmp/x y/a.sh'"` starts the script and
     the pane closes when it exits, in the user's login shell (`$SHELL`).
  6. That `pane report-agent` then `release-agent` with a different
     `--agent` behaves the same as in the spec's facts table.
- [ ] **Step 2:** Stop the probe server with `herdr --session
  miestro-probe server stop`. Write the findings doc, listing every
  difference from the spec. If the doc changes any spec fact, update
  this plan's later tasks to match before continuing. Commit.

### Task 2: Error classification and fake herdr

**Files:**
- Create: `src/mux/herdr-errors.ts`, `test/helpers/fake-herdr.ts`
- Test: `test/mux/herdr-errors.test.ts`, `test/helpers/fake-herdr.test.ts`

**Interfaces:**
- Produces:

```ts
// herdr-errors.ts
export const TIMEOUT_EXIT = -1;
export function classify(exit: number, stderr: string, stdout: string): "ok" | "gone" | "unavailable" | "error";

// fake-herdr.ts
export type FakeHerdrState = {
  frozen: boolean; nextId: number;
  workspaces: Array<{ id: string; label: string; nextTab: number; nextPane: number }>;
  tabs: Array<{ id: string; workspace: string; label: string; number: number }>;
  panes: Array<{ id: string; tab: string; workspace: string; terminal: string; cwd: string; label?: string; pid?: number; typed: string[] }>;
  agents: Record<string, { agent: string; state: string; source: string }>; // by terminal
  notifications: Array<{ title: string; body: string; sound: string }>;
};
export function fakeHerdr(dir: string): {
  bin: string; state(): FakeHerdrState; calls(): Array<{ argv: string[]; env: Record<string, string> }>;
  move(paneId: string): string; freeze(): void;
};
```

- [ ] **Step 1: Write the failing tests.**
  - `herdr-errors.test.ts`:
    - `classify(0, "", "{}")` is `ok`;
    - exit 1 with `pane_not_found`, `tab_not_found` or
      `workspace_not_found` (the codes Task 1 recorded), in stderr or in
      stdout, is `gone`;
    - `server_not_running` and `TIMEOUT_EXIT` are `unavailable`;
    - exit 2, unparsable output and any other code are `error`.
  - `fake-herdr.test.ts`:
    - `workspace create` / `tab create` / `pane split` return herdr's
      JSON shapes, with ids in the form `w1`, `w1:t2`, `w1:p3` and
      `term_<hex>`;
    - `pane run <p> "exec sh '<path>'"` spawns `sh <path>` with the
      pane's cwd and records the typed text;
    - a pane whose pid has died is gone from `pane list`;
    - `move()` gives the pane a new id and keeps its terminal;
    - when frozen, every call exits 1 with `server_not_running`;
    - `report-agent` / `release-agent` / `agent list`;
    - `notification show` returns `{"shown":false,"reason":"disabled"}`
      and records the call.
- [ ] **Step 2:** Run `node --test test/mux/herdr-errors.test.ts
  test/helpers/fake-herdr.test.ts` and expect FAIL.
- [ ] **Step 3:** Implement. The fake is a node script with a mkdir lock
  over a JSON state file, like `fake-cmux.ts`. It logs every call's argv
  and env to `state.json.calls`, and writes errors in the stream and
  with the exit code Task 1 recorded.
- [ ] **Step 4:** Run the tests again and expect PASS. Commit.

### Task 3: `herdrMux` hosting, liveness, close and label

**Files:**
- Create: `src/mux/herdr.ts`
- Test: `test/mux/herdr.test.ts`

**Interfaces:**
- Consumes: Task 2's `classify` and `fakeHerdr`; `store.panes.claim`
  (`src/store/panes.ts`).
- Produces:

```ts
export type HerdrRef = { session: string | null; workspace: string; tab: string; pane: string; terminal: string };
export function herdrMux(o: { env: Record<string, string>; store: Store; runsDir: string; bin?: string; now?: () => number }): Multiplexer;
// name "herdr"; capabilities new Set(["agent", "notify"]) (methods for those come in Task 4)
export function shQuote(s: string): string; // single-quote, ' → '\''
```

- [ ] **Step 1: Write the failing tests** in `test/mux/herdr.test.ts`.
  Its `setup()` mirrors `cmux.test.ts`'s: a fake bin on `PATH`, an
  `openStore` store and an `addRun` with `mux: "herdr"`.
  - **Caller's workspace.** With `HERDR_SESSION=s1` and
    `HERDR_WORKSPACE_ID=<a fake ws>` set:
    - the first host creates a tab labelled `workers` in that workspace;
    - hosts 2–4 split into that tab, and host 5 creates `workers-2`;
    - every call carries `--session s1`, and no call env has a `HERDR_*`
      key;
    - `ref.session === "s1"`.
  - **Duplicate tab.** If the workspace has two tabs labelled `workers`
    (created directly in the fake), the next split goes into the
    lowest-numbered one.
  - **Fallback workspace.** With no herdr env, two hosts create one
    `miestro` workspace with `--no-focus`. Neither call has `--session`,
    and `ref.session === null`. A closed `HERDR_WORKSPACE_ID` falls back
    the same way (Review Focus 3).
  - **Launch script.**
    - The typed text is exactly `exec sh '<runsDir>/<run>.<n>.launch.sh'`.
    - The script is gone once the runner is up, and its mode was `0600`
      (stat it from a fake-bin hook before `run` returns).
    - A runner argv that prints its env and argv as JSON gets exactly
      `h.env` and `h.argv` when the values contain `'`, `$`, a backtick,
      a space and a newline, and a runsDir containing a space and a `'`
      (Review Focus 1).
    - No env value appears in any logged herdr argv.
  - **`pane run` fails** (make the fake fail `run` once). `host()`
    rejects, the script is deleted, and `store.paneRows("herdr:…")` has
    no reservation (Review Focus 4).
  - **`alive`.** It returns true while the runner runs and false after it
    exits. It still returns true after `move()`. A frozen fake throws
    `MuxUnavailable`, and so does a malformed ref.
  - **`close`.** It returns `"closed"` and then the pane is gone. Called
    again it returns `"gone"`. After `move()` it closes the new pane id.
  - **`label`.**
    - It renames the pane, and after `move()` it renames the moved pane.
    - A label of `--clear` is set literally, using Task 1's form
      (Review Focus 2).
    - When frozen it resolves.
- [ ] **Step 2:** Run `node --test test/mux/herdr.test.ts` and expect
  FAIL.
- [ ] **Step 3:** Implement, following spec "Design" sections
  `host()` through `alive`, `close` and `label`:
  - `call(session, args)` uses `execFile` and `classify`. It throws
    `MuxUnavailable` for `unavailable`, and a private
    `HerdrCallError{kind}` otherwise.
  - `resolvePane(ref)` returns the current `pane_id` for `ref.terminal`,
    or null when it is gone. It looks in the scoped `pane list` first,
    then the unscoped one.
  - For `listLive` and `create`, see the spec. No `reuse` is passed to
    `claim`.
  - Write the script with `writeFileSync(path, body, { mode: 0o600 })`.
    Its body is `rm -- "$0"\nexec env -i <shQuote(K=V)…> <shQuote(argv)…>\n`.
    In a `catch` around `pane run`, `rmSync(path, { force: true })` and
    rethrow.
- [ ] **Step 4:** Run `node --test test/mux/herdr.test.ts` and expect
  PASS. Commit.

### Task 4: `agentEvent` and `notify`

**Files:**
- Modify: `src/mux/herdr.ts`
- Test: `test/mux/herdr.test.ts`

**Interfaces:**
- Consumes: spec 2.1's `AgentEvent` and `Notice` from `src/mux/mux.ts`,
  and the OpenCode event names in
  `docs/research/2026-10-19-mux-agents-verification.md`.
- Produces: `export const HERDR_EVENT_STATE: Record<string, "idle" | "working" | "blocked" | "release">`
  in `herdr.ts`.

- [ ] **Step 1: Write the failing tests.**
  - **Sequences.** For each runtime, spec 2.1's runner sequence (for
    Claude and Codex: `SessionStart`, `UserPromptSubmit`,
    `PermissionRequest`, `UserPromptSubmit`, `SessionEnd`; for OpenCode,
    its own names) leaves the fake's agent on that terminal in states
    `idle`, `working`, `blocked`, `working`, then removed. Each report is
    exactly `pane report-agent <pane> --source miestro --agent <runtime>
    --state <s>`, and the end is `pane release-agent <pane> --source
    miestro --agent <runtime>`.
  - **No-op events.** `SubagentStart` and an unknown event make no herdr
    call.
  - **After a move.** Following `move()`, events go to the new pane id.
  - **`notify` sound.** `warning` sends `--sound request`; `info` and
    `error` send `--sound done`.
  - **`notify` text.** A title of `-x` and a body of `--y` arrive
    literally (Review Focus 2).
  - **Errors.** When frozen, `agentEvent` and `notify` resolve.
  - **Capabilities.** `capabilities` is exactly `{agent, notify}`.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement `HERDR_EVENT_STATE` from the spec's table,
  plus the OpenCode names from the verification doc. Unmapped events are
  no-ops. Swallow all errors.
- [ ] **Step 4:** Run `node --test test/mux/herdr.test.ts` and expect
  PASS. Commit.

### Task 5: `MuxName` wiring

**Files:**
- Modify:
  - `src/mux/mux.ts` (`export type MuxName = "none" | "cmux" | "herdr"`;
    `Multiplexer.name: MuxName`);
  - `src/mux/select.ts` (`muxFor(name: MuxName, …)` with a `herdr` case
    → `herdrMux({ env, store, runsDir })`);
  - `src/config/schema.ts` (the `multiplexer` type and the `z.enum`, with
    the error text `known: cmux, herdr, none`);
  - `src/cli/args.ts` (`parseMux`, its error `use none, cmux or herdr`,
    and the usage text);
  - `src/cli/context.ts`, `src/dispatch/launch.ts` (`resolveMux`,
    `LaunchOpts.mux`);
  - `src/runner/run.ts` (build `muxFor(attempt.mux as MuxName, …)`,
    falling back to `none` for an unknown name);
  - `src/mcp/tools.ts` (both `mux` enums).
- Test: `test/config/load.test.ts`, `test/cli/cli.test.ts`,
  `test/cli/mcp.test.ts`, `test/mux/herdr.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `multiplexer: herdr` loads, and `multiplexer: tmux` fails with
    `known: cmux, herdr, none`.
  - `parseMux("herdr")` returns `"herdr"`, and `parseMux("x")` throws
    the new message.
  - The MCP `dispatch` and `resume` schemas accept `mux: "herdr"`.
  - `muxFor("herdr", …).name === "herdr"`.
  - A runner whose attempt has `mux: "herdr"` sends its lifecycle events
    to the fake herdr, using `test/runner/harness.ts` the way the spec
    2.1 runner tests do.
- [ ] **Step 2:** Run and expect FAIL.
- [ ] **Step 3:** Implement. `grep -rn '"none" | "cmux"\|"cmux", "none"\|"none", "cmux"' src`
  must return nothing afterwards.
- [ ] **Step 4:** Run `npm test` and `npm run typecheck`; both must
  pass. Commit.

### Task 6: Live check and docs

- [ ] **Step 1:** From a herdr pane in the user's session, dispatch one
  worker per runtime with `--mux herdr`, on the cheapest tier, each
  asking one question.
  - `herdr agent list` shows the runtime name, then `working`, then
    `blocked` while the question is open.
  - Answer it.
  - The workers sit in a `workers` tab of the dispatcher's workspace, and
    each pane closes when its run ends.
  - Close only the panes and tabs that Miestro created.
- [ ] **Step 2:** Update `README.md`:
  - the `multiplexer:` comment;
  - the `--mux none|cmux|herdr` rows;
  - the multiplexers paragraph, covering herdr's workspace and tab
    placement, the `miestro` fallback workspace, and the fact that
    Miestro never starts a herdr server.

  Add a herdr line to `plugin/skills/miestro-dispatch/SKILL.md` where it
  describes what the developer sees in cmux. Record the live results in
  `docs/research/2026-10-19-herdr-adapter-probe.md`. Commit.
