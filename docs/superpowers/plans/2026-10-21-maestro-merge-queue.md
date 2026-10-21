# Maestro Merge Queue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Controllers enqueue green PRs. A singleton merge-queue Claude session integrates `main`, tests, gets a reviewer approval and merges each PR in FIFO order through `pr_merge`, and mirrors queue state as PR labels.

**Architecture:** `src/queue/` holds the deterministic parts: the store-backed state machine, the label mirror, the singleton session lock and starting the session, and the tool operations. MCP tools and a `maestro queue` CLI expose them. The judgment loop (integrate, trivial conflicts, test, review, merge, bounce) lives in an agent prompt and a skill run by an interactive Claude session that uses the existing `dispatch`, `wait`, `pr_watch` and `pr_merge` tools with `cwd` set to the owner's worktree.

**Tech Stack:** Node >=24.16, erasable TypeScript (ESM), `node:sqlite` store, zod, `@modelcontextprotocol/server`, `node:test`.

**Spec:** `docs/superpowers/specs/2026-10-21-maestro-merge-queue-design.md`

## Global Constraints

- Erasable TS only: no `enum`, `namespace` or parameter properties. Relative imports end in `.ts`.
- No new dependencies. Only `src/config/` and `src/runner/` read `process.env`.
- Migrations are append-only `{ id, sql }`. The new id is `2026-10-21-merge-queue`, appended after `2026-10-21-attempts-tree`.
- Tests never call real `gh`, model CLIs or a mux. Use `test/helpers/fake-gh.ts`, `fakeClock` and fake or `countingMux` muxes.
- Work test first. Agents run the full suite with `npm run test:quiet` and target single files while iterating (`node --test test/queue/queue.test.ts`).
- Label names, verbatim: `merge-queue` and `merge-queue:on-deck`.
- States, verbatim: `queued | integrating | testing | reviewing | merging | merged | bounced | failed | dequeued`. Active means `integrating | testing | reviewing | merging`. Terminal means `merged | failed | dequeued`.
- Stale-lock heartbeat window under the `none` mux: 15 minutes.
- The queue never bypasses `pr_merge`. It has no merge path of its own.

## Review Focus

1. **Enqueue twice for the same PR while queued.** Expect it to be idempotent: the same entry and position, not a second row and not an error. (Task 4)
2. **Re-enqueue after a bounce.** Expect the original `enqueued_at` to be kept, so the entry sorts ahead of entries enqueued after it. (Task 2)
3. **`merge_queue_next` while an entry is already active**, for example after a session restart. Expect no second claim. A fresh session first resets mid-state entries to `queued`. (Tasks 2 and 4)
4. **A GitHub label call fails** (no permission, label missing). Expect the queue transition to still commit and the result to carry a `warnings` entry. (Task 3)
5. **The lock workspace is gone, or `alive` throws `MuxUnavailable`.** Gone means start a new session. Throws means fall back to the heartbeat window rather than spawning a duplicate. (Task 4)

---

### Task 1: Store table, accessor and migration

**Files:**
- Modify: `src/store/migrations.ts` (append one entry)
- Modify: `src/store/store.ts` (types and the `Store.mergeQueue` accessor)
- Modify: `src/store/sqlite.ts` (implementation)
- Test: `test/store/merge-queue-tables.test.ts` (new), `test/store/migrations.test.ts`

**Interfaces:**
- Produces, in `src/store/store.ts`:
  ```ts
  export type QueueState = "queued" | "integrating" | "testing" | "reviewing" | "merging" | "merged" | "bounced" | "failed" | "dequeued";
  export type QueueEntry = { id: number; pr: number; branch: string; worktree: string; report_to: string; enqueued_at: number; state: QueueState; tested_tree?: string; reason?: string; updated_at: number };
  export type QueueLock = { session?: string; workspace?: string; heartbeat_at: number };
  // Store.mergeQueue:
  mergeQueue: {
    insert(e: Omit<QueueEntry, "id">): QueueEntry;
    get(id: number): QueueEntry | undefined;
    open(pr: number): QueueEntry | undefined;          // the non-terminal entry for pr, if any
    list(f: { all?: boolean }): QueueEntry[];           // ORDER BY enqueued_at, id; non-terminal only unless all
    cas(id: number, where: Partial<QueueEntry>, set: Partial<QueueEntry>): boolean;
    lock(): QueueLock | undefined;
    setLock(l: QueueLock): void;
    clearLock(): void;
  };
  ```
