# Maestro task tree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repo, implementation and review are dispatched through Maestro roles (`dev`, `reviewer`) per AGENTS.md.

**Goal:** A shared, per-goal task tree in the Maestro store that the controller and its dispatched workers read, claim, split and check off, with changes surfacing through `wait`.

**Architecture:** New tables in the SQLite store, one operations module (`src/tasks/tree.ts`) plus a pure view module (`src/tasks/view.ts`), thin wrappers on both MCP servers and the CLI. Run conclusion is funnelled through one `concludeRun` that also releases the run's tasks; dispatch binds a task and grants a `tasks:<tree>` token scope; resume re-binds.

**Tech Stack:** Node ≥24.16, ESM, erasable TypeScript, `node:sqlite`, `zod`, `@modelcontextprotocol/server`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-10-20-maestro-task-tree-design.md`

## Global Constraints

- Node `>=24.16`, ESM; erasable TypeScript only (no `enum`, `namespace`, parameter properties); relative imports end in `.ts`.
- Runtime deps only `yaml`, `zod`, `@modelcontextprotocol/server`; no new dependencies.
- Only `src/config/` and `src/runner/` read `process.env`.
- Tests never call a real model CLI or mux; run with `npm test`; `npm run typecheck` green.
- Every store write is one short `store.tx`; nested `tx` joins the outer one.
- Every error message starts `tasks: ` and is thrown as `TaskError`; CLI maps it to exit 2, MCP to a tool error.
- Ids: trees `"tt_" + 8 hex`, tasks `"t_" + 8 hex` (`randomBytes(4).toString("hex")`).
- Body cap 16384 bytes (`BODY_MAX_BYTES` from `src/inbox/inbox.ts`); overflow written to `<runsDir>/<task-id>.body.md`, body becomes `[body too large; full text at <path>]`.
- Worker-written text handed to any agent is wrapped with `frame()` from `src/inbox/framing.ts`, `kind="task"`.
- Commit messages end with the two trailer lines in AGENTS.md.

## Review Focus

1. **A worker marks its task done and then exits normally in the same instant `wait` concludes it.** Expected: the task stays `done`; release only touches `open`/`in_progress`. Test in Task 5.
2. **Two workers call `claim {}` at once on a tree with one ready task.** Expected: exactly one gets it, the other gets `{status:"none_ready"}`, not an error. Test in Task 4.
3. **The controller reopens a task in an auto-closed tree.** Expected: the tree reopens (`closed_at` cleared) and workers can act again. Test in Task 4.
4. **A worker whose run was resumed calls a task tool with its old token.** Expected: `inbox: invalid or revoked token`; the child's new token works on the re-bound task. Test in Task 6.
5. **`wait` on runs with no tree.** Expected: `tasks: []`, behaviour and exit codes unchanged from today. Test in Task 8.

---

### Task 1: Store tables and methods

**Files:**
- Modify: `src/store/migrations.ts` (append one migration)
- Modify: `src/store/store.ts` (types, `Run.task_tree`, `Store.tasks`)
- Modify: `src/store/sqlite.ts` (implement `tasks`, map `runs.task_tree`)
- Test: `test/store/task-tables.test.ts`

**Interfaces:**
- Produces (in `src/store/store.ts`):
  ```ts
  export type TaskState = "open" | "in_progress" | "done" | "failed" | "cancelled";
  export type TaskTree = { id: string; title: string; worktree?: string; issue_ref?: string; created_at: number; closed_at?: number };
  export type Task = { id: string; tree_id: string; parent_id?: string; title: string; body?: string; body_path?: string;
    state: TaskState; assignee?: string; created_by: string; note?: string; note_by?: string; position: number;
    created_at: number; updated_at: number };
  export type TaskDep = { task_id: string; depends_on: string };
  export type TaskEventKind = "created" | "claimed" | "state" | "note" | "edited" | "released" | "rebound" | "tree_closed";
  export type TaskEvent = { seq: number; tree_id: string; task_id?: string; actor: string; kind: TaskEventKind;
    from_state?: TaskState; to_state?: TaskState; note?: string; at: number };
  // Run gains: task_tree?: string
  // Store gains:
  tasks: {
    insertTree(t: TaskTree): void;
    getTree(id: string): TaskTree | undefined;
    listTrees(f: { open?: boolean }): TaskTree[];            // by created_at
    casTree(id: string, where: Partial<TaskTree>, set: Partial<TaskTree>): boolean;
    insert(t: Task): void;
    get(id: string): Task | undefined;
    list(treeId: string): Task[];                             // by parent_id, position
    cas(id: string, where: Partial<Task>, set: Partial<Task>): boolean;  // undefined in where = IS NULL, like casRun
    deps(treeId: string): TaskDep[];
    setDeps(taskId: string, dependsOn: string[]): void;      // replaces the set
    appendEvent(e: Omit<TaskEvent, "seq">): number;          // returns seq
    events(f: { treeIds: string[]; afterSeq: number }): TaskEvent[];  // by seq
    cursor(consumer: string): number;                        // 0 when absent
    setCursor(consumer: string, seq: number): void;
  };
  ```

- [ ] **Step 1: Write the failing tests** in `test/store/task-tables.test.ts`, styled like `test/store/ports.test.ts`:
  - `migration from the previous version keeps existing runs and adds task_tree as NULL`: open a DB migrated to `migrations.length - 1` with `DatabaseSync`, insert a run row, then `openStore` and assert `getRun(id).task_tree === undefined`.
  - `insertTree/getTree/listTrees({open:true}) excludes trees with closed_at`.
  - `insert/get/list orders siblings by position`.
  - `cas with assignee: undefined matches only unassigned tasks` (two `cas` calls, first `true`, second `false`).
  - `setDeps replaces the set; deps(treeId) returns it`.
  - `appendEvent returns increasing seq; events filters by treeIds and afterSeq`.
  - `cursor is 0 until setCursor`.
  - `insertRun/getRun round-trips task_tree`.
- [ ] **Step 2: Run** `node --test test/store/task-tables.test.ts`. Expected: FAIL (`store.tasks` undefined).
- [ ] **Step 3: Implement.** Migration SQL is the spec's "Data model" block verbatim, plus `note_by TEXT` after `note` in `tasks`. In `sqlite.ts`, follow the `ports`/`casRun` patterns for prepared statements and IS NULL handling.
- [ ] **Step 4: Run** `node --test test/store/` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `store: task tree tables and methods`.

### Task 2: Pure tree view

**Files:**
- Create: `src/tasks/view.ts`
- Test: `test/tasks/view.test.ts`

**Interfaces:**
- Consumes: `Task`, `TaskDep`, `TaskTree` from Task 1.
- Produces:
  ```ts
  export type TaskNode = Task & { ready: boolean; blocked_by: string[]; mine?: boolean; children: TaskNode[] };
  export function nest(tasks: Task[], deps: TaskDep[], viewer?: string): TaskNode[];  // mine set only when viewer given
  export function walk(nodes: TaskNode[]): TaskNode[];                 // depth-first by position
  export function wouldCycle(deps: TaskDep[], taskId: string, dependsOn: string[]): boolean;
  export function present(nodes: TaskNode[]): TaskNode[];              // frames worker-written title/body/note
  export function renderChecklist(tree: TaskTree, nodes: TaskNode[], roleOf: (runId: string) => string | undefined): string;
  ```

- [ ] **Step 1: Write the failing tests:**
  - `blocked_by lists deps not done; ready requires open, unassigned, unblocked, no open/in_progress child`, with a fixture of 4 tasks covering each condition.
  - `walk is depth-first by position`.
  - `mine is true for tasks assigned to the viewer and absent without a viewer`.
  - `wouldCycle detects a→b→a and a→b→c→a, allows a diamond`.
  - `present frames title/body when created_by !== "controller" and note when note_by !== "controller"`: assert it contains `untrusted="true"` and `from="r1"`, and that controller text is unchanged.
  - `renderChecklist`: exact string for a tree titled `F12 build`, id `tt_1`, with `t_a` in_progress assigned `r1` (role `dev`), child `t_b` done, and `t_c` open depending on `t_a`:
    ```
    F12 build (tt_1)
    [~] t_a Write schema @r1 (dev)
      [x] t_b Sub
    [ ] t_c Wire CLI (blocked by t_a)
    ```
    A closed tree's header ends ` [closed]`; marks are `[x]` done, `[~]` in_progress, `[!]` failed, `[-]` cancelled, `[ ]` open.
- [ ] **Step 2: Run** `node --test test/tasks/view.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the signatures above. There is no store access in this file.
- [ ] **Step 4: Run** it again. Expected: PASS.
- [ ] **Step 5: Commit** `tasks: pure tree view, readiness and checklist`.

