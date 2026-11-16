# Structured qa verdict
**Status:** Approved
**Feature:** F1 Structured qa verdict (#240)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@c28f3684c1b3bd3f345004511d57520be7de5d60
**User-visible:** no — no screen, status field, label, or skill text changes. The optional `qa` object on `merge_queue_update` is an agent-tool input and does not count as user-visible.

Verified in this checkout: `classifyQa`, `QaClass`, `ClassifiedQa`, `QaInput`, and `InconclusiveReason` live in `src/queue/boundaries.ts:6-41`. `classifyQa` reads `tests_run`, `failures`, `failure_names`, and `error`. It does not read `class`, `prose`, or `result`. `QueueEntry` (`src/store/store.ts:123`) has no class field. `Store.mergeQueue` (`src/store/store.ts:275-289`) is entry and lock access only. `Store.tx` joins a nested call to the outer `BEGIN IMMEDIATE` (`src/store/store.ts:204-205`). SQLite implements that surface in `src/store/sqlite.ts:714-751` and has no batch statement. F10's migration id `2026-11-13-merge-queue-batches` (`src/store/migrations.ts:521-553`) already created `merge_queue_batches` and `merge_queue_batch_members`, including nullable `qa_class` constrained to `green`, `real_red`, and `inconclusive`, plus `tested_tree`, `qa_run_id`, and `inconclusive_retries INTEGER NOT NULL DEFAULT 0` (`src/store/migrations.ts:528-531`). `LEGAL_TRANSITIONS` (`src/queue/queue.ts:15-25`) allows `bounced` and `failed` from `integrating`, `testing`, `reviewing`, and `merging`, and `transition` (`src/queue/queue.ts:74-96`) requires a non-empty reason for those two targets. `queueUpdate` (`src/queue/ops.ts:94-117`) is the only writer the drain uses. Both MCP registrations call it: the queue worker (`src/mcp/worker.ts:445-457`) and the controller server (`src/mcp/tools.ts:298-303`). Neither schema has a `qa` field, and both require `state`. `maestro queue update` (`src/cli/main.ts:801-807`) also calls `queueUpdate` and requires `--pr` and `--state`. The parser already accepts `--session` (`src/cli/args.ts:127-131`), and `next` forwards it, but `update` does not, so `requireRun` (`src/queue/ops.ts:14-19`) rejects every CLI update. `BATCH_ENABLED` is `false` (`src/queue/window.ts:2`). `claimNext` does not insert a batch. The live drain is `plugin/skills/merge-queue/SKILL.md`: it dispatches `qa`, reads the report as prose, and calls `merge_queue_update` with a state. Nothing there parses or stores a class. F13's `createFakeDrain` / `scriptQa` (`test/helpers/fake-drain.ts:14`, `test/helpers/fake-drain.ts:48`) already runs `classifyQa` and returns the classified object on the qa report. Queue tests live in `test/queue/{queue,ops,driver,session,window,fakes}.test.ts`. Choices below that are not already in the code are decisions.

## Decisions

### Classify at the tool boundary and apply the class in `src/queue/verdict.ts`

`recordQaVerdict(store, target, qa, now, fields)` is the pure application of an already classified result. `qa` is a `ClassifiedQa`. The function does not call `classifyQa`, does not read prose, and does not inspect `class` as an override. `now` is the single clock reading the caller already took (`ctx.now()` on the ops path). The module does not call `Date.now()`.

Untrusted input is classified once, at the edge that received it. `queueUpdate`, the CLI, and both MCP registrations accept the raw object and pass it to `classifyQa`. The classified value is what `recordQaVerdict` sees. A second pass of a `ClassifiedQa` through `classifyQa` is not allowed: an inconclusive value carries `reason` and no `error` or totals, and `classifyQa` would report `missing_totals`.

`realRedReason(qa)` returns `real_red: <failures> failure: <names>` when `failures` is 1, and `real_red: <failures> failures: <names>` otherwise, with `failure_names` joined by `", "` in classified order. That string is the solo `bounced` reason. The solo `failed` reason is the `InconclusiveReason` token itself: `missing_totals`, `invalid_totals`, `name_count`, `dispatch`, `lease`, `sandbox`, or `timeout`.

Rejected: a second classifier in `verdict.ts`, or scanning the qa report string for "passed" or "failed". Also rejected: a `clock: () => number` argument that can disagree with the `now` already used for the entry compare-and-swap.

### Add three batch accessors, and no new migration

F10 already stored the class. This feature appends nothing to `src/store/migrations.ts`, adds no column, and does not edit that migration's id or SQL. `QueueEntry` gains no class field. The class, the tested tree, and the qa run id live on the batch row.

`store.ts` imports `type { QaClass }` from `src/queue/boundaries.ts`. That is a type-only import. The store does not import `classifyQa` and does not restate the totals rules. `boundaries.ts` does not import the store, so the type import does not cycle.

On `Store.mergeQueue`, add one nested object, `batches`, with three methods. Names match the row columns.

- `open({ base_tree, entry_ids, at, stack_worktree? })` inserts one `open` batch and one member row per id, in array order, at position `0 .. n-1`. `base_tree` is a non-empty opaque string. `entry_ids` is non-empty. `claimed_at` and `updated_at` are `at`. `inconclusive_retries` stays the column default `0`. `qa_class`, `tested_tree`, `qa_run_id`, `resolve_cursor`, `closed_at`, `duration_ms`, `expected_tree`, `review_run_id`, and `removed_at` stay null. Optional `stack_worktree` is stored when the caller passes it; the lazy path does not pass it. `open` throws when any id already has an active membership in an open batch. It is not get-or-create.
- `readOpen({ id } | { entry_id })` returns that open batch plus members whose `removed_at` is null, ordered by `position` ascending, or `undefined`. `entry_id` matches an active member of an `open` batch. A closed batch and a removed member are absent.
- `recordQa(id, { qa_class, tested_tree?, qa_run_id?, updated_at, inconclusive_retries? })` compare-and-sets only those columns, and only while `state = 'open'`. The SQLite allow-list is `qa_class`, `tested_tree`, `qa_run_id`, `updated_at`, and `inconclusive_retries`. It cannot write the cursor, closure, duration, or any member column. It returns false when the row is missing, closed, or the predicate does not match. The first write predicates `qa_class IS NULL` and leaves `inconclusive_retries` at 0. The inconclusive-retry write predicates the stored class `inconclusive`, the stored `qa_run_id`, and the stored retry count, then sets the new class, the new run id, the provided tree, `updated_at`, and that count plus one.

`recordQaVerdict` is the only F1 caller. It calls `readOpen` and, only when that is `undefined` for the target entry, `open` with that one entry id. A retry finds the row and does not call `open` again. F3 (#242) records durable membership by calling this same `open` with the FIFO ids and the real base tree, then extends the object with writers for expected trees, `removed_at`, the resolve cursor, closure, and duration. It should not replace these three methods.

Rejected: a new migration, a `qa_class` column on `merge_queue`, or a unique index added now to enforce one open membership. The schema is already shipped. Uniqueness of an active membership is the `open` check inside `store.tx`. Also rejected: making `open` itself get-or-create, which would hide a second claim, and folding batch SQL into `mergeQueue.insert`.

### Treat one active member as solo, and open that row lazily

Solo is a property of the batch this function is writing: `readOpen(...).members.length === 1` after get-or-open. It is not the `merge-queue:solo` label, not `computeWindow`, and not `BATCH_ENABLED`. This feature does not import `src/queue/window.ts`.

On the live path today the window stays 1 because `BATCH_ENABLED` is false and `queueNext` still calls `claimNext` once. `claimNext` still creates no batch. The solo batch row is created when a verdict is recorded for an entry that has no active membership in an open batch: `recordQaVerdict` inserts one open batch, `base_tree` from the caller, and one member at position `0`. A retry of that verdict reads the same row. The inserted id is the batch id. Two concurrent records serialize on `BEGIN IMMEDIATE`; the second sees the first row and does not insert.

`base_tree` is required to create that row. A missing or blank `base_tree` throws before the insert. When a row already exists, a provided `base_tree` must equal the stored value; a different string throws and leaves the row alone. The string is opaque here. This module does not run git and does not copy `tested_tree` into `base_tree`.

The target is `{ entry: QueueEntry; baseTree?: string }` or `{ batchId: number }`. The entry form re-reads the row by id inside the transaction and uses that current state for the compare-and-swap. The `batchId` form requires an open batch and does not create one. `queueUpdate` uses the entry form after `mergeQueue.open(pr)`. A PR with no open entry throws `no_entry` and writes no batch.

Rejected: creating the batch inside `claimNext` in this feature. Membership at claim time is F3. Also rejected: using the solo label, or storing the tested tree as the batch base.

### Apply the entry effect from the active member count

The class write and the entry effect commit in one `store.tx`. A thrown error rolls back a batch this call just inserted and rolls back a class this call just wrote.

F10 has one `qa_class`, one `qa_run_id`, one `tested_tree`, and one `inconclusive_retries` on the batch. There is no run-history column. The first verdict and F6's single same-stack retry both go through `recordQaVerdict`, and they share that row.

- First write. The stored `qa_class` is null. `recordQa` writes the class and any provided `tested_tree` and `qa_run_id`, and leaves `inconclusive_retries` at 0. This is the class F4 stores. The entry effect below runs for this write.
- Same run. The incoming `qa_run_id` is absent or equal to the stored id, and the class equals the stored class. A provided `tested_tree` is absent or equal to the stored value. Absent does not clear a stored value. The call writes nothing: no second batch, no class change, no run-id change, no increment, and no second entry compare-and-swap. A same run id with a different class throws.
- Inconclusive retry. The stored class is `inconclusive`, the stored `qa_run_id` is a non-empty string, and the incoming `qa_run_id` is a different non-empty string. `recordQa` sets `qa_run_id` to the new id, sets `qa_class` to the incoming class (`green`, `real_red`, or still `inconclusive`), replaces `tested_tree` when the caller provides one, and sets `inconclusive_retries` to the stored count plus one. The previous run id is dropped. This path does not call `transition` and does not change any member's state, reason, or entry `tested_tree`. A stored `green` or `real_red` is the consumed class: a different class or a different run id throws and leaves that class, that run id, that tree, and that count. F6 reads the updated class, tree, run id, and count from this row. Whether a second inconclusive fails the stack, whether a resolved green merges, and whether another run is dispatched stay in F6. An omitted run id is not a new run and does not increment.
- Subset results for a shorter stack stay in F6's own storage. This column is not a log of them.

Entry effect, for the first write and for a same-run completion that has not yet moved the entry. The inconclusive-retry path skips it.

- One active member and `green`: write the class. Do not choose an entry state. The entry continues on today's transitions.
- One active member and `real_red`: write the class and compare-and-swap that member to `bounced` with `realRedReason`, through `transition`, when the current state is not already that pair. An entry already `bounced` with that exact reason is a no-op. An entry already `bounced` with a different reason throws and is left as it is. A source state `transition` rejects rolls the class write back when this transaction wrote it.
- One active member and `inconclusive`: the same, with target `failed` and reason equal to the `InconclusiveReason`. `bounced` is not this target. The later retry write does not move that entry again, including when the new class is `green` or `real_red`.
- Two or more active members: write the class only. Do not read or write any member's `state`, `reason`, or `tested_tree` on the first write or on the retry. F6 decides retry, bisect, bounce, and fail from the stored class and `inconclusive_retries`.
- Zero active members: throw, and do not insert.

`green` does not bounce and does not fail. A later update without `qa` may still move that entry, including a reviewer bounce. That later update does not change `qa_class`.

A one-member batch is this rule even after F3 exists. F6's one-PR branch must tolerate an entry this function has already moved: calling `transition` to `bounced` or `failed` again is an illegal transition. An intermediate one-PR result that F6 still has to interpret, in particular a `real_red` whose base already contains members this batch merged, must not be recorded through `recordQaVerdict` on a fresh one-member batch. The same-stack inconclusive retry is the path above, on the batch that already holds the inconclusive class.

Rejected: leaving the one-member entry untouched so that F6 can apply the solo bounce later. This build does not contain F6, and the solo criteria require `bounced` or `failed` at record time. Also rejected: applying that solo bounce to every member of a longer batch. Also rejected: refusing every new `qa_run_id` once one is stored, which would drop F6's second qa of the same stack, and a run-history table, which would be another migration.

### Leave non-qa bounces on today's `transition`

A dirty owner worktree, a non-trivial conflict, a reviewer rejection, a `pr_merge` gate refusal, and an unrecoverable tool error are not qa classes. They are recorded exactly as today: `queueUpdate` with no `qa` calls `transition` and does not call `recordQaVerdict`. No batch row is created, and no `qa_class` is written. A bounce or fail that happens after a green class was stored leaves that class in place and changes only the entry.

`transition`, `LEGAL_TRANSITIONS`, `mirror`, and the terminal notify in `queueUpdate` stay the mechanisms. This feature does not add a class argument to `transition`.

Rejected: storing `inconclusive` for a dirty worktree, a conflict, a review finding, or a gate refusal, and writing `qa_class` from inside `transition` so every bounce becomes a verdict.

### Accept optional `qa` on `merge_queue_update` and reject a conflicting state

`queueUpdate` gains optional `qa` (`QaInput` limited to `tests_run`, `failures`, `failure_names`, and `error`), `base_tree`, and `qa_run_id`. `state` becomes optional in the type. When `qa` is absent, `state` is still required and the function is today's transition. When `qa` is present, `classifyQa` runs before any batch write. A known-bad totals object or a known `error` is a successful classification of `inconclusive`, not a thrown usage error. On a one-member batch that `inconclusive` fails the entry with that token.

`state` and `reason` then have to agree with the class and the member count. A disagreement throws `QueueError` `illegal_transition` before any insert, class write, or entry compare-and-swap. `merge_sha` together with `qa` is the same disagreement.

| Class | Active members | Explicit `state` | Explicit `reason` | What is written |
| --- | --- | --- | --- | --- |
| `green` | 1 | omitted, the entry's current state, or `reviewing` when `transition` allows it from that state | not a verdict reason; a following `reviewing` transition may store it as today | class on the batch; entry state only if `state` is a different allowed `reviewing` |
| `real_red` | 1 | omitted or `bounced` | omitted or exactly `realRedReason` | class, and the entry `bounced` with that reason |
| `inconclusive` | 1 | omitted or `failed` | omitted or exactly the `InconclusiveReason` | class, and the entry `failed` with that token |
| any | 2 or more | omitted | not read | class only |
| any | 2 or more | any value | any | throw, no write |

`green` combined with `bounced`, `failed`, `merged`, `merging`, `queued`, or `dequeued` is a conflict. `real_red` combined with `failed` is a conflict. `inconclusive` combined with `bounced` is a conflict. On `green`, a provided `tested_tree` is stored on the batch and, when the allowed `reviewing` transition runs, on the entry as well. On `real_red` and `inconclusive`, a provided `tested_tree` is stored on the batch and passed through the same `transition` call.

Both tool schemas gain the same optional object. Fields use `z.unknown()` so a stringified number or a bad `failure_names` reaches `classifyQa`. The object is strict: `class`, `prose`, `result`, and any other extra key fail the tool call and write nothing. `state` is optional in the schema. The worker still requires `session` and still checks it against the token. The controller registration stays on `queueUpdate`, so `requireRun` is unchanged.

The CLI path is `maestro queue update`. `--qa` is a JSON string of that same object, `--base-tree` and `--qa-run-id` are optional strings, and `--state` is optional only when `--qa` is present. Invalid JSON, or a JSON value that is not that object, is a `UsageError` and writes nothing. A parsed object is then classified, so bad totals become `inconclusive` rather than a usage error. `update` forwards the existing `--session` flag into `queueUpdate`. An update that omits `--session` still fails `requireRun`.

`queueUpdate` still updates the lock heartbeat, then `mirror`, then the terminal notify, after the transaction commits. A rejected `qa` rolls the heartbeat back with the rest of the transaction.

Rejected: trusting a caller-supplied `class` string, making bad totals a usage error that leaves a solo entry in `testing`, and applying an explicit `state` on a multi-member batch. Also rejected: a CLI flag that never reaches `queueUpdate` because `update` keeps dropping `--session`.

### Keep the live window, the claim, and the skill

`BATCH_ENABLED` stays `false`. `claimNext`, `queueNext`, `src/queue/window.ts`, `plugin/skills/merge-queue/SKILL.md`, `docs/setup.md`, and the F12 schema are not edited. The skill continues to dispatch one qa and to call `merge_queue_update` with a state and no `qa` object. Until F11 (#249) teaches the skill to pass `qa`, `base_tree`, and `qa_run_id`, a production drain following that skill writes no class. The recording path is on the tool for that later call, and the tests call it now. F11 owns the skill text, including when the worker sends `reviewing` with a green `qa` and when it omits `state` for `real_red` and `inconclusive`.

This feature does not dispatch qa, does not read `merge_queue.batch_size`, and does not change `merge_queue_wait` or `merge_queue_status`. Owners still branch on `merged`, `bounced`, `failed`, and `dequeued`. A solo `real_red` or `inconclusive` fills the `reason` those results already return.

The optional MCP field does not make the feature user-visible. There is no screen, mockup, label, or skill paragraph for a person to operate. UX and sign-off are not required for this slice. F9 owns batch id and ETA on status and wait. F11 owns the procedure text.

Rejected: a runtime flag that turns the window up, a skill edit in this slice, and marking the feature user-visible because the tool schema grew a field.

## Reuse

- `classifyQa`, `ClassifiedQa`, `QaClass`, `QaInput`, and `InconclusiveReason` in `src/queue/boundaries.ts`. Verdict code imports them and does not reimplement the totals rules.
- F10's tables and the `cas` helper in `src/store/sqlite.ts`. `recordQa` is a `cas` whose allow-list is `qa_class`, `tested_tree`, `qa_run_id`, `updated_at`, and `inconclusive_retries`.
- `transition` for the solo `bounced` and `failed` compare-and-swap, including its legal-source check and its required reason.
- `queueUpdate` for the lock check, the heartbeat, `mirror`, and the terminal notify. Both MCP tools and the CLI already end there.
- F13's `createFakeDrain`, `scriptQa`, and the classified `qa` on the waited report (`test/helpers/fake-drain.ts`). Tests inject through that helper.
- `openStore(join(tempDir(...), "db.sqlite"))` as in `test/queue/queue.test.ts`, and `makeProject` (`test/helpers/project.ts`) when a test needs a `Ctx`. `makeProject` sets `HOME` to its temp root. `createFakeDrain` stores its database under `tempDir` (`test/helpers/fake-queue.ts`).

No existing queue function records a class. `recordQaVerdict` and `mergeQueue.batches` are the first writers of `qa_class`.

## Interfaces

`src/queue/verdict.ts` is erasable TypeScript: no `enum`, `namespace`, or parameter properties. Relative imports end in `.ts`. It imports the store type and the boundary types only.

```ts
export function realRedReason(qa: { failures: number; failure_names: readonly string[] }): string;

export function recordQaVerdict(
  store: Store,
  target: { entry: QueueEntry; baseTree?: string } | { batchId: number },
  qa: ClassifiedQa,
  now: number,
  fields?: { testedTree?: string; qaRunId?: string; state?: QueueState; reason?: string },
): { batch: MergeQueueBatch; entry: QueueEntry };
```

On a multi-member batch, `entry` is the target entry re-read and unchanged. The `batchId` form requires the batch to have at least one active member; `entry` is that member when there is exactly one, otherwise the first active member by `position`, still unchanged. Callers that need "no member moved" assert every active member's state.

`queueUpdate`'s argument gains `qa?: QaInput`, `base_tree?: string`, and `qa_run_id?: string`, and `state` is optional. The MCP object is:

```ts
qa: z.object({
  tests_run: z.unknown().optional(),
  failures: z.unknown().optional(),
  failure_names: z.unknown().optional(),
  error: z.unknown().optional(),
}).strict().optional()
base_tree: z.string().optional()
qa_run_id: z.string().optional()
state: queueState.optional()
```

Blank `base_tree`, `tested_tree`, and `qa_run_id` are rejected. The worker schema keeps required `session`. The CLI flags are `--qa`, `--base-tree`, and `--qa-run-id`.

Store shape:

```ts
batches: {
  open(input: {
    base_tree: string;
    entry_ids: readonly number[];
    at: number;
    stack_worktree?: string;
  }): MergeQueueBatch;
  readOpen(selector: { id: number } | { entry_id: number }): MergeQueueBatch | undefined;
  recordQa(id: number, set: {
    qa_class: QaClass;
    tested_tree?: string | null;
    qa_run_id?: string | null;
    updated_at: number;
    inconclusive_retries?: number;
  }): boolean;
}
```

Invariants:

- A recorded class is one of `green`, `real_red`, `inconclusive`, and it is the value `classifyQa` returned for the object the edge received.
- A one-member `green` leaves the entry state to the agreement table. A one-member `real_red` ends `bounced` with `realRedReason`. A one-member `inconclusive` ends `failed` with the `InconclusiveReason`, never `bounced`.
- A batch with two or more active members keeps every member state, reason, and entry `tested_tree` whatever they were.
- An update with no `qa` leaves `merge_queue_batches` unchanged.
- A same-run repeat inserts no second batch, does not increment `inconclusive_retries`, and performs no second compare-and-swap.
- A different `qa_run_id` is stored only while the stored class is `inconclusive`. That write replaces `qa_class` with the incoming class, replaces `qa_run_id`, and adds one to `inconclusive_retries`. A stored `green` or `real_red` is left as it is, and the call throws.
- `open` assigns position `i` to `entry_ids[i]`. F3 uses that same numbering.
- No new migration id. `QueueEntry` still has no class field. `BATCH_ENABLED` stays `false`. The skill file stays as it is.
- `recordQaVerdict` does not call GitHub, a model CLI, or git.

## Data flow

1. The live drain still calls `queueNext` → `claimNext`. One queued entry becomes `integrating`, or the call returns null. No batch row is written. The skill, unchanged, moves that entry to `testing` and dispatches qa.
2. A test injects the result with `scriptQa`, `dispatch({ role: "qa", ... })`, and `wait`. The report's `qa` is the `ClassifiedQa` from F13. The acceptance call passes that object to `recordQaVerdict`. The tool-path call passes the original script object as `queueUpdate`'s `qa`, and `queueUpdate` classifies it.
3. `queueUpdate` checks the session, then in one transaction either runs today's `transition` (no `qa`) or classifies, get-or-opens the one-member batch, checks the state table, writes the class, and applies the solo effect. The lazy open uses the caller's `base_tree` and position `0`.
4. On success the lock heartbeat advances, `mirror` runs for the resulting entry state, and a new `bounced` or `failed` notifies as today. `merge_queue_wait` returns that entry's existing terminal shape. The reason string is the only new text inside it.
5. A second call for the same `qa_run_id` finds the open batch, does not insert, does not increment `inconclusive_retries`, and returns successfully when the class and the entry outcome already match. A second call whose stored class is `inconclusive` and whose `qa_run_id` is a new id updates that row in place: new run id, new class, and `inconclusive_retries` plus one. Member state stays as the first write left it.
6. F3 will call `batches.open` at claim time with the ordered window and the recorded base. A later `recordQaVerdict` finds that row. The lazy insert runs only when `readOpen` is empty. F4 passes the tested tree and the qa run id into the same record. F6 reads `qa_class`, `tested_tree`, `qa_run_id`, and `inconclusive_retries` from that row and, for a multi-member batch, chooses the member outcomes. The retry policy, including the single retry and the refusal to grant another on continuation, stays in F6. F11 is the change that makes the live skill send `qa`.

## Failure handling

- Unknown tool keys, invalid CLI JSON, a blank `base_tree` on a create, a `base_tree` that disagrees with the open batch, `qa` together with `merge_sha`, or an explicit `state` the table rejects: throw, and leave the store as it was at the start of the transaction. A batch this call inserted does not remain.
- `classifyQa` returns `inconclusive` for a missing integer, a non-integer, a bad name list, an unknown `error`, or `dispatch`, `lease`, `sandbox`, or `timeout`. That is a recorded verdict. On one member the entry becomes `failed` with that token. On several members only the class is stored.
- `transition` rejects the source state: the error propagates as `QueueError`, mapped to `UsageError` by `withQueueErrors`, and the class write in the same transaction is rolled back.
- The entry is already in the implied terminal state with the same reason, on a same-run repeat: success, no second compare-and-swap, no second batch, no increment.
- The entry is already terminal with a different reason on the first write or on a same-run repeat: throw, and do not change the row. The inconclusive-retry path does not call `transition`, so a solo entry already `failed` by the first inconclusive does not block the new run id.
- The stored class is `green` or `real_red` and the incoming class or run id differs: throw, and leave that consumed class in place. A same run id with a different class throws the same way.
- `recordQa` returns false: `recordQaVerdict` throws `illegal_transition`. It does not retry the write.
- `requireRun` failure, including a CLI update that omits `--session`: no transition and no batch write, as today.
- A non-qa `bounced` or `failed` update: today's error rules (a missing reason still fails) and no `qa_class`.
- Label `mirror` failures stay on the existing warning path. They run after the commit, so a mirror warning does not roll back a stored class.

## Risks

- **Skill still omits `qa`.** The production procedure does not send the new fields until F11. This slice's proof is the injected test, not a live drain that has started storing classes. Wiring the skill here would tell the worker to use a batch procedure before F4 and F6 exist.
- **Ill-formed `qa` fails a solo entry.** A parsed object with bad totals is `inconclusive`, and the one-member rule then sets `failed`. That matches the criterion. Invalid JSON never reaches that path. Callers that meant `green` and dropped an integer will fail the PR.
- **Names are not a batch column.** Solo `real_red` keeps the count and the names in the entry reason. A multi-member row stores the latest `qa_class` only. There is no failure-name column, and this feature does not add one. A later resume that has lost the in-memory `ClassifiedQa` cannot read the names back from the batch. The latest `qa_run_id` is the pointer; the previous id is dropped when an inconclusive retry is stored. Reading the run's prose is not a substitute this feature defines.
- **F6 and the one-member effect.** F6's ordinary one-PR `real_red` is the bounce this function already performed. A second `transition` throws. F6's special one-PR retest, where the base already contains merged members, must keep its intermediate class out of `recordQaVerdict` on a new one-member batch, or this rule will bounce it immediately. A solo inconclusive has already set the entry `failed`; the retry write updates the batch row and does not return that entry to `testing`.
- **Retry count is not the policy.** F1 increments `inconclusive_retries` for every accepted new run id while the class remains `inconclusive`, including a third call. F6 owns the one-retry limit and the continuation rule. Once the stored class is `green` or `real_red`, a further run id is rejected.
- **Active-membership check is in the accessor.** Two open batches for one entry are possible only for a writer that inserts into the tables without `batches.open`. F3 has to use `open`. A new unique index would be another migration, which this PRD forbids.
- **Opaque `base_tree`.** The lazy path stores the caller's string. A wrong tree sits on the row until F5 compares trees. This module cannot detect that.
- **Green class, later bounce.** A reviewer rejection after a stored `green` leaves `qa_class` as `green` and the entry `bounced` for the review reason. Consumers must read the entry state for the owner-facing outcome and the batch class for the qa outcome. They are not the same fact.
- **CLI session forward.** `queue update` starts honoring `--session` for every update, not only `--qa`. Omitting `--session` still fails closed. A caller who passed `--session` and saw `stale_queue_run` only because the flag was dropped will now reach `transition`.
- **Shared `cas` allow-list.** `recordQa` may set `inconclusive_retries` and may replace `qa_class` only under the inconclusive-retry predicate. Extending the allow-list to the cursor or `closed_at` would let a verdict close a batch. F3 adds its own method for those columns.

Assumption tests belong in `test/queue/verdict.test.ts` unless named elsewhere. Run them with `npm run test:file -- test/queue/verdict.test.ts test/queue/ops.test.ts`. None of them call GitHub or a model CLI. Each test closes the store it opened.

## Criterion coverage

| Criterion | Test |
| --- | --- |
| Totals with `failures` 0 store `green`. The entry is not bounced or failed by this rule | `test/queue/verdict.test.ts`: `scriptQa({ tests_run, failures: 0 })`, dispatch, wait, pass `report.qa` to `recordQaVerdict` with a `base_tree`. The entry is `testing` before the call and still `testing` after it. `readOpen` shows `qa_class` `green`. A following `transition` to `reviewing` still succeeds and leaves the class `green`. |
| One-member `failures >= 1` with that many names stores `real_red` and bounces with the count and the names | Same file, entry in `testing`. Reason equals `realRedReason`. State is `bounced`. A second call inserts no second batch and does not throw. |
| One-member inconclusive stores `inconclusive` and `failed`, with the `InconclusiveReason`, and the state is not `bounced` | Same file, one case per token: omit totals, pass a non-integer, pass a short `failure_names` list, and pass each of `dispatch`, `lease`, `sandbox`, and `timeout` through `scriptQa`. Assert `entry.state === "failed"` and `entry.reason` equals that token. |
| The same three shapes on a multi-member batch store the class and do not change member state | Same file: `batches.open` with two entry ids, then `recordQaVerdict` by `batchId` for each class on its own batch. Both entries stay in the state the test set. No member reason appears. |
| Dirty worktree, non-trivial conflict, reviewer rejection, and `pr_merge` gate refusal still bounce and write no class | `test/queue/ops.test.ts` on the existing `makeProject` fixture: four `queueUpdate` calls with `state: "bounced"`, no `qa`, and those reasons. Each entry is `bounced` with the given reason. `readOpen({ entry_id })` is `undefined`. A fifth update to `failed` with a tool-error reason and no `qa` also leaves no batch. |
| The solo path is injected through F13, and the class is the F10 column | The verdict tests above use `createFakeDrain` and assert `qa_class` via `readOpen`. No assertion opens `~/.maestro`. `createFakeDrain` and `makeProject` keep the database under `tempDir`. A `Ctx` test keeps `HOME` on that temp root. |
| `qa` plus a conflicting `state` writes nothing | `test/queue/ops.test.ts`: entry `testing`, `qa` totals with `failures: 0`, `state: "bounced"`. The call throws. The entry stays `testing`. `readOpen` is `undefined`. Also `real_red` with `state: "failed"`, `inconclusive` with `state: "bounced"`, and a two-member batch with any explicit `state`. |
| Untrusted input is classified, and a supplied class string is not trusted | Ops test: `--qa` / `qa` object `{ tests_run: 1, failures: 1, failure_names: ["a"], class: "green" }` is rejected for the unknown key and leaves the entry. The same totals without `class` store `real_red`. `{ error: "timeout" }` stores `inconclusive` / `failed`. |
| Lazy solo open is idempotent, and the live claim is unchanged | Verdict test: two records with the same `qa_run_id`, one batch id, position `0`, `inconclusive_retries` still 0. Ops test already covers one `queueNext` claim; this feature adds no claim test and does not edit `window.ts`. |
| An inconclusive batch accepts one later run id without replacing a consumed class | `test/queue/verdict.test.ts` on a two-member batch. First `recordQaVerdict` with `error: "timeout"` and `qa_run_id` `run-1` stores `inconclusive`, that run id, and `inconclusive_retries` 0, and both entries stay as seeded. The same run id again leaves the count at 0. A second call with `qa_run_id` `run-2` and totals `failures: 0` stores `green`, `run-2`, and count 1, and still changes no member. A further call with `run-3` and a `real_red` result throws; the class stays `green` and the count stays 1. A second inconclusive (`run-2` with `error: "lease"`) on its own batch stores `inconclusive`, `run-2`, and count 1. |