- Migration SQL as in the spec, except that `merge_queue_lock.session` is nullable (`session TEXT`), because the session's name is only known once it claims. `workspace` stores the JSON mux ref.

- [ ] **Step 1: Write failing tests** in `test/store/merge-queue-tables.test.ts`, using `openStore(":memory:")` or a temp path the way `inbox-tables.test.ts` does:
  - `insert then open returns the entry`
  - `a second non-terminal entry for the same pr throws` (unique partial index)
  - `a terminal entry does not block a new one for the same pr`
  - `list orders by enqueued_at then id and hides terminal unless all`
  - `cas honours where and leaves the row unchanged on mismatch`
  - `setLock, lock and clearLock round-trip, including a null session`
- [ ] **Step 2: Run** `node --test test/store/merge-queue-tables.test.ts`. Expected: FAIL (`mergeQueue` undefined).
- [ ] **Step 3: Implement.** Append the migration and add the types and accessor, following the patterns of `muxState` and `tasks`. `setLock` upserts row `id = 1`.
- [ ] **Step 4: Update `test/store/migrations.test.ts`.** Any test that expects the full id list must now include `2026-10-21-merge-queue`. Legacy-bootstrap tests seed only `migrations.slice(0, LEGACY_ORDER.length)` and expect every id after migrating; feat/inbox-nudge commit 4e0f436 makes the same fix, so keep whichever lands first. Run `node --test test/store/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(queue): merge_queue store tables and accessor`.

### Task 2: Queue state machine

**Files:**
- Create: `src/queue/queue.ts`
- Test: `test/queue/queue.test.ts`

**Interfaces:**
- Consumes: `Store.mergeQueue` and the `QueueEntry`/`QueueState` types (Task 1).
- Produces:
  ```ts
  export class QueueError extends Error { code: "no_entry" | "illegal_transition" | "merging" }
  export const ACTIVE: readonly QueueState[]; export const TERMINAL: readonly QueueState[];
  export function enqueueEntry(store: Store, now: number, e: { pr: number; branch: string; worktree: string; report_to: string }): { entry: QueueEntry; created: boolean; position: number };
  export function claimNext(store: Store, now: number): QueueEntry | null;
  export function transition(store: Store, now: number, pr: number, to: QueueState, o?: { tested_tree?: string; reason?: string }): QueueEntry;
  export function dequeueEntry(store: Store, now: number, pr: number): QueueEntry;
  export function resetActive(store: Store, now: number): QueueEntry[];   // active → queued, original enqueued_at kept
  export function position(store: Store, pr: number): number;            // 1-based among non-terminal, non-bounced
  ```
- Legal transitions: `queued→integrating` (claimNext only); `integrating→testing|reviewing|bounced|failed`; `testing→reviewing|bounced|failed`; `reviewing→merging|bounced|failed`; `merging→merged|bounced|failed`; `bounced→queued` (via enqueueEntry); any non-terminal state except `merging` → `dequeued`. `integrating→reviewing` is the already-up-to-date skip.

- [ ] **Step 1: Write failing tests:**
  - `enqueue creates a queued entry at position 1`
  - `enqueue of a queued pr is idempotent` (`created: false`, same id)
  - `re-enqueue of a bounced pr keeps enqueued_at and sorts before later entries`
  - `re-enqueue updates report_to and worktree` (the owner may have restarted)
  - `claimNext returns the oldest queued entry as integrating`
  - `claimNext returns null while another entry is active`
  - `transition rejects an illegal move with code illegal_transition` (e.g. `queued→merged`)
  - `transition records tested_tree and reason`
  - `dequeue refuses while merging with code merging`
  - `resetActive returns active entries to queued with their position kept`