### Task 3: Tree operations, create, add and read

**Files:**
- Create: `src/tasks/tree.ts`
- Test: `test/tasks/tree.test.ts`

**Interfaces:**
- Consumes: Task 1 `Store.tasks`, Task 2 `nest`/`wouldCycle`, `Who` from `src/inbox/inbox.ts`.
- Produces:
  ```ts
  export class TaskError extends Error {}
  export type Item = { key?: string; title: string; body?: string; depends_on?: string[]; children?: Item[] };
  export function createTree(store: Store, i: { title: string; issue_ref?: string; worktree?: string; tasks?: Item[] },
    now: number, runsDir: string): { id: string; keys: Record<string, string> };
  export function addTask(store: Store, who: Who, i: { tree_id: string; parent_id?: string; title: string; body?: string;
    depends_on?: string[]; assign_self?: boolean }, now: number, runsDir: string): { id: string };
  export type TreeView = { tree: { id: string; title: string; issue_ref?: string; closed: boolean }; tasks: TaskNode[] };
  export function readTree(store: Store, who: Who, treeId: string): TreeView;  // worker: own tree only; mine set
  export function listTrees(store: Store, all: boolean): TaskTree[];
  export function treeOf(store: Store, who: Who, treeId?: string): string;  // a worker's run.task_tree, or throws `tasks: no task tree for this run`
  ```

