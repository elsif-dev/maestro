# Bisect only a real red
**Status:** Approved
**Feature:** F6 Bisect only a real red (#245)
**PRD:** .maestro/docs/prd/2026-11-13-merge-queue-batching.md@01b857789c5965551eed7485433c57142c8504a4
**User-visible:** yes — approved `ux.md` (b1df21b). Status and pending wait replace F5's steady "handed to F6 bisect" sentence with `bisect PRs #<pr> … on <full base tree>`. An operator abort projects `driver: stopped (aborted)` on the existing `driver` object, and a half-merge tree mismatch keeps F5's `driver: stopped (tree mismatch)` and incident. Terminal reasons gain isolation evidence. No new status key and no new wait terminal state.

Verified project facts: the batch row stores one `qa_class`, `tested_tree`, `qa_run_id`, `inconclusive_retries`, and `resolve_cursor` (`src/store/migrations.ts:523-551`, `src/store/store.ts:126-127`, `src/store/store.ts:333`). `setResolveCursor` overwrites that column (`src/store/sqlite.ts:1041-1043`). `replaceBaseAndExpectedTrees` replaces `base_tree` and clears the class, tested tree, run id, retry count, and cursor (`src/store/sqlite.ts:984-1004`); `restackSurvivors` then reads `origin/<main>^{tree}` and calls that replace (`src/queue/batch-restack.ts:22-48`). There is no original-base column. `recordQaVerdict` stores a batch class and, on a one-entry claim, bounces `real_red` with `realRedReason` or fails inconclusive with the reason token (`src/queue/verdict.ts:6-20`, `src/queue/verdict.ts:63-160`). `mergeBatch` returns `closed | handoff | stop`; `green()` turns `real_red` and `inconclusive` into `handoff/not_green` without merging (`src/queue/batch-merge.ts:25-30`, `src/queue/batch-merge.ts:57-155`, `src/queue/boundaries.ts:67-94`). An `uncertain_merge:` cursor makes `mergeBatch` return `stop`. `buildStack` records expected trees for the whole open batch (`src/queue/stack.ts:133-160`). `batch-qa.ts` only names setup files. The driver dispatches the `merge-queue` role at `timeoutMin: 120` and concludes that run (`src/queue/driver.ts:323-449`). `queueStop` disarms the lock and does not mark a batch (`src/queue/ops.ts:260-283`). Status prints `resolve_cursor` as `batch_activity`, and otherwise the sentence `handed to F6 bisect` (`src/queue/ops.ts:65-71`, `src/queue/render.ts:23-26`). No abort check exists on the bisect path. `BATCH_ENABLED` is false (`src/queue/window.ts`). The decisions below are proposed F6 behavior, not implemented facts.

## Decisions

### Replay a pure resolve from the top against per-attempt memos

Add `src/queue/resolve.ts` with `resolve(S, base) → done | stop | handoff`. `S` is the ordered entry ids still in play. The function reads git, GitHub, the clock, and the model only through ports, so the same memo snapshot and the same port answers produce the same result. It follows PRD F6 steps 1–5. Resume reruns `resolve` from the top. Memo hits and members already `merged`, `bounced`, `failed`, or `dequeued` cause no new qa and no second terminal write. The stored cursor names the open `(S, base)` for status and for F8. It is not a program counter. The next cache miss after a restart is that open pair, which is what "continue from the cursor" requires.

Rejected: persisting a program counter and resuming mid-function. A cursor jump can skip a sibling, act on a class after the base changed, or grant a second retry. Also rejected: keeping the class only on the batch row. One `qa_class` cannot tell a half from the full stack, or a consumed F4 class from the confirming qa.

### Give the confirming qa its own phase and its own single retry

The memo key is batch id, ordered entry ids, base tree, and phase `classify` or `confirm`. Each key has at most two attempts. Attempt 1 inconclusive, including a vanished run, allows attempt 2. A green or `real_red` attempt 1 does not. A third attempt is never inserted, including after a continuation. The first `classify` of the full unremoved member list on the batch's current base, when `qa_class` is set and no `classify` row exists yet, copies that F4 class into attempt 1 and does not dispatch. If that copied class is inconclusive and `inconclusive_retries` is already ≥ 1, the copy is attempt 2 and step 2 does not dispatch again. A shorter `S` never reads the batch-level class. Both-green confirming qa uses phase `confirm` on the same `(S, base)`, so it does not reuse the F4 row, and it has its own one retry. `batch.inconclusive_retries` stays the F4 counter. Subset retries live only in the memo table.

Rejected: one retry budget for the whole `(S, base)` across both phases. The full stack can be `real_red` without having used a retry, and the confirming qa would then be forbidden from the retry the PRD requires. Also rejected: another retry on each continuation.

### Record the original base and the abort on the batch row

Append one migration. Add nullable `original_base_tree` and `aborted_at` to `merge_queue_batches`. `batches.open` writes `original_base_tree` from the claim base. `buildStack` fills it if it is still null and no member is `merged`. `setExpectedTrees` and `replaceBaseAndExpectedTrees` do not change either column. Step 4 compares the leaf's base with `original_base_tree`. A null original base on a single-PR `real_red` whose base is not known to be original fails that PR with `original base was not recorded`, does not bounce it, and does not qa the moved base under the original-base rule.

Rejected: inferring the original base from `base_tree` or from the first memo row. Restack replaces `base_tree` before a leaf re-qa, and a memo may not exist yet.

### Add mergeStack beside mergeBatch and keep the not_green return

Extract the member loop in `mergeBatch` so both callers share external-move restack, gate refusal, post-merge comparison, `pending_comparison`, `confirmed_mismatch`, and `uncertain_merge:`. `mergeBatch(batch, deps)` keeps today's guards, including `handoff/not_green` when the batch class is `real_red` or `inconclusive`, and still returns `closed` only when `closeTerminal` succeeds. F5's direct tests, including S7, stay on this function. New `mergeStack(batch, S, base, testedTree, deps)` does not read `batch.qa_class`. It derives prefix trees for `S` on `base` with `StackBoundary.resetStack` and `apply`, without `applySurvivors` and without `setExpectedTrees`. It refuses, as `handoff/precondition`, when `base` is not the current batch base or the last derived tree does not equal `testedTree`. It clears and re-pushes heads for `S` only when the manifest tree differs from the derived tree, because `recordHead` will not overwrite a non-null `head_sha`. A finished `S` whose batch is still open returns `merged`. A finished batch returns `closed`. `stop` and `handoff` keep F5's reasons. On `confirmed_mismatch`, F5's existing transaction still fails every not-yet-merged batch member, including a later half that `resolve` has not started. `resolve` does not add marks on that path.

Rejected: teaching `mergeBatch` to bisect, or deleting `not_green`. The first changes a tested F5 entry point. The second breaks S7. Also rejected: calling `applySurvivors` for a half, which bounces and rewrites the whole batch's expected trees.

### Pass F5 handoff out of resolve without starting a sibling

PRD self-review: PRD F6 says `resolve` returns `done` or `stop`. This design returns a third kind, `handoff`, with F5's reasons `external_move`, `gate_refused`, `read_error`, and `precondition`. That is consistent with the PRD. `done` is a completed isolation: the members of `S` are `merged`, `bounced`, or `failed`, or a green merge finished. `stop` is only F5's post-merge tree mismatch, a pending comparison, an uncertain merge, or an external abort. A handoff is neither. F5 has already restacked or refused and left members non-terminal so F7 or a new stack qa can run. It is not a completed isolation, and it is not a stop. The control flow still matches the PRD's stop rule for this call: `handoff` returns immediately, starts no sibling `resolve`, no confirming qa, and no further merge, and `resolve` does not mark members F5 has not already marked. `stop` reasons on the `resolve` result are `confirmed_mismatch`, `pending_comparison`, `uncertain_merge`, and `aborted`. `merged` and `closed` from `mergeStack` are successful merges: a green stack then returns `done`, and a green earlier half may continue to the later half. The driver, on a `handoff` that cleared the class via restack, leaves the batch to the next generation's stack qa. On a `handoff` that changed nothing, it ends the generation once and does not call `stallDriver`.

Rejected: folding handoff into `done`. The parent would start B on a restacked base using a stale class, which the PRD forbids once the classified base is gone. Also rejected: folding handoff into `stop`. F7's removal retest and F5's external-move qa would not run, and unmarked members would look aborted.

### Call resolve from the driver loop under the existing 120-minute budget

In `runDriverLoop`, a generation whose open batch has a complete expected-tree sequence and (`qa_class` set, an F6 cursor, or a memo row) does not leave bisect to the role. While the role run is still the generation's run, the poll loop stops that run with the dispatch `stop` helper, not with `queueStop`, then calls `resolve(full survivors, batch.base_tree)` for the time left until that run's `deadline_at`. A later generation with the same ready batch skips the role dispatch and calls `resolve` under a fresh 120-minute budget from the injected clock. The literal stays in `driver.ts`. This slice does not read `process.env` and does not change the 120-minute role timeout. Budget expiry is not `stop`. The in-flight memo stays `dispatched`, the cursor stays, and no member is bounced or failed by the deadline. `resetActive` skips members of an open batch whose `claimedMemberCount` is ≥ 2, so the deadline path does not flatten them. A one-entry batch still resets. Qa dispatch goes through the driver's injected `dispatch` with F4's rules: stack cwd, `test: true`, setup from `batchSetupNeeded`, lease priority 1, and `queueChildOf` the generation run. Classify does not dispatch a reviewer.

Rejected: leaving steps 1–5 in the merge-queue prompt. The procedure has to match an F13 map with no model CLI. Also rejected: raising the role timeout so a 4-member red finishes in one run.

### Detect operator abort on the batch, separate from takeover and from continuation

`queueStop` sets `aborted_at` on every open batch in the same transaction that disarms the lock. It does not clear `resolve_cursor`, does not change member states, and does not write an incident. Deadline, `stallDriver`, driver replacement, and the driver's takeover `stop` of the role do not set it. At each boundary, before a dispatch, a merge, a confirming qa, or a sibling, `resolve` reads `aborted_at` and the lock generation. If the flag is set, it returns `stop` / `aborted` and writes no class for the open attempt. A dispatched row stays `dispatched`. It is not counted as the inconclusive retry. The driver does not call `resolve` again while `aborted_at` is set, and it does not dispatch the merge-queue role for that batch. `ensureQueueDriver` does not claim a replacement generation while an open batch has `aborted_at`: that claim calls `resetActive` and would relaunch the drain. Unmarked members stay unmarked (`testing` in the approved frame). The batch stays open, so no later batch is claimed.

`queueStatus` projects the flag. Today `queueStop` only disarms the lock, and `queueDriverHealth` then reports `{ state: "dead", reason: "no driver" }` because the lock state is `legacy` (`src/queue/driver.ts:216-217`). That is not the approved frame. In `queueStatus`, after the existing incident check and without adding a status key, if any open batch has `aborted_at` set, the `driver` field is `{ state: "stopped", reason: "aborted" }` instead of `queueDriverHealth`. `renderQueueStatus` already prints `driver: <state> (<reason>)`, so the text line is `driver: stopped (aborted)`. `lock` stays the disarmed lock (`state: "legacy"` in `mockups/operator-abort.txt`). `incident` stays null. `batchActivity` still renders the stored bisect cursor, so every row of that batch, including members outside the open subset, keeps `batch_activity` `bisect PRs #<pr> … on <full base tree>`. Members that were not yet terminal stay in their current state and gain no `reason`. Widen the existing stopped-driver union from `reason: "tree mismatch"` only to `reason: "tree mismatch" | "aborted"`. Do not add `phase` or another envelope field.

Rejected: treating a lock-generation change, a 120-minute timeout, a stall, or driver replacement as `stop`. F8 resumes those. The takeover that stops the role so the driver can bisect is not an operator abort. Also rejected: leaving abort status to `queueDriverHealth`'s legacy-lock result. The approved frame is `stopped (aborted)`, not `dead (no driver)`.

### Bounce a one-entry claim through F1, and a leaf through the same reason

If `claimedMemberCount` is 1 and the stored class is `real_red`, the drain bounces that PR with `realRedReason` when it is not already bounced. It does not split. F1's `recordQaVerdict` already does this for a true one-entry claim; the driver is the backstop if the entry is still active. A survivor of a batch originally claimed with n ≥ 2 stays on `resolve` even when one member remains. A leaf whose base equals `original_base_tree` bounces with `realRedReason` copied onto the memo at classify time. A leaf whose base is a later verified prefix qas that PR alone on the original base, with one `classify` retry. `real_red` there bounces. Green there fails with the combination reason and does not bounce or merge. A second inconclusive fails with the infra token.

Rejected: running the multi-member fail-all rule on an original one-entry claim. That would not match the F1 solo outcome. Also rejected: bouncing a PR that was red only on a base that already contains merged members of this batch and is green alone on the original base.

### Show the open subset in status and retire the handoff sentence

Store the cursor as `bisect:<entry ids>@<base tree>`, which does not start with `uncertain_merge:`. `setResolveCursor` is not called when the current cursor has that prefix; `resolve` returns `stop` / `uncertain_merge` instead. `batchActivity` renders that cursor, for every member row of the open batch, as the approved activity string: `bisect PRs ` plus the open subset's PR numbers in FIFO order, each prefixed with `#` and separated by one space, plus ` on ` plus the full base tree id with no truncation. The approved in-progress frame is exactly `bisect PRs #481 #482 on 8a3f9c20d14b672e9f0c31a86bd47210c5e83f61` (`mockups/bisect-in-progress.txt`). The same string is `batch_activity` on pending `merge_queue_wait`. `eta_s` stays F9's field; F6 does not add it.

`queueStatus` chooses `driver` in this order, still on the existing `driver` object. An unresolved incident wins, then `aborted_at`, then a live bisect. The incident arm is F5's code unchanged (`src/queue/ops.ts:100-106`): `{ state: "stopped", reason: "tree mismatch" }`, including when `lock` is null, and `renderQueueStatus` prints `TREE MISMATCH`, `DRAIN STOPPED`, and `NEXT STEP` from that incident (`src/queue/render.ts:43-51`). A half-merge `confirmed_mismatch` uses that same projection. `mockups/tree-mismatch-during-half.txt` matches F5's `mockups/tree-mismatch.txt`: landed members stay `merged` with `merge_sha`, later members stay `failed` with F5's `batch stopped after tree mismatch; expected_tree=<that member's expected tree>; actual_tree=<observed main tree>`, and the incident's `batch_id`, `landed_pr`, `merge_sha`, `expected_tree`, `actual_tree`, `state: "confirmed_mismatch"`, `drain: "stopped"`, and `next_step` are unchanged. `resolve` does not clear the incident, restack, or rewrite those reasons. The abort arm is specified above and does not run when an incident exists, so a mismatch is never `stopped (aborted)`. Only when there is no incident and no `aborted_at`, the bisect activity is showing, and `queueDriverHealth` is `running` with no reason, status sets `driver.reason` to `bisect`, so the text line is `driver: running (bisect)`. Delete the `handed to F6 bisect` fallback and the `render.ts` prefix that looks for it. Do not add a `phase` field.

Terminal rows keep today's states. The reason strings match the approved mockups exactly:

- Bounce uses `realRedReason` (`src/queue/verdict.ts:6-9`): `real_red: 1 failure: <name>` when the count is 1, otherwise `real_red: <n> failures: <names joined by ", ">`. The frames use `real_red: 1 failure: unit-linux`, `real_red: 2 failures: unit-linux, lint`, and `real_red: 3 failures: unit-linux, unit-macos, lint`. `merge_queue_wait` on a bounce still returns `next_step` `fix, then merge_queue_enqueue again`.
- A second inconclusive, including a vanished retry, stores the F1 token. A run that is gone and left no class uses `timeout`. The infra frame's `reason` is exactly `timeout`, so the text row is `#481 failed: timeout`.
- Green on the original base after `real_red` on a later base: `combination: real_red on <later base>; green on original base <original base>`. The frame's reason is `combination: real_red on 4f2a9c81b3d6e0a75c1f8429d6b03e7a91c5f2d8; green on original base 8a3f9c20d14b672e9f0c31a86bd47210c5e83f61`.
- Confirming `real_red`: `red did not isolate; base=<base>; tested_tree=<tree>`. The frame's reason is `red did not isolate; base=8a3f9c20d14b672e9f0c31a86bd47210c5e83f61; tested_tree=b7d1e4f0a2c39b5867d0e1f2a3b4c5d6e7f80912`.

`fail` and `bounce` skip a member that is already terminal, so an F5 mismatch reason is not overwritten.

Rejected: leaving `real_red; handed to F6 bisect; no merge attempted` as the steady activity. Operators cannot see which subset is open, and the line stays after F6 has started. Also rejected: a new status envelope, or a second mismatch renderer for a half merge. F5's frames already use `batch_activity`, `driver.reason`, and the incident block.

### Record each qa run's class with worker tool qa_result

Production has no structured class for a qa run F6 dispatches. The merge-queue role reads the qa report text and calls `merge_queue_update` with `{tests_run, failures, failure_names, error}` (`plugin/skills/merge-queue/SKILL.md` steps 4–6, `queueUpdate` in `src/queue/ops.ts`, `classifyQa` in `src/queue/boundaries.ts`). `Report` (`src/dispatch/report.ts`) has no `qa` field, and conclude writes that report through `casRun`. A `report.qa` property exists only when a test puts it there. `buildAttempt` mints the `queue` scope only when `role.name` is `merge-queue` (`src/dispatch/launch.ts:303-307`). A qa child does not have it, so `registerQueueTools` never shows that child `merge_queue_update` (`src/mcp/worker.ts:389-393`).

Add worker tool `qa_result` in `src/mcp/worker.ts`, registered on the worker server beside the queue tools but not inside `registerQueueTools` and not in `src/mcp/tools.ts`. No new public MCP tool. The handler takes `{tests_run, failures, failure_names, error}` with the same strict object `merge_queue_update` uses for `qa`. It identifies the caller with `resolveToken` (`src/inbox/tokens.ts`), the same token-to-run binding `whoFor` uses, and does not check the `queue` scope and does not take `session`. It refuses unless that run's role is `qa`. It runs `classifyQa` before any write. The stored value is the classified result, not the raw object and not a field of `Report`.

Storage is a new table in the existing migration `2026-11-19-merge-queue-bisect`, not a column on `runs` and not a change to `runs.report`:

```sql
CREATE TABLE run_qa_results (
  run_id TEXT PRIMARY KEY REFERENCES runs (id),
  qa_result TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);
```

`qa_result` is the canonical JSON of the `ClassifiedQa` value (`class`, then `tests_run`, `failures`, `failure_names`, or `class` and `reason`). One store accessor, `recordRunQaResult(runId, qa, at)`, does the write, and `readRunQaResult(runId)` does the read. The tool and the F13 fakes both call that accessor. In one transaction, no row inserts the JSON; the same canonical JSON returns the stored row and does not update `recorded_at`; any other JSON is refused and the row stays. The write commits before the tool returns.

The driver's classify port reads `readRunQaResult` by the dispatched run id only after that run has concluded. A classified row is the attempt's class, including an inconclusive `classifyQa` reason such as `missing_totals`, `name_count`, or `timeout` when the worker did call the tool. A concluded run with no row is one inconclusive attempt whose reason token is `missing_qa_result`. That token is not added to `QaErrorKind` and is not a `classifyQa` result. It counts as the one retry for that memo key: attempt 1 may dispatch attempt 2, and a second `missing_qa_result` fails the non-terminal members of `S` with reason `missing_qa_result`. A vanished run stays `inconclusive_reason=timeout`. A live run with no row is waited on. Abort does not turn an open dispatch into `missing_qa_result`.

`f4Evidence(batch.qa_run_id)` uses the same read. It returns `{failures, failure_names}` only when the stored class is `real_red`. F6 does not edit `plugin/skills/merge-queue/SKILL.md`. F11 (#249) owns that prose and should mention `qa_result` when it describes the batch qa brief. F6 does change the brief a qa worker actually receives: the driver-dispatched brief tells the worker to call `qa_result` exactly once with the totals and the failing test names, and `buildAttempt` appends that same sentence to the host test suffix it already adds for a queue-child qa (`src/dispatch/launch.ts:326-327`). That suffix covers the F4 qa the merge-queue role dispatches, whose caller brief F4 leaves unchanged. A consumed F4 class whose run has no row keeps the documented no-names behavior: the class is still copied and a multi-member `real_red` still splits, with no invented names; a one-entry backstop or an original-base leaf that still has no names is `failed` with `qa report missing` when `qa_run_id` is null or blank, otherwise `qa report missing for run <qa_run_id>`, and is not bounced. `missing_qa_result` is not used for that consumed class. F13 tests record and omit the row through `recordRunQaResult`. They do not write `report.qa` and they do not start a model CLI.

Rejected: reading `store.getRun(qa_run_id).report.qa`. Conclude replaces that JSON with a `Report` that has no `qa` field, so production stays empty. Also rejected: a `qa_result` column on `runs`, which the next full-table runs migration has to remember and which `casRun` does not own. Also rejected: registering the tool inside `registerQueueTools`. The qa worker has no `queue` scope and would not see it. Also rejected: an F6 edit to the merge-queue skill. F11 owns that file; the host suffix is the brief F4's qa run sees without that edit.

## Reuse

- F4's stack cwd, `test: true`, `batchSetupNeeded`, priority 1, and `queue_child_of` tag for every qa. `classifyQa` is the only classifier. No second verdict vocabulary.
- F5's member loop, `compareTrees`, incidents, `uncertain_merge:` cursor, and `mergeBatch` entry point. `mergeStack` is a caller, not a fork of the comparison rules.
- F1's `realRedReason` and inconclusive reason tokens for bounce and infra fail. `transition` is the terminal write. `recordQaVerdict` is not used for subset terminals, because it would rewrite the one batch-level class.
- F3's ordered members, `buildStack` / `StackBoundary`, and the open-batch claim guard. `applySurvivors` stays the stack-build bounce path.
- The existing `resolve_cursor` column and `queueStop`. F13's `createFakeDrain` supplies dispatch, merge, tree, and store-reopen seams. The qa map is test-local.
- No new public MCP tool. `BATCH_ENABLED` stays false in this slice.

## Interfaces

Suggested contracts. Names can follow the file they land in. String unions, not enums. Relative imports end in `.ts`.

```ts
type ResolveResult =
  | { kind: "done" }
  | { kind: "stop"; reason: "confirmed_mismatch" | "pending_comparison" | "uncertain_merge" | "aborted" }
  | { kind: "handoff"; reason: "external_move" | "gate_refused" | "read_error" | "precondition" };

type MergeStackResult =
  | { kind: "merged" }
  | { kind: "closed" }
  | { kind: "handoff"; reason: "precondition" | "external_move" | "gate_refused" | "read_error" }
  | { kind: "stop"; reason: "confirmed_mismatch" | "pending_comparison" | "uncertain_merge" };

resolve(batch: MergeQueueBatch, entryIds: readonly number[], base: string, ports: ResolvePorts): Promise<ResolveResult>;
mergeStack(batch: MergeQueueBatch, entryIds: readonly number[], base: string, testedTree: string, deps: BatchMergeDeps & MergeBoundary): Promise<MergeStackResult>;
derivePrefixTrees(boundary: StackBoundary, stackPath: string, base: string, members: readonly QueueEntry[]): { entry_id: number; expected_tree: string }[];
```

`classify(S, base, phase)` returns the memoized class or dispatches one qa. A memo row is unique on `(batch_id, member_key, base_tree, phase, attempt)` with `attempt` in `{1, 2}` and `state` in `dispatched | classified | vanished`. `member_key` is the entry ids in order, joined by commas. A row moves from `dispatched` to `classified` or `vanished` once. `classified` holds `class`, `tested_tree`, `qa_run_id`, and, for `real_red`, `failure_count` plus `failure_names` copied from that run's `run_qa_results` row. `vanished` is `class=inconclusive` and `inconclusive_reason=timeout`. Ports also provide `bounce`, `fail`, `aborted`, `originalBase`, `batchBase`, and `deadlineAt`. No port reads `process.env`.

Invariants: one retry per memo key; F4's class is consumed once for the full list and is not the confirming class; both-green does not merge the halves; B's class is used only when the current base equals the base on B's `classify` row; `stop` and `handoff` start no sibling; `uncertain_merge:` is never overwritten; `original_base_tree` and `aborted_at` survive restack; a vanished or live `dispatched` row is not a second dispatch; already-terminal members are not rewritten. Splits of 4, 3, and 2 are 2+2, 2+1, and 1+1. A `real_red` recurse is on a shorter list. Both-green does not split again.

Migration, appended after `2026-11-18-merge-queue-batch-incidents-and-heads`, id `2026-11-19-merge-queue-bisect`. Do not edit, reorder, or reuse an existing id. `leases.db` is unchanged.

```sql
ALTER TABLE merge_queue_batches ADD COLUMN original_base_tree TEXT;
ALTER TABLE merge_queue_batches ADD COLUMN aborted_at INTEGER;
CREATE TABLE merge_queue_batch_qa (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES merge_queue_batches(id),
  member_key TEXT NOT NULL,
  base_tree TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('classify', 'confirm')),
  attempt INTEGER NOT NULL CHECK (attempt IN (1, 2)),
  state TEXT NOT NULL CHECK (state IN ('dispatched', 'classified', 'vanished')),
  class TEXT CHECK (class IN ('green', 'real_red', 'inconclusive')),
  tested_tree TEXT,
  qa_run_id TEXT,
  failure_count INTEGER,
  failure_names TEXT,
  inconclusive_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (batch_id, member_key, base_tree, phase, attempt),
  CHECK (state = 'dispatched' OR class IS NOT NULL),
  CHECK (class IS NULL OR class != 'inconclusive' OR inconclusive_reason IS NOT NULL),
  CHECK (state != 'vanished' OR (class = 'inconclusive' AND inconclusive_reason = 'timeout'))
);
CREATE INDEX merge_queue_batch_qa_lookup
  ON merge_queue_batch_qa (batch_id, member_key, base_tree, phase);
CREATE TABLE run_qa_results (
  run_id TEXT PRIMARY KEY REFERENCES runs (id),
  qa_result TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);
```

Sign-off uses a throwaway project store and the F13 fakes. No GitHub token, no model CLI, no test account, and no live service. No feature flag. `BATCH_ENABLED` stays false; the harness calls `resolve` and the driver branch directly. Seed four ordered entries in one batch plus a separate one-entry batch, script the qa map for each approved frame, and script `pr_merge` and main trees for the mismatch frame. Reset by deleting that store and its stack worktree. Reach the nine frames under `mockups/`: `bisect-in-progress.txt` (`driver: running (bisect)` and the exact bisect activity on every row); `red-isolated.txt` and `one-pr-real-red.txt` (F1 `realRedReason`, wait `next_step` unchanged); `red-did-not-isolate.txt` (the exact `red did not isolate; base=…; tested_tree=…` reason, none bounced); `confirming-green.txt` (four `merged`, bisect line gone); `infra-fail-earlier-half.txt` (`reason` exactly `timeout` on the earlier half, later half `merged`); `combination-not-bounced.txt` (the exact `combination:` reason, not bounced); `tree-mismatch-during-half.txt` (F5's `driver: stopped (tree mismatch)`, the same incident block, later half `failed` and not merged by a sibling); `operator-abort.txt` (`driver: stopped (aborted)`, lock left `legacy`, the bisect activity still on every row, unmarked members still `testing`). `eta_s` on pending wait is F9's, present when that slice is in the build.

## Data flow

1. F3 has stored the batch, the original base, and the full expected trees. F4's qa, if it already finished, is the batch class. The driver sees that ready batch, stops the role run without setting `aborted_at`, and calls `resolve` on the full survivor list and the current base. The cursor is written before the first dispatch.
2. Step 1 reads a `classify` memo or, for that full list only, copies the F4 class. Otherwise classify dispatches one qa and waits. A live `dispatched` row is waited on, not replaced. A gone run with no class becomes `vanished` (`timeout`) and counts as that one attempt.
3. Inconclusive attempt 1 dispatches attempt 2. A second inconclusive `fail`s every non-terminal member of `S` with the infra token and returns `done`. Green calls `mergeStack`. `stop` or `handoff` returns to the driver. `merged` or `closed` returns `done`.
4. One-PR `real_red` on the original base bounces and returns `done`. On a later base it qas that PR on `original_base_tree` and then bounces, combination-fails, or infra-fails.
5. A longer `real_red` classifies both halves on this base, writing memos before either merge. Both green runs one `confirm` qa of the original `S`. Confirming green merges `S`, not the halves. Confirming `real_red` or a second confirming inconclusive fails every non-terminal member of `S` and bounces nobody. Otherwise `resolve` handles A, then B. A's `stop` or `handoff` does not start B. If B's classify base still equals the batch base, B's memo is used. If the base changed, `resolve(B, current base)` dispatches a new qa.
6. `done` with every original member terminal closes the batch through the existing `closeTerminal` and clears an F6 cursor. `stop` leaves F5's marks and an `uncertain_merge:` cursor alone. Budget expiry leaves the cursor and the open `dispatched` row. The next generation reruns from the top.

## Failure handling

- Missing original base on a leaf that needs it: fail that PR with `original base was not recorded`. Do not bounce and do not treat the current base as original.
- Vanished qa: one inconclusive attempt for that key. A live qa with no class yet is waited on. Abort does not convert an open dispatch into that attempt.
- Second inconclusive, including a vanished retry: `failed` with the F1 token for every non-terminal member of that `S`. No split and no bounce.
- Confirming `real_red`: `failed` with the non-isolate reason. Confirming green merges the original `S` or returns F5's `stop` or `handoff`.
- Derived tree disagrees with the tested tree, or the head cannot be recorded: `handoff/precondition`, no merge, no member marks from `resolve`.
- F5 `confirmed_mismatch` or `pending_comparison` or `uncertain_merge:`: return `stop`. Do not clear `uncertain_merge:`. Do not start B. Members F5 marked stay as marked.
- External move or gate refusal inside `mergeStack`: F5 restacks and clears the class and the F6 cursor. `resolve` returns `handoff` and does not continue the old split.
- Operator `queueStop`: set `aborted_at`, leave the cursor and member states, return `stop`, and project `driver: stopped (aborted)` with the bisect activity still on every row. Deadline, stall, and replacement do not set the flag. An unresolved incident still projects `driver: stopped (tree mismatch)` ahead of the abort arm.
- Deadline mid-wait: leave `dispatched` and the cursor. Do not record a class and do not call `resetActive` on that multi-member batch.
- `fail` or `bounce` on an already terminal member: no write.

## Risks

- **Cursor versus jump.** F8's "from that cursor" is this replay's next cache miss. A second interpreter that skips the parent steps will act on B after A has stopped. The assumption test is a restart after B is memoized and A's merge returns `stop`: no qa dispatch, B not merged, B's class unused.
- **Role overlap.** One generation can still be inside the role when the class lands. Takeover stops that run before `resolve`. `attachQaRun` and the F4 consume rule keep a second full-stack qa from sticking. A green `pr_merge` already inside `mergeBatch` is not preempted.
- **Head reuse.** `recordHead` is insert-once. A half on a new base needs its heads cleared first. Forgetting that returns `precondition` forever and never merges the later half.
- **resetActive scope.** Skipping only batches with `claimedMemberCount` ≥ 2 preserves solo recovery. Skipping every open batch would stick a one-entry claim, because F1 opens a batch row for it.
- **Abort leaves the queue blocked.** Unmarked members stay non-terminal and the batch stays open. That is the PRD's stop rule. Status must prefer `aborted_at` over `queueDriverHealth`, or the disarmed lock renders `dead (no driver)` and misses `mockups/operator-abort.txt`. F8 must not clear `aborted_at` or resume that batch. Dequeue of a member is F7.
- **F7 during an in-process bisect.** Classify does not dispatch reviewers. At the same boundaries as abort, if a member of `S` is already `bounced` or `dequeued`, `resolve` returns `handoff` and does not keep the old split. F7 still owns the restack and the new qa. This slice does not implement that removal.
- **Release sequencing.** The live window stays 1 until F3–F8 and F11 are in one build. F6's `resetActive` guard is the deadline behavior; F8 still owns stall, crash, replacement, and waiting on a predecessor qa id. F11 describes `resolve` in the skill. This slice must not set `BATCH_ENABLED`.

Key assumption tests, in `test/queue/resolve.test.ts`, drive `resolve` with a map `(ordered entry ids, base, phase) → class sequence` and F13 merge and tree fakes. No GitHub call and no model CLI. Cover the PRD cases: consumed F4 `real_red` does not dispatch before the halves; both halves green and confirming green merges the four and not the halves; both halves green and confirming `real_red` fails all four and bounces none; every non-empty stack `real_red` bounces each leaf with its own `realRedReason`; double inconclusive on the earlier half fails those two and merges the later half from the memo when the base is unchanged; A's `confirmed_mismatch` returns `stop` and does not merge B; a one-entry batch `real_red` matches F1's bounce string. Also: a second continuation does not add attempt 3; a vanished `dispatched` row is one `timeout` attempt; a live row is not redispatched; budget expiry is not `stop` and the next `resolve` waits on that id; `queueStop` returns `aborted` with no sibling and no new marks; an `uncertain_merge:` cursor is unchanged; `mergeBatch` on a red batch still returns `not_green` and does not merge. Sign-off reaches the status and terminal strings in Interfaces with the throwaway store and those stubs, then deletes the store and the stack worktree.