- [ ] **Step 2: Run** `node --test test/queue/queue.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/queue/queue.ts`. Each mutator runs inside `store.tx` and uses `mergeQueue.cas` keyed on the current state.
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(queue): FIFO state machine`.

### Task 3: PR label client and label mirror

**Files:**
- Modify: `src/pr/github-pr.ts` (three methods)
- Modify: `test/helpers/fake-gh.ts` (label endpoints)
- Create: `src/queue/labels.ts`
- Test: `test/pr/github-pr.test.ts`, `test/queue/labels.test.ts`

**Interfaces:**
- Produces on `prClient(...)`:
  ```ts
  ensureLabel(name: string, color: string, description: string): Promise<void>; // POST repos/{repo}/labels; a 422 "already_exists" is success
  addLabels(n: number, names: string[]): Promise<void>;                          // POST repos/{repo}/issues/{n}/labels
  removeLabel(n: number, name: string): Promise<void>;                           // DELETE …/issues/{n}/labels/{name}; 404 is success
  labels(n: number): Promise<string[]>;                                          // GET …/issues/{n}/labels
  ```
- Produces in `src/queue/labels.ts`:
  ```ts
  export const QUEUED = "merge-queue"; export const ON_DECK = "merge-queue:on-deck";
  export type LabelClient = Pick<ReturnType<typeof prClient>, "ensureLabel" | "addLabels" | "removeLabel" | "labels">;
  export async function mirror(client: LabelClient, pr: number, state: QueueState): Promise<string[]>;      // returns warnings
  export async function reconcile(client: LabelClient, entries: QueueEntry[], labelled: number[]): Promise<string[]>;
  ```
- Mirror table (from the spec): `queued` adds `merge-queue`. `integrating` adds `merge-queue:on-deck`. `testing`, `reviewing` and `merging` make no change. `merged` removes on-deck. `bounced`, `failed` and `dequeued` remove both. Before the first add, ensure both labels exist with colors `0e8a16` (`merge-queue`) and `fbca04` (`merge-queue:on-deck`). Every gh error becomes a warning string of the form `label <name> on #<pr>: <first line>`. It never throws.
- `reconcile`: the caller passes the PR numbers that currently carry `merge-queue` (from `gh` search, done in Task 5's operation). Remove both labels from labelled PRs with no non-terminal entry, and mirror each non-terminal entry's state.

- [ ] **Step 1: Write failing tests.** In `test/pr/github-pr.test.ts`: `addLabels and removeLabel round-trip through labels` and `ensureLabel tolerates an existing label`. In `test/queue/labels.test.ts`, using a recording fake `LabelClient`:
  - `queued adds merge-queue`
  - `integrating adds on-deck`
  - `merged removes only on-deck`
  - `bounced removes both`
  - `a throwing client yields warnings, not an error`
  - `reconcile strips labels from a PR with no open entry`
- [ ] **Step 2: Run** `node --test test/pr/github-pr.test.ts test/queue/labels.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the label endpoints in `fake-gh.ts` (per-pull `labels: string[]` in state; repo label set), the client methods and `labels.ts`.
- [ ] **Step 4: Run** the tests again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(queue): PR label mirror`.

### Task 4: Singleton session lock and start

**Files:**
- Create: `src/queue/session.ts`
- Create: `agents/merge-queue.md` (a minimal stub here; Task 6 writes the full prompt)
- Test: `test/queue/session.test.ts`

**Interfaces:**
- Consumes: `Store.mergeQueue.lock/setLock` (Task 1), `resetActive` (Task 2), `Multiplexer` (`openWorktree`, `startController`, `alive`), `ctx.cfg.mainCheckout`.
- Produces:
  ```ts
  export const STALE_MS = 15 * 60_000;
  export async function queueAlive(ctx: Ctx): Promise<boolean>;
  export async function ensureQueueSession(ctx: Ctx): Promise<{ status: "running"; session?: string } | { status: "started" } | { status: "manual"; command: string }>;
  export function heartbeat(ctx: Ctx, session?: string): void;  // updates heartbeat_at; sets session when given
  export function queuePrompt(): string;                         // reads agents/merge-queue.md relative to the package root
  ```
- `queueAlive`: no lock → false. A lock with a workspace and a mux that returns `alive(ref)` → that value. If `alive` throws `MuxUnavailable`, or there is no workspace → `now - heartbeat_at < STALE_MS`.
- `ensureQueueSession`: if alive → `running` with `lock.session`. Otherwise, inside one `store.tx` re-check, then `setLock({ heartbeat_at: now })` (claims the singleton before starting, so two concurrent enqueues cannot both start) and `resetActive`. Then `mux.openWorktree({ path: mainCheckout, label: "merge-queue", mainCheckout })` and `mux.startController(ref, { cwd: mainCheckout, argv: ["claude", queuePrompt()], env: {} })`, then store the workspace in the lock. When the mux lacks either method or throws, return `manual` with a `cd <main> && claude "$(cat <promptFile>)"` command written the way `startWork` does.

- [ ] **Step 1: Write failing tests**, with `fakeClock` and a fake mux recording calls:
  - `no lock starts a session and writes the lock`
  - `an alive workspace returns running with the session name`
  - `a dead workspace starts a new session and resets active entries`
  - `MuxUnavailable falls back to the heartbeat: fresh is running, stale (>15 min) starts`
  - `a mux without startController returns a manual command`
  - `two ensureQueueSession calls in a row start once`
  - `heartbeat records the session name`
- [ ] **Step 2: Run** `node --test test/queue/session.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `session.ts` and the stub `agents/merge-queue.md` (title plus "see the maestro:merge-queue skill").
- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(queue): singleton queue session`.

### Task 5: Operations, MCP tools and CLI

**Files:**
- Create: `src/queue/ops.ts`
- Modify: `src/mcp/tools.ts` (register five tools after `pr_merge`)
- Modify: `src/cli/main.ts` (a `queue` command)
- Test: `test/queue/ops.test.ts`, `test/mcp/server.test.ts` (tool list), `test/cli/queue.test.ts`

**Interfaces:**
- Consumes: Tasks 2–4, `readPr`/`worktreeOf` from `src/pr/state.ts`, `prClient` and `resolveRepo`.
- Produces in `src/queue/ops.ts` (each takes `ctx: Ctx` and an optional `bin` for fake gh):
  ```ts
  export async function queueEnqueue(ctx, o: { cwd: string; reportTo: string; bin?: string }): Promise<{ entry: QueueEntry; position: number; created: boolean; queue: Awaited<ReturnType<typeof ensureQueueSession>>; notify?: string; warnings: string[] }>;
  export function queueStatus(ctx): { entries: QueueEntry[]; lock: QueueLock | null };
  export async function queueDequeue(ctx, o: { pr?: number; cwd: string; bin?: string }): Promise<{ entry: QueueEntry; warnings: string[] }>;
  export async function queueNext(ctx, o: { session: string; bin?: string }): Promise<{ entry: QueueEntry | null; reconciled?: string[]; warnings: string[] }>;
  export async function queueUpdate(ctx, o: { pr: number; state: QueueState; tested_tree?: string; reason?: string; session?: string; bin?: string }): Promise<{ entry: QueueEntry; warnings: string[] }>;
  ```
- `queueEnqueue` throws `UsageError("no PR for this worktree; run pr_create first")` when `readPr` is empty. `report_to` gets the same validation as `startWork`'s `reportTo`. `notify` is `lock.session` when the queue was already running: the caller must `SendMessage` it.
- `queueNext`, the first time it is called by a new `session` (lock session unset or different): heartbeat with the session, then `reconcile` against PRs labelled `merge-queue` (`gh` search `is:pr is:open label:merge-queue`, via a `labelledPrs()` client method added here), then `claimNext`.
- `QueueError` maps to `UsageError` with its message.
- MCP tool names and inputs, verbatim: `merge_queue_enqueue {report_to, cwd?}`, `merge_queue_status {}`, `merge_queue_dequeue {pr?, cwd?}`, `merge_queue_next {session}`, `merge_queue_update {pr, state, tested_tree?, reason?, session?}`. Descriptions are one sentence each, from the spec's tool table.
- CLI: `maestro queue enqueue --report-to S | status [--json] | dequeue [--pr N] | next --session S | update --pr N --state S [--tested-tree T] [--reason R]`.

- [ ] **Step 1: Write failing tests** in `test/queue/ops.test.ts`, using `makeProject`, a `writePr` seed and fake gh:
  - `enqueue without a PR is a usage error`
  - `enqueue adds the merge-queue label and starts the session`
  - `enqueue while running returns notify with the session name`
  - `next from a new session reconciles stale labels then claims`
  - `update merged removes on-deck and keeps merge-queue`
  - `dequeue of the cwd's PR removes both labels`
  - `a label failure is a warning and the state still changes`
  Also add `test/mcp/server.test.ts`: `tools list includes the five merge_queue tools`, and `test/cli/queue.test.ts`: `queue status --json prints entries in order`.
- [ ] **Step 2: Run** `node --test test/queue/ops.test.ts test/cli/queue.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `ops.ts`, the tool registrations (following `pr_merge`'s `guarded` pattern) and the CLI case (following `case "pr"`).
- [ ] **Step 4: Run** `node --test test/queue/ test/mcp/server.test.ts test/cli/queue.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(queue): merge_queue MCP tools and maestro queue CLI`.

### Task 6: Queue agent prompt and skill

**Files:**
- Modify: `agents/merge-queue.md` (full prompt)
- Create: `plugin/skills/merge-queue/SKILL.md`
- Test: `test/skills/merge-queue.test.ts`, and `test/skills.test.ts` if it enumerates skills

**Interfaces:**
- Consumes: the tool names from Task 5, and the loop, trivial-conflict list and bounce wording from the spec's "Agent prompt and skill" section, copied verbatim where the spec fixes them.
- The prompt tells the session to:
  1. Learn its own name from `ListAgents` ("This session is …") and pass it as `session` to `merge_queue_next`.
  2. Load the `maestro:merge-queue` skill.
  3. Loop `merge_queue_next` until it returns null, then idle until a message arrives.
  4. Never edit app logic, never merge except through `pr_merge`, and act in owner worktrees only through `git -C`, the `cwd` argument and dispatched runs.
- The skill frontmatter `description` reads: "Use when running the merge-queue session: integrating, testing, reviewing and merging queued PRs in order through pr_merge." Its body is the 8-step per-entry loop from the spec, with tests before the push, the trivial-conflict definition, the bounce procedure, and a final line rule like `pr-merge`'s.

- [ ] **Step 1: Write failing tests** asserting the skill and prompt text:
  - `skill integrates with git merge origin/main, not rebase` (contains `git -C` and `merge origin/main`; does not contain `rebase` or `--force`)
  - `skill tests before pushing` (index of `test_command` < index of `push`)
  - `skill merges only through pr_merge with cwd`
  - `skill lists the trivial conflict classes and says to bounce when unsure`
  - `prompt names merge_queue_next with session`
- [ ] **Step 2: Run** `node --test test/skills/merge-queue.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write** the prompt and the skill.
- [ ] **Step 4: Run** `node --test test/skills/merge-queue.test.ts test/skills.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(queue): merge-queue session prompt and skill`.

### Task 7: Wire controllers to the queue, plus docs

**Files:**
- Modify: `src/worktree/coordination.ts` ("When you finish")
- Modify: `plugin/skills/pr-merge/SKILL.md`, `plugin/skills/pull-request/SKILL.md`
- Modify: `docs/` (the PR-merge user doc that PR #13 added; add a "Merge queue" section)
- Test: `test/worktree/coordination.test.ts`, the existing skill tests for pr-merge and pull-request

**Interfaces:**
- Consumes: the tool names from Task 5.
- New "When you finish" lines replace the single "Then merge with the maestro:pr-merge skill" sentence. The gist (exact copy is up to the implementer, matching the file's terse style):
  - When green, call `merge_queue_enqueue {report_to: <your ListAgents name>}`. If it returns `notify`, `SendMessage` that session one line naming your PR. Then stay idle; do not commit or push until the queue messages you.
  - On `bounced`: fix the reason given, have the fix reviewed, then call `merge_queue_enqueue` again (you keep your place).
  - On `merged`: continue with the existing "Once merged…" notification using the queue's `merge_sha`.
  - Keep the existing refusal, closed-PR and teardown lines.
- pr-merge skill: add a "Prefer the queue" paragraph saying that when `merge_queue_status` shows other entries, or the branch lacks `origin/main`, you enqueue instead of calling `pr_merge` directly. pull-request skill: the post-green step points to the queue.

- [ ] **Step 1: Write failing tests:** `coordination section enqueues instead of merging directly` (contains `merge_queue_enqueue` and `bounced`, and still contains `remove_worktree` as the last action), plus skill text assertions for both skills mentioning `merge_queue_enqueue`.
- [ ] **Step 2: Run** `node --test test/worktree/coordination.test.ts test/skills.test.ts`. Expected: FAIL.
- [ ] **Step 3: Edit** `coordination.ts` and the two skills. Dispatch `tech-writer` for the `docs/` section.
- [ ] **Step 4: Run** the full suite once via a `qa` run: `npm run test:quiet`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(queue): controllers enqueue instead of merging main by hand`.