- [ ] **Step 1: Write the failing tests:**
  - `createTree with nested items resolves depends_on keys and returns keys→ids`, and writes one `created` event per task, actor `controller`.
  - `createTree refuses an unknown dep key and a cycle among items` (`tasks: dependency would create a cycle`), writing nothing (`listTrees(store, true)` is empty).
  - `worker addTask under a task it is assigned: open, assigned to it, created_by = run`; with `assign_self:false` it is unassigned.
  - `worker addTask under a task it neither owns nor created → "tasks: task t_… is not yours"`.
  - `worker addTask with depends_on outside its siblings → "tasks: task t_… is not yours"`; across trees → `tasks: dependencies must be in the same tree`.
  - `worker on a run with no task_tree → "tasks: no task tree for this run"`; reading another tree gives the same message.
  - `a body over 16384 bytes is stored at <runsDir>/<id>.body.md with a stub body`.
  - `addTask to a closed tree → "tasks: tree tt_… is closed"`.
- [ ] **Step 2: Run** `node --test test/tasks/tree.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** New tasks get `position = max sibling position + 1`. Factor the inbox's `storeBody` out as an export of `src/inbox/inbox.ts` (`export function storeBody`) and reuse it.
- [ ] **Step 4: Run** it again. Expected: PASS.
- [ ] **Step 5: Commit** `tasks: create, add and read trees`.

### Task 4: Tree operations, update, claim, close and wake events

**Files:**
- Modify: `src/tasks/tree.ts`
- Test: `test/tasks/tree-update.test.ts`, `test/tasks/claim-race.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type TaskPatch = { title?: string; body?: string; state?: TaskState; assignee?: string | null;
    parent_id?: string | null; depends_on?: string[]; note?: string; unassign?: true };
  export function updateTask(store: Store, who: Who, id: string, p: TaskPatch, now: number, runsDir: string): Task;
  export function claimTask(store: Store, who: Who & { kind: "worker" }, id: string | undefined, now: number): Task | { status: "none_ready" };
  export function closeTree(store: Store, treeId: string, now: number): void;
  export const WAKING: (e: TaskEvent) => boolean;  // state→done|failed, released, tree_closed
  export function taskEvents(store: Store, treeIds: string[], consumer: string, advance: boolean): TaskEvent[];
    // events with actor !== "controller" and seq > cursor; advances the cursor to the last returned seq when advance
  ```

- [ ] **Step 1: Write the failing tests** in `tree-update.test.ts`, as one table-driven test `permission table` whose rows are `[who, starting task, patch, expected state | error]` and which covers every row of the spec's worker table plus:
  - worker `open→done` on its own assigned task: allowed;
  - worker `done→open`: `tasks: cannot move t_… from done to open`;
  - worker setting `title`: `tasks: task t_… is not yours`;
  - worker `unassign` on its own `open` task: assignee cleared;
  - controller `done→open`, `cancel`, reassign, move parent, replace deps: allowed;
  - controller `depends_on` creating a cycle: refused.

  Further tests:
  - `marking the last top-level task terminal sets closed_at and writes tree_closed`.
  - `controller reopening a task in a closed tree clears closed_at` (Review Focus 3).
  - `every state change writes a state event with from/to and the note; note-only writes a note event and sets note_by`.
  - `claimTask {} picks the first ready task depth-first; none ready → {status:"none_ready"}`.
  - `claimTask {id} on a blocked task → "tasks: task t_… is not ready"`.
  - `taskEvents excludes controller events, advances only when asked`.

  In `claim-race.test.ts`, spawn two child processes against one DB file that each call `claimTask(store, worker, undefined, now)` on a tree with one ready task. Assert that exactly one returns a task and the other `{status:"none_ready"}` (Review Focus 2). Use `test/helpers/` for the child entry, following `worker-mcp-entry.ts`.
- [ ] **Step 2: Run** `node --test test/tasks/`. Expected: FAIL.
- [ ] **Step 3: Implement.** A claim is `cas(id, {state:"open", assignee: undefined}, {state:"in_progress", assignee: runId})`. When `{}` is given, try ready tasks in `walk` order until one CAS wins. Writes to a closed tree throw, except a controller patch whose `state` is `open`.
- [ ] **Step 4: Run** `node --test test/tasks/`. Expected: PASS.
- [ ] **Step 5: Commit** `tasks: update, claim, close and events`.

### Task 5: One conclusion path that releases tasks

**Files:**
- Create: `src/dispatch/conclude.ts`
- Modify: `src/dispatch/wait.ts:157-165`, `src/dispatch/wait.ts:230-238`, `src/dispatch/launch.ts:231-241`, `src/tasks/tree.ts`
- Test: `test/dispatch/conclude.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // src/tasks/tree.ts
  export function releaseTasks(store: Store, runId: string, status: RunStatus, now: number): void;
  // src/dispatch/conclude.ts
  export function concludeRun(store: Store, runId: string, set: Partial<Run>, now: number): boolean;
    // in one tx: casRun(runId, {concluded_at: undefined}, {concluded_at: now, ...set}); if won,
    // revokeTokens, expireOverdue, releaseTasks(store, runId, <run's status after the CAS>, now). Returns whether it won.
  ```

- [ ] **Step 1: Write the failing tests:**
  - `releaseTasks per status`: for each of `error|timeout|stopped|never_started`, an `in_progress` task becomes `failed`, keeps its assignee, and gets a `released` event (actor `maestro`, note `run <id> ended: <status>`). For `done` it becomes `open` with the assignee cleared and the note `run <id> finished without marking this task`. An `open` self-assigned subtask just loses its assignee.
  - `releaseTasks leaves done/failed/cancelled tasks alone` (Review Focus 1).
  - `concludeRun is idempotent: the second call returns false and writes no events`.
  - `concludeRun revokes tokens`: `resolveToken` throws `inbox: invalid or revoked token`.
- [ ] **Step 2: Run** `node --test test/dispatch/conclude.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then replace the three inline casRun + revokeTokens + expireOverdue sequences with `concludeRun`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS, including the existing `test/dispatch/` and `test/inbox/` suites.
- [ ] **Step 5: Commit** `dispatch: one conclusion path; release a run's tasks`.

### Task 6: Dispatch binding, token scope, preamble and resume re-bind

**Files:**
- Modify: `src/inbox/tokens.ts` (`mintToken` gains `extraScopes: string[] = []`)
- Modify: `src/dispatch/launch.ts` (`DispatchOpts.task?: string`; binding inside the insert tx; `buildAttempt` passes `task`)
- Modify: `src/dispatch/resume.ts` (copy `task_tree`; rebind in the insert tx)
- Modify: `src/runtimes/runtime.ts` (`CommandSpec.task?: { id: string }`), `src/runtimes/claude.ts`, `codex.ts`, `opencode.ts`
- Modify: `src/inbox/framing.ts` (add `taskPreamble(id: string): string`)
- Modify: `src/tasks/tree.ts`
- Test: `test/dispatch/task-binding.test.ts`, extend `test/runtimes/*` adapter tests

**Interfaces:**
- Produces:
  ```ts
  export function bindTask(store: Store, taskId: string, runId: string, now: number): { tree_id: string; task: Task };
    // refuses unless open + unassigned: "tasks: task t_… is not ready"; sets in_progress, assignee; 'claimed' event, actor controller
  export function rebindTasks(store: Store, parentId: string, childId: string, now: number): string[];  // re-bound ids
  export function taskPreamble(id: string): string;  // the spec's preamble text with <id> substituted
  ```

- [ ] **Step 1: Write the failing tests:**
  - `dispatch --task binds before launch`: using `makeProject` and `inertMux`, check `run.task_tree`, the task is `in_progress` and assigned to the run, the token scopes include `tasks:<tree>`, and the brief starts with the framed task title and body.
  - `dispatch --task on an assigned task is refused and no run is inserted`.
  - `resume re-binds untouched released tasks to the child; a task the controller touched after release is left alone; the old token is revoked and the child token has the tree scope` (Review Focus 4).
  - Adapter tests:
    - with `spec.task`, Claude's argv includes `--allowedTools` with `mcp__maestro__tasks`, `mcp__maestro__claim`, `mcp__maestro__update_task` and `mcp__maestro__add_task`, after the three inbox tools;
    - each adapter's prompt ends with `taskPreamble(id)` after `ROLE_PREAMBLE`;
    - without `spec.task`, argv and prompt are unchanged.
- [ ] **Step 2: Run** `node --test test/dispatch/task-binding.test.ts test/runtimes/`. Expected: FAIL.
- [ ] **Step 3: Implement.** The binding happens in the same `store.tx` as `insertRun`, with `run.task_tree` set on the run object before `buildAttempt` mints the token. `mintToken` is passed `run.task_tree ? [\`tasks:${run.task_tree}\`] : []`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `dispatch: bind tasks, scope tokens, re-bind on resume`.

### Task 7: Worker MCP task tools

**Files:**
- Modify: `src/mcp/worker.ts`
- Test: `test/mcp/worker-tasks.test.ts`

**Interfaces:**
- Consumes: `readTree`, `claimTask`, `updateTask`, `addTask`, `present`, `TaskError`.
- Produces: tools `tasks`, `claim`, `update_task` and `add_task`, with the inputs and returns in the spec's worker table. Each first requires a token scope starting `tasks:`, otherwise it fails with `tasks: no task tree for this run`. `TaskError` becomes a tool error, like `InboxError` in `guarded`. Descriptions start with `FRAMING_PREAMBLE`.

- [ ] **Step 1: Write the failing tests** over stdio, following `test/mcp/worker.test.ts`, with a token minted with the tree scope:
  - `tasks` returns nested tasks with `ready`, `blocked_by` and `mine`, with worker-written titles framed;
  - `claim {}`, then `update_task done`, then `tasks` shows it done;
  - `add_task` under its own task;
  - each refusal: no scope, not yours, not ready, illegal transition, revoked token.
- [ ] **Step 2: Run** `node --test test/mcp/worker-tasks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it again. Expected: PASS.
- [ ] **Step 5: Commit** `mcp: worker task tools`.

### Task 8: Controller MCP tools, `wait` and `status`

**Files:**
- Modify: `src/mcp/tools.ts`, `src/dispatch/wait.ts`, `src/dispatch/status.ts`
- Test: `test/mcp/server-tasks.test.ts`, `test/dispatch/wait-tasks.test.ts`

**Interfaces:**
- Produces:
  - Tools `task_tree_create`, `task_add`, `task_update`, `task_tree`, `task_trees` and `task_tree_close`, with the inputs in the spec. `dispatch` gains `task`.
  - `WaitResult` gains `tasks: TaskEvent[]`, with each `note` framed.
  - `StatusRow` gains `task?: { id: string; state: TaskState }`, the task the run is or was assigned.

- [ ] **Step 1: Write the failing tests:**
  - `wait` returns early when a worker marks a task done, with `tasks` holding that event. The cursor then advances, so the next `wait` doesn't repeat it.
  - A worker `claimed` event alone doesn't wake `wait`, but rides along on the next return.
  - `wait` on runs with no tree returns `tasks: []`, with exit codes unchanged (Review Focus 5).
  - Each controller tool happy path, plus one `TaskError` surfaced as a tool error.
  - `status` shows the bound task.
- [ ] **Step 2: Run** `node --test test/mcp/server-tasks.test.ts test/dispatch/wait-tasks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** In the `wait` loop, the break condition gains `taskEvents(store, trees, "controller", false).some(WAKING)`. The return then calls `taskEvents(..., true)`. `trees` is the distinct `task_tree` of the waited runs.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `mcp, wait: controller task tools and task events`.

### Task 9: CLI parity and exit 5

**Files:**
- Modify: `src/cli/main.ts`
- Test: `test/cli/task.test.ts`

**Interfaces:**
- Produces:
  - The spec's CLI table: `maestro task tree new|list|show|close` and `maestro task add|update`, plus `dispatch --task`.
  - `const TASKS = 5`: `wait` returns it when `questions` is empty and `tasks.some(WAKING)`; questions still win with 4.

- [ ] **Step 1: Write the failing tests:**
  - `task tree new --file plan.json` creates a tree, and `task tree show` prints the checklist from Task 2.
  - Each command's `--json` output equals the matching MCP tool's `structuredContent`.
  - A `TaskError` exits 2 with `maestro: tasks: …` on stderr.
  - `wait` exits 5 on a done event and 4 when a question is also open.
- [ ] **Step 2: Run** `node --test test/cli/task.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, following the `answer` case's `InboxError` handling.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `cli: task commands and wait exit 5`.

### Task 10: End to end with a fake worker, and the live probe

**Files:**
- Modify: `test/helpers/fake-mcp-worker.ts` (an option `tasks: true`: it calls `tasks`, then `add_task` twice under its bound task, then `update_task` each to `done`, then its own task to `done`, and exits 0)
- Create: `test/tasks/e2e.test.ts`
- Create: `docs/research/2026-10-20-task-tree-verification.md` (the controller fills it in)

- [ ] **Step 1: Write the failing test** `end to end: a fake worker splits and checks off its task`:
  1. `task tree new` with two top-level tasks;
  2. `dispatch --task <first>` with the fake installed as `claude`;
  3. `wait` exits 5 and its `tasks` include three `done` state events;
  4. `task tree show` prints the first task and both subtasks `[x]`, and the second `[ ]`;
  5. marking the second done through `task update` gives a header that ends `[closed]`.
- [ ] **Step 2: Run** `node --test test/tasks/e2e.test.ts`. Expected: FAIL until the fake supports `tasks`; then PASS.
- [ ] **Step 3: Commit** `tasks: end-to-end test with a fake worker`.
- [ ] **Step 4: Live probe (controller, not a dev run).**
  1. Create a two-task tree in a scratch worktree.
  2. Dispatch the cheapest `explorer`-tier worker with `--task` and the brief "Call `tasks`, then mark your task done with note 'probe'."
  3. Record in the research doc: the `wait` output and exit code, the `task tree show` output, and the runtime and tier used.
  4. Commit it as `docs: task tree live probe`.
